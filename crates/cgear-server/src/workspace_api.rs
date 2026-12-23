//! Phase 2 workspace HTTP adapters: VCS/diff, checkpoints, scoped filesystem, and PTY sessions.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

use anyhow::Result;
use async_trait::async_trait;
use axum::Json;
use axum::body::Bytes;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, CheckpointRecord, CheckpointRollbackSafety, CheckpointStatus, CiLogsResponse,
    CiRerunResponse, CommandId, CommandReceiptStatus, CreateProjectFromThreadRequest,
    CreateProjectFromThreadResponse, EnsureScratchProjectRequest, EnsureScratchProjectResponse,
    FileContent, FileContentSearchResult, FileEntry, FileEntrySearchResult, FileWriteRequest,
    FileWriteResult, FsBrowseResult, GitActionErrorKind, GitBranchesSnapshot, GitCommitRequest,
    GitCommitResult, GitCommitsSnapshot, GitDiffScope, GitOperationResult, GitRefKind,
    GitStackedAction, GitStackedActionRequest, GitStackedActionResult, GitStackedStepResult,
    GitStatusSnapshot, IgnoredFilesResult, OrchestrationCommand, ProjectId,
    ProjectScriptsSnapshot,
    PullRequestCreateRequest, PullRequestInfo, RunId, RunRecord, TerminalCreateRequest, TerminalId,
    TerminalSessionInfo, ThreadId, ThreadPullRequestSnapshot, ThreadSearchResult, ThreadTurnDiff,
    VcsDiffSnapshot,
};
use cgear_core::{CheckpointEngine, ProjectionStore};
use cgear_workspace::{checkpoint, filesystem, forge, vcs};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

/// `cgear_core::CheckpointEngine` backed by `cgear_workspace::checkpoint`.
#[derive(Debug, Clone, Default)]
pub struct WorkspaceCheckpointEngine;

impl WorkspaceCheckpointEngine {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl CheckpointEngine for WorkspaceCheckpointEngine {
    async fn capture_baseline(
        &self,
        root_path: &str,
        thread_id: &ThreadId,
    ) -> Result<Option<(String, String)>> {
        let root = root_path.to_owned();
        let tid = thread_id.clone();
        let captured =
            tokio::task::spawn_blocking(move || checkpoint::capture_baseline_checkpoint(root, &tid))
                .await??;
        Ok(Some(captured))
    }

    async fn capture(
        &self,
        root_path: &str,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<(String, String)> {
        let root = root_path.to_owned();
        let tid = thread_id.clone();
        let rid = run_id.clone();
        tokio::task::spawn_blocking(move || checkpoint::capture_checkpoint(root, &tid, &rid))
            .await?
    }

    async fn check_rollback_safety(
        &self,
        root_path: &str,
        git_ref: &str,
    ) -> Result<CheckpointRollbackSafety> {
        let root = root_path.to_owned();
        let git_ref = git_ref.to_owned();
        tokio::task::spawn_blocking(move || checkpoint::check_rollback_safety(root, &git_ref))
            .await?
    }

    async fn rollback(&self, root_path: &str, git_ref: &str) -> Result<()> {
        let root = root_path.to_owned();
        let git_ref = git_ref.to_owned();
        tokio::task::spawn_blocking(move || checkpoint::rollback_to_checkpoint(root, &git_ref))
            .await?
    }
}

/// Resolves the authoritative workspace root for `thread_id`.
///
/// Prefers `thread.workspace.root_path`, otherwise falls back to the owning
/// `project.workspace_root`. Never falls back to a client or server cwd.
pub(crate) fn resolve_thread_workspace_root(
    state: &AppState,
    thread_id: &ThreadId,
) -> Result<String, ApiError> {
    let db = state
        .orchestrator
        .db()
        .lock()
        .expect("database mutex poisoned");
    let conn = db.connection();
    let thread = ProjectionStore::get_thread_shell(conn, thread_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Thread {thread_id} not found.")))?;
    if let Some(root) = thread
        .workspace
        .as_ref()
        .map(|ws| ws.root_path.trim())
        .filter(|root| !root.is_empty())
    {
        return Ok(root.to_owned());
    }
    let project = ProjectionStore::get_project_shell(conn, &thread.project_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| {
            ApiError::not_found(format!(
                "Project {} for thread {thread_id} not found.",
                thread.project_id
            ))
        })?;
    let root = project.workspace_root.trim();
    if root.is_empty() {
        return Err(ApiError::bad_request(format!(
            "Thread {thread_id} has no configured workspace root."
        )));
    }
    Ok(root.to_owned())
}

fn ensure_thread_exists(state: &AppState, thread_id: &ThreadId) -> Result<(), ApiError> {
    let exists = state
        .orchestrator
        .get_thread_shell(thread_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .is_some();
    if !exists {
        return Err(ApiError::not_found(format!("Thread {thread_id} not found.")));
    }
    Ok(())
}

fn map_workspace_err(code: &'static str, err: anyhow::Error) -> ApiError {
    let message = err.to_string();
    let lower = message.to_lowercase();
    let status = if lower.contains("escapes workspace root")
        || lower.contains("must be relative")
        || lower.contains("nul byte")
        || lower.contains("symlink")
        || lower.contains("not a file")
        || lower.contains("not a directory")
        || lower.contains("must name a file")
        || lower.contains("cannot be empty")
        || lower.contains("invalid branch")
        || lower.contains("nested .git")
        || lower.contains("refusing to discard")
        || lower.contains("invalid regex")
    {
        StatusCode::BAD_REQUEST
    } else if err.downcast_ref::<std::io::Error>().is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        || lower.contains("no such file") || lower.contains("not found")
    {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    ApiError::new(status, code, message, status.is_server_error())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffQuery {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub staged: Option<bool>,
    #[serde(default)]
    pub scope: Option<GitDiffScope>,
    #[serde(default)]
    pub target_ref: Option<String>,
    #[serde(default)]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub ignore_whitespace: Option<bool>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BranchesQuery {
    #[serde(default)]
    pub ref_kind: Option<GitRefKind>,
    #[serde(default)]
    pub include_remotes: Option<bool>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub cursor: Option<usize>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub refresh: Option<bool>,
    #[serde(default)]
    pub include_matching_remote_refs: Option<bool>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointTurnDiffQuery {
    #[serde(default)]
    pub from_turn_count: Option<usize>,
    #[serde(default)]
    pub to_turn_count: Option<usize>,
    #[serde(default)]
    pub full_thread: Option<bool>,
    #[serde(default)]
    pub ignore_whitespace: Option<bool>,
}

fn default_commits_limit() -> usize {
    30
}

#[derive(Debug, Deserialize)]
pub struct CommitsQuery {
    #[serde(default = "default_commits_limit")]
    pub limit: usize,
}

impl Default for CommitsQuery {
    fn default() -> Self {
        Self {
            limit: default_commits_limit(),
        }
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct VcsPushBody {
    #[serde(default)]
    pub set_upstream: bool,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CiLogsQuery {
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub check_name: Option<String>,
    #[serde(default)]
    pub max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CiRerunBody {
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub failed_only: Option<bool>,
}

fn parse_optional_json<T: serde::de::DeserializeOwned + Default>(
    bytes: &Bytes,
) -> Result<T, ApiError> {
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(T::default());
    }
    serde_json::from_slice(bytes).map_err(|err| ApiError::bad_request(err.to_string()))
}

#[derive(Debug, Deserialize)]
pub struct VcsPathBody {
    pub path: String,
}

#[derive(Debug, Deserialize)]
pub struct VcsCheckoutBody {
    pub branch: String,
    #[serde(default)]
    pub create: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct FilesListQuery {
    #[serde(default)]
    pub dir: String,
}

#[derive(Debug, Deserialize)]
pub struct FileReadQuery {
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchQuery {
    pub q: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
}

#[derive(Debug, Deserialize, Default)]
pub struct FsBrowseQuery {
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct FileEntriesQuery {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PullRequestQuery {
    #[serde(default)]
    pub refresh: bool,
}

pub(crate) async fn get_vcs_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<GitStatusSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let snapshot = tokio::task::spawn_blocking(move || vcs::git_status(root))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(snapshot))
}

pub(crate) async fn get_vcs_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<DiffQuery>,
) -> ApiResult<VcsDiffSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let scope = if let Some(explicit) = query.scope {
        explicit
    } else if query.staged == Some(true) {
        GitDiffScope::Staged
    } else if query.path.as_deref().is_some_and(|p| !p.trim().is_empty()) {
        GitDiffScope::Unstaged
    } else {
        GitDiffScope::Working
    };
    let path = query.path;
    let target_ref = query.target_ref;
    let base_ref = query.base_ref;
    let ignore_whitespace = query.ignore_whitespace.unwrap_or(true);
    let snapshot = tokio::task::spawn_blocking(move || {
        vcs::git_diff_scoped(
            root,
            scope,
            target_ref.as_deref(),
            base_ref.as_deref(),
            path.as_deref(),
            ignore_whitespace,
        )
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(snapshot))
}

pub(crate) async fn post_vcs_init(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<GitOperationResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let result = tokio::task::spawn_blocking(move || vcs::git_init(root))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(result))
}

pub(crate) async fn post_vcs_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<GitOperationResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let result = tokio::task::spawn_blocking(move || vcs::git_pull(root))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(result))
}

pub(crate) async fn post_vcs_push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<GitOperationResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let parsed: VcsPushBody = parse_optional_json(&body)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let result = tokio::task::spawn_blocking(move || vcs::git_push(root, parsed.set_upstream))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(result))
}

pub(crate) async fn get_vcs_commits(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<CommitsQuery>,
) -> ApiResult<GitCommitsSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let limit = query.limit;
    let snapshot = tokio::task::spawn_blocking(move || vcs::git_list_branch_commits(root, limit))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(snapshot))
}

pub(crate) async fn post_vcs_stacked_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<GitStackedActionRequest>, JsonRejection>,
) -> ApiResult<GitStackedActionResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let root_for_invalidate = root.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut steps = Vec::new();
        let branch = forge::current_branch(&root);

        if req.stage_all {
            match vcs::git_stage_all(&root) {
                Ok(()) => steps.push(GitStackedStepResult {
                    step: "stage".to_owned(),
                    ok: true,
                    summary: "Staged all changes.".to_owned(),
                    stderr: None,
                    error_kind: None,
                }),
                Err(err) => {
                    let msg = err.to_string();
                    let kind = vcs::classify_git_error(&msg);
                    steps.push(GitStackedStepResult {
                        step: "stage".to_owned(),
                        ok: false,
                        summary: "Failed to stage changes.".to_owned(),
                        stderr: Some(msg.clone()),
                        error_kind: Some(kind),
                    });
                    return GitStackedActionResult {
                        ok: false,
                        steps,
                        commit: None,
                        branch,
                        pull_request: None,
                        error_kind: Some(kind),
                        error: Some(msg),
                    };
                }
            }
        }

        let commit_sha = match vcs::git_commit(&root, &req.message) {
            Ok(commit) => {
                steps.push(GitStackedStepResult {
                    step: "commit".to_owned(),
                    ok: true,
                    summary: format!("Committed {}", commit.summary),
                    stderr: None,
                    error_kind: None,
                });
                commit.commit_sha
            }
            Err(err) => {
                let msg = err.to_string();
                let kind = vcs::classify_git_error(&msg);
                steps.push(GitStackedStepResult {
                    step: "commit".to_owned(),
                    ok: false,
                    summary: "Commit failed.".to_owned(),
                    stderr: Some(msg.clone()),
                    error_kind: Some(kind),
                });
                return GitStackedActionResult {
                    ok: false,
                    steps,
                    commit: None,
                    branch,
                    pull_request: None,
                    error_kind: Some(kind),
                    error: Some(msg),
                };
            }
        };

        if req.action == GitStackedAction::Commit {
            return GitStackedActionResult {
                ok: true,
                steps,
                commit: Some(commit_sha),
                branch,
                pull_request: None,
                error_kind: None,
                error: None,
            };
        }

        let mut push_res = match vcs::git_push(&root, false) {
            Ok(res) => res,
            Err(err) => {
                let msg = err.to_string();
                let kind = vcs::classify_git_error(&msg);
                steps.push(GitStackedStepResult {
                    step: "push".to_owned(),
                    ok: false,
                    summary: "Push failed.".to_owned(),
                    stderr: Some(msg.clone()),
                    error_kind: Some(kind),
                });
                return GitStackedActionResult {
                    ok: false,
                    steps,
                    commit: Some(commit_sha),
                    branch,
                    pull_request: None,
                    error_kind: Some(kind),
                    error: Some(msg),
                };
            }
        };
        if !push_res.ok && push_res.error_kind == Some(GitActionErrorKind::NoUpstream) {
            match vcs::git_push(&root, true) {
                Ok(retry) => push_res = retry,
                Err(err) => {
                    let msg = err.to_string();
                    let kind = vcs::classify_git_error(&msg);
                    steps.push(GitStackedStepResult {
                        step: "push".to_owned(),
                        ok: false,
                        summary: "Push with upstream failed.".to_owned(),
                        stderr: Some(msg.clone()),
                        error_kind: Some(kind),
                    });
                    return GitStackedActionResult {
                        ok: false,
                        steps,
                        commit: Some(commit_sha),
                        branch,
                        pull_request: None,
                        error_kind: Some(kind),
                        error: Some(msg),
                    };
                }
            }
        }
        steps.push(GitStackedStepResult {
            step: "push".to_owned(),
            ok: push_res.ok,
            summary: push_res.summary.clone(),
            stderr: if push_res.stderr.is_empty() {
                None
            } else {
                Some(push_res.stderr.clone())
            },
            error_kind: push_res.error_kind,
        });
        if !push_res.ok {
            let err_msg = if !push_res.stderr.is_empty() {
                push_res.stderr
            } else {
                push_res.summary
            };
            return GitStackedActionResult {
                ok: false,
                steps,
                commit: Some(commit_sha),
                branch: push_res.branch.or(branch),
                pull_request: None,
                error_kind: push_res.error_kind,
                error: Some(err_msg),
            };
        }

        let current_branch = push_res.branch.or(branch);
        if req.action == GitStackedAction::CommitPush {
            return GitStackedActionResult {
                ok: true,
                steps,
                commit: Some(commit_sha),
                branch: current_branch,
                pull_request: None,
                error_kind: None,
                error: None,
            };
        }

        let pr_title = req
            .pr_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                req.message
                    .lines()
                    .next()
                    .unwrap_or("Pull request")
                    .trim()
                    .to_owned()
            });
        let pr_req = PullRequestCreateRequest {
            title: pr_title,
            body: req.pr_body,
            base: req.pr_base,
            head: current_branch.clone(),
            draft: req.draft.unwrap_or(false),
        };
        match forge::create_pull_request(&root, &pr_req) {
            Ok(pr) => {
                steps.push(GitStackedStepResult {
                    step: "pull_request".to_owned(),
                    ok: true,
                    summary: format!("Created PR #{}: {}", pr.number, pr.title),
                    stderr: None,
                    error_kind: None,
                });
                GitStackedActionResult {
                    ok: true,
                    steps,
                    commit: Some(commit_sha),
                    branch: current_branch,
                    pull_request: Some(pr),
                    error_kind: None,
                    error: None,
                }
            }
            Err(err) => {
                let msg = err.to_string();
                steps.push(GitStackedStepResult {
                    step: "pull_request".to_owned(),
                    ok: false,
                    summary: "Failed to create pull request.".to_owned(),
                    stderr: Some(msg.clone()),
                    error_kind: Some(GitActionErrorKind::Other),
                });
                GitStackedActionResult {
                    ok: false,
                    steps,
                    commit: Some(commit_sha),
                    branch: current_branch,
                    pull_request: None,
                    error_kind: Some(GitActionErrorKind::Other),
                    error: Some(msg),
                }
            }
        }
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?;

    if result.pull_request.is_some() {
        state.pr_watcher.invalidate_workspace(&root_for_invalidate);
    }
    Ok(Json(result))
}

pub(crate) async fn post_vcs_stage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<VcsPathBody>, JsonRejection>,
) -> ApiResult<GitStatusSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let snapshot = tokio::task::spawn_blocking(move || {
        vcs::git_stage_file(&root, &body.path)?;
        vcs::git_status(&root)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(snapshot))
}

pub(crate) async fn post_vcs_unstage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<VcsPathBody>, JsonRejection>,
) -> ApiResult<GitStatusSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let snapshot = tokio::task::spawn_blocking(move || {
        vcs::git_unstage_file(&root, &body.path)?;
        vcs::git_status(&root)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(snapshot))
}

pub(crate) async fn post_vcs_commit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<GitCommitRequest>, JsonRejection>,
) -> ApiResult<GitCommitResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    if body.message.trim().is_empty() {
        return Err(ApiError::bad_request("Commit message must not be empty."));
    }
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let result = tokio::task::spawn_blocking(move || vcs::git_commit(root, &body.message))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(result))
}

pub(crate) async fn post_vcs_discard(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<VcsPathBody>, JsonRejection>,
) -> ApiResult<GitStatusSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let snapshot = tokio::task::spawn_blocking(move || {
        let root = PathBuf::from(root);
        vcs::git_discard_file(&root, &body.path)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("vcs_error", err.into()))?;
    Ok(Json(snapshot))
}

pub(crate) async fn get_vcs_branches(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<BranchesQuery>,
) -> ApiResult<GitBranchesSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let ref_kind = match query.ref_kind {
        Some(kind) => kind,
        None if query.include_remotes == Some(true) => GitRefKind::All,
        None => GitRefKind::Local,
    };
    let filter_query = query.query;
    let cursor = query.cursor.unwrap_or(0);
    let limit = match query.limit {
        Some(0) | None => 0,
        Some(n) => n.min(500),
    };
    let refresh = query.refresh.unwrap_or(false);
    let include_matching_remote_refs = query.include_matching_remote_refs.unwrap_or(false);
    let snapshot = tokio::task::spawn_blocking(move || {
        let root = PathBuf::from(root);
        vcs::git_list_branches_paged(
            &root,
            ref_kind,
            filter_query.as_deref(),
            cursor,
            limit,
            refresh,
            include_matching_remote_refs,
        )
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("vcs_error", err.into()))?;
    Ok(Json(snapshot))
}

pub(crate) async fn post_vcs_checkout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<VcsCheckoutBody>, JsonRejection>,
) -> ApiResult<GitStatusSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let create = body.create.unwrap_or(false);
    let snapshot = tokio::task::spawn_blocking(move || {
        let root = PathBuf::from(root);
        vcs::git_checkout_branch(&root, &body.branch, create)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("vcs_error", err.into()))?;
    Ok(Json(snapshot))
}

pub(crate) async fn get_checkpoints(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<Vec<CheckpointRecord>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(&state, &tid)?;
    let db = state
        .orchestrator
        .db()
        .lock()
        .expect("database mutex poisoned");
    let checkpoints = ProjectionStore::list_checkpoints(db.connection(), &tid)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(checkpoints))
}

fn checkpoint_ref_unavailable(
    thread_id: &ThreadId,
    turn_count: usize,
    checkpoint: &str,
) -> ApiError {
    ApiError::bad_request(format!(
        "Checkpoint unavailable for thread {thread_id} turn {turn_count}: Checkpoint ref is unavailable for turn {turn_count} ({checkpoint})."
    ))
}

fn checkpoint_is_missing_workspace(checkpoint: &CheckpointRecord) -> bool {
    checkpoint.status == CheckpointStatus::Failed
        && checkpoint
            .error
            .as_deref()
            .is_some_and(|error| error.to_lowercase().contains("is not a git repository"))
}

/// Map each settled turn's checkpoint by its run ordinal instead of by list position, so a
/// missing or failed checkpoint cannot shift later turns onto the wrong checkpoint.
fn checkpoint_turn_slots<'a>(
    checkpoints: &'a [CheckpointRecord],
    runs: &[RunRecord],
) -> BTreeMap<usize, &'a CheckpointRecord> {
    let ordinals: HashMap<&str, usize> = runs
        .iter()
        .filter(|run| run.status.is_terminal())
        .map(|run| (run.id.as_str(), run.ordinal as usize))
        .collect();
    let mut slots = BTreeMap::new();
    for checkpoint in checkpoints {
        if let Some(ordinal) = ordinals.get(checkpoint.run_id.as_str())
            && *ordinal > 0
        {
            slots.insert(*ordinal, checkpoint);
        }
    }
    slots
}

fn map_checkpoint_diff_error(err: anyhow::Error) -> ApiError {
    let message = err.to_string();
    let lower = message.to_lowercase();
    if lower.contains("checkpoint diff unavailable")
        || lower.contains("checkpoint ref")
        || lower.contains("invalid from checkpoint ref")
        || lower.contains("invalid to checkpoint ref")
        || lower.contains("not a git repository")
    {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "checkpoint_diff_error",
            message,
            false,
        )
    } else {
        map_workspace_err("checkpoint_diff_error", err)
    }
}

pub(crate) async fn get_checkpoint_turn_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<CheckpointTurnDiffQuery>,
) -> ApiResult<ThreadTurnDiff> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    let root = resolve_thread_workspace_root(&state, &tid)?;
    let (checkpoints, runs) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let conn = db.connection();
        let checkpoints = ProjectionStore::list_checkpoints(conn, &tid)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let runs = ProjectionStore::list_runs(conn, &tid)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        (checkpoints, runs)
    };
    let turn_checkpoints = checkpoint_turn_slots(&checkpoints, &runs);
    let max_turn_count = turn_checkpoints.keys().next_back().copied().unwrap_or(0);

    let full_thread = query.full_thread.unwrap_or(false);
    let from_turn_count = if full_thread {
        0
    } else {
        query.from_turn_count.unwrap_or(0)
    };
    let to_turn_count = query.to_turn_count.unwrap_or(max_turn_count);
    if from_turn_count > to_turn_count {
        return Err(ApiError::bad_request(
            "fromTurnCount must be less than or equal to toTurnCount",
        ));
    }
    if from_turn_count == to_turn_count {
        return Ok(Json(ThreadTurnDiff {
            thread_id: tid,
            from_turn_count,
            to_turn_count,
            diff: String::new(),
            truncated: false,
            repositories: None,
        }));
    }
    if to_turn_count > max_turn_count {
        return Err(ApiError::bad_request(format!(
            "Checkpoint unavailable for thread {tid} turn {to_turn_count}: Turn diff range exceeds current turn count: requested {to_turn_count}, current {max_turn_count}."
        )));
    }

    let Some(to_checkpoint) = turn_checkpoints.get(&to_turn_count).copied() else {
        return Err(checkpoint_ref_unavailable(&tid, to_turn_count, "to"));
    };
    match to_checkpoint.status {
        CheckpointStatus::Captured => {}
        CheckpointStatus::Failed if checkpoint_is_missing_workspace(to_checkpoint) => {
            return Ok(Json(ThreadTurnDiff {
                thread_id: tid,
                from_turn_count,
                to_turn_count,
                diff: String::new(),
                truncated: false,
                repositories: None,
            }));
        }
        CheckpointStatus::Failed => {
            let detail = to_checkpoint
                .error
                .as_deref()
                .unwrap_or("unknown error");
            return Err(ApiError::bad_request(format!(
                "Checkpoint unavailable for thread {tid} turn {to_turn_count}: checkpoint failed: {detail}"
            )));
        }
        CheckpointStatus::Pending => {
            return Err(ApiError::bad_request(format!(
                "Checkpoint unavailable for thread {tid} turn {to_turn_count}: checkpoint is still pending"
            )));
        }
    }
    let to_ref = to_checkpoint.git_ref.trim().to_owned();
    if to_ref.is_empty() {
        return Err(checkpoint_ref_unavailable(&tid, to_turn_count, "to"));
    }

    let (explicit_from_ref, first_ref) = if from_turn_count == 0 {
        let first_captured = turn_checkpoints
            .values()
            .find(|checkpoint| {
                checkpoint.status == CheckpointStatus::Captured
                    && !checkpoint.git_ref.trim().is_empty()
            })
            .map(|checkpoint| checkpoint.git_ref.trim().to_owned())
            .unwrap_or_else(|| to_ref.clone());
        (None, first_captured)
    } else {
        let Some(from_checkpoint) = turn_checkpoints.get(&from_turn_count).copied() else {
            return Err(checkpoint_ref_unavailable(&tid, from_turn_count, "from"));
        };
        match from_checkpoint.status {
            CheckpointStatus::Captured => {}
            CheckpointStatus::Failed if checkpoint_is_missing_workspace(from_checkpoint) => {
                return Err(ApiError::bad_request(format!(
                    "Checkpoint unavailable for thread {tid} turn {from_turn_count}: checkpoint is missing (from)."
                )));
            }
            CheckpointStatus::Failed => {
                let detail = from_checkpoint
                    .error
                    .as_deref()
                    .unwrap_or("unknown error");
                return Err(ApiError::bad_request(format!(
                    "Checkpoint unavailable for thread {tid} turn {from_turn_count}: checkpoint failed: {detail}"
                )));
            }
            CheckpointStatus::Pending => {
                return Err(ApiError::bad_request(format!(
                    "Checkpoint unavailable for thread {tid} turn {from_turn_count}: checkpoint is still pending"
                )));
            }
        }
        let from_ref = from_checkpoint.git_ref.trim().to_owned();
        if from_ref.is_empty() {
            return Err(checkpoint_ref_unavailable(&tid, from_turn_count, "from"));
        }
        (Some(from_ref), to_ref.clone())
    };

    let ignore_whitespace = query.ignore_whitespace.unwrap_or(true);
    let root_for_call = root.clone();
    let tid_for_call = tid.clone();
    let (diff, truncated, repositories) = tokio::task::spawn_blocking(move || {
        checkpoint::diff_thread_repositories(
            &root_for_call,
            &tid_for_call,
            explicit_from_ref.as_deref(),
            &to_ref,
            &first_ref,
            ignore_whitespace,
        )
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(map_checkpoint_diff_error)?;

    Ok(Json(ThreadTurnDiff {
        thread_id: tid,
        from_turn_count,
        to_turn_count,
        diff,
        truncated,
        repositories: Some(repositories),
    }))
}

pub(crate) async fn post_checkpoint_rollback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, run_id)): Path<(String, String)>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = ThreadId::new(thread_id);
    let rid = RunId::new(run_id);
    state
        .orchestrator
        .execute_checkpoint_rollback(&tid, &rid)
        .await
        .map_err(|err| {
            let msg = err.to_string();
            let status = if msg.contains("not found") || msg.contains("no checkpoint found") {
                StatusCode::NOT_FOUND
            } else if msg.contains("active run")
                || msg.contains("refused")
                || msg.contains("pending")
                || msg.contains("failed")
            {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            ApiError::new(
                status,
                "checkpoint_rollback_failed",
                msg,
                status.is_server_error(),
            )
        })?;
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn get_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<FilesListQuery>,
) -> ApiResult<Vec<FileEntry>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let dir = query.dir;
    let entries = tokio::task::spawn_blocking(move || filesystem::list_entries(root, &dir))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(entries))
}

pub(crate) async fn get_file_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<FileReadQuery>,
) -> ApiResult<FileContent> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let path = query.path;
    let content = tokio::task::spawn_blocking(move || filesystem::read_file(root, &path))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(content))
}

pub(crate) async fn post_file_write(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<FileWriteRequest>, JsonRejection>,
) -> ApiResult<FileWriteResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let result = tokio::task::spawn_blocking(move || filesystem::write_file(root, request))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(result))
}

pub(crate) async fn get_file_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<FileSearchQuery>,
) -> ApiResult<FileContentSearchResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let q = query.q;
    let case_sensitive = query.case_sensitive;
    let whole_word = query.whole_word;
    let use_regex = query.regex;
    let result = tokio::task::spawn_blocking(move || {
        filesystem::search_files_content(root, &q, 100, case_sensitive, whole_word, use_regex)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
pub(crate) struct IgnoredFilesQuery {
    #[serde(default)]
    pub(crate) q: Option<String>,
    #[serde(default)]
    pub(crate) limit: Option<usize>,
}

pub(crate) async fn get_ignored_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<IgnoredFilesQuery>,
) -> ApiResult<IgnoredFilesResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let q = query.q;
    let limit = query.limit.unwrap_or(200);
    let result = tokio::task::spawn_blocking(move || {
        filesystem::list_ignored_files(root, q.as_deref(), limit)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(result))
}

pub(crate) async fn get_fs_browse(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<FsBrowseQuery>,
) -> ApiResult<FsBrowseResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let path = query.path;
    let result =
        tokio::task::spawn_blocking(move || filesystem::browse_directory(path.as_deref()))
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(result))
}

fn scratch_slug(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "scratch".to_owned()
    } else {
        out
    }
}

pub(crate) async fn post_scratch_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<EnsureScratchProjectResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let parsed: EnsureScratchProjectRequest = parse_optional_json(&body)?;
    let raw_name = parsed
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = raw_name.unwrap_or("Scratch").to_owned();
    let slug = scratch_slug(&title);

    let scratch_dir = state.scratch_root().join(&slug);
    std::fs::create_dir_all(&scratch_dir).map_err(|err| {
        ApiError::internal(format!(
            "Failed to create scratch directory {}: {err}",
            scratch_dir.display()
        ))
    })?;
    let canonical_dir = std::fs::canonicalize(&scratch_dir).unwrap_or(scratch_dir);
    let workspace_root = canonical_dir.to_string_lossy().into_owned();

    // Reuse an existing active project pointing to the same workspace root.
    let existing = {
        let db = state.db();
        ProjectionStore::list_projects(db.connection(), false)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .into_iter()
            .find(|proj| {
                if proj.workspace_root == workspace_root {
                    return true;
                }
                std::fs::canonicalize(&proj.workspace_root)
                    .map(|p| p == canonical_dir)
                    .unwrap_or(false)
            })
    };
    if let Some(project) = existing {
        return Ok(Json(EnsureScratchProjectResponse { project }));
    }

    let project_id = ProjectId::generate();
    let receipt = state
        .orchestrator
        .dispatch_with_ceiling(
            OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title,
                workspace_root,
                default_model_selection: None,
            },
            session.max_runtime_mode,
        )
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;

    if receipt.status != CommandReceiptStatus::Accepted {
        return Err(ApiError::bad_request(
            receipt
                .error
                .unwrap_or_else(|| "Failed to create scratch project.".to_owned()),
        ));
    }

    let project = state
        .orchestrator
        .get_project_shell(&project_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::internal("Created scratch project not found.".to_owned()))?;
    Ok(Json(EnsureScratchProjectResponse { project }))
}

pub(crate) async fn post_create_project_from_thread(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<CreateProjectFromThreadResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let parsed: CreateProjectFromThreadRequest = parse_optional_json(&body)?;
    let tid = ThreadId::new(thread_id);
    let raw_root = resolve_thread_workspace_root(&state, &tid)?;
    let canonical_dir = std::fs::canonicalize(&raw_root).unwrap_or_else(|_| PathBuf::from(&raw_root));
    let workspace_root = canonical_dir.to_string_lossy().into_owned();

    let existing = {
        let db = state.db();
        ProjectionStore::list_projects(db.connection(), false)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .into_iter()
            .find(|proj| {
                if proj.workspace_root == workspace_root {
                    return true;
                }
                std::fs::canonicalize(&proj.workspace_root)
                    .map(|p| p == canonical_dir)
                    .unwrap_or(false)
            })
    };
    if let Some(project) = existing {
        return Ok(Json(CreateProjectFromThreadResponse { project }));
    }

    let title = parsed
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            canonical_dir
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "Project".to_owned());

    let project_id = ProjectId::generate();
    let receipt = state
        .orchestrator
        .dispatch_with_ceiling(
            OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title,
                workspace_root,
                default_model_selection: None,
            },
            session.max_runtime_mode,
        )
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;

    if receipt.status != CommandReceiptStatus::Accepted {
        return Err(ApiError::bad_request(
            receipt
                .error
                .unwrap_or_else(|| "Failed to create project from thread.".to_owned()),
        ));
    }

    let project = state
        .orchestrator
        .get_project_shell(&project_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::internal("Created project not found.".to_owned()))?;
    Ok(Json(CreateProjectFromThreadResponse { project }))
}

pub(crate) async fn get_thread_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ThreadSearchQuery>,
) -> ApiResult<ThreadSearchResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let limit = query.limit.unwrap_or(30).clamp(1, 100);
    let result = state
        .orchestrator
        .search_threads(&query.q, query.project_id.as_deref(), limit)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(result))
}

pub(crate) async fn get_file_entries(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<FileEntriesQuery>,
) -> ApiResult<FileEntrySearchResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let q = query.query;
    let limit = query.limit.unwrap_or(80).clamp(1, 500);
    let result =
        tokio::task::spawn_blocking(move || filesystem::search_file_entries(root, &q, limit))
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(result))
}

pub(crate) async fn get_project_scripts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<ProjectScriptsSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let snapshot =
        tokio::task::spawn_blocking(move || filesystem::discover_project_scripts(root))
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(snapshot))
}

pub(crate) async fn post_terminal_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<TerminalCreateRequest>, JsonRejection>,
) -> ApiResult<TerminalSessionInfo> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let root = resolve_thread_workspace_root(&state, &tid)?;
    let pty = state.pty_manager.clone();
    let info = tokio::task::spawn_blocking(move || pty.create_session(&tid, PathBuf::from(root), req))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("terminal_error", err))?;
    Ok(Json(info))
}

pub(crate) async fn get_terminals(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<Vec<TerminalSessionInfo>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(&state, &tid)?;
    Ok(Json(state.pty_manager.list_sessions(&tid)))
}

pub(crate) async fn delete_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, terminal_id)): Path<(String, String)>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(&state, &tid)?;
    let term_id = TerminalId::new(terminal_id);
    let belongs = state
        .pty_manager
        .list_sessions(&tid)
        .iter()
        .any(|info| info.id == term_id);
    if !belongs {
        return Err(ApiError::not_found(format!(
            "Terminal {term_id} not found for thread {tid}."
        )));
    }
    let pty = state.pty_manager.clone();
    tokio::task::spawn_blocking(move || pty.close_session(&term_id))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("terminal_error", err))?;
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn get_thread_pull_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<PullRequestQuery>,
) -> ApiResult<ThreadPullRequestSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    let root = resolve_thread_workspace_root(&state, &tid)?;
    let branch_hint = state
        .orchestrator
        .get_thread_shell(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .and_then(|thread| thread.workspace.and_then(|ws| ws.branch));
    let snapshot = state
        .pr_watcher
        .get_snapshot_cached(root, branch_hint, query.refresh)
        .await;
    Ok(Json(snapshot))
}

pub(crate) async fn post_thread_pull_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<PullRequestCreateRequest>, JsonRejection>,
) -> ApiResult<PullRequestInfo> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let root = resolve_thread_workspace_root(&state, &tid)?;
    let root_for_call = root.clone();
    let pr = tokio::task::spawn_blocking(move || forge::create_pull_request(root_for_call, &req))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("forge_error", err))?;
    state.pr_watcher.invalidate_workspace(&root);
    Ok(Json(pr))
}

pub(crate) async fn get_thread_pr_ci_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<CiLogsQuery>,
) -> ApiResult<CiLogsResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    let root = resolve_thread_workspace_root(&state, &tid)?;
    let max_bytes = query
        .max_bytes
        .unwrap_or(forge::DEFAULT_MAX_CI_LOG_BYTES);
    let res = tokio::task::spawn_blocking(move || {
        forge::fetch_ci_logs(
            root,
            query.run_id.as_deref(),
            query.check_name.as_deref(),
            max_bytes,
        )
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("forge_error", err))?;

    let mut label_parts = Vec::new();
    if let Some(check) = res.check_name.as_deref().filter(|s| !s.is_empty()) {
        label_parts.push(check.to_owned());
    }
    if let Some(run_id) = res.run_id.as_deref().filter(|s| !s.is_empty()) {
        label_parts.push(format!("run {run_id}"));
    }
    let summary = if label_parts.is_empty() {
        if res.truncated {
            "Fetched CI logs (truncated).".to_owned()
        } else {
            "Fetched CI logs.".to_owned()
        }
    } else if res.truncated {
        format!("Fetched CI logs for {} (truncated).", label_parts.join(" · "))
    } else {
        format!("Fetched CI logs for {}.", label_parts.join(" · "))
    };
    Ok(Json(CiLogsResponse {
        ok: true,
        output: res.logs,
        summary,
    }))
}

pub(crate) async fn post_thread_pr_ci_rerun(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<CiRerunResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let parsed: CiRerunBody = parse_optional_json(&body)?;
    let tid = ThreadId::new(thread_id);
    let root = resolve_thread_workspace_root(&state, &tid)?;
    let root_for_call = root.clone();
    let failed_only = parsed.failed_only.unwrap_or(true);
    let res = tokio::task::spawn_blocking(move || {
        forge::rerun_ci(root_for_call, parsed.run_id.as_deref(), failed_only)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("forge_error", err))?;
    state.pr_watcher.invalidate_workspace(&root);
    Ok(Json(CiRerunResponse {
        ok: res.triggered,
        summary: res.message,
    }))
}
