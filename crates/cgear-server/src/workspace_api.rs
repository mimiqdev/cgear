//! Phase 2 workspace HTTP adapters: VCS/diff, checkpoints, scoped filesystem, and PTY sessions.

use std::path::PathBuf;

use anyhow::Result;
use async_trait::async_trait;
use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, CheckpointRecord, CheckpointRollbackSafety, FileContent, FileEntry,
    FileSearchMatch, FileWriteRequest, FileWriteResult, GitBranchesSnapshot, GitCommitRequest,
    GitCommitResult, GitFilePatch, GitStatusSnapshot, PullRequestCreateRequest, PullRequestInfo,
    RunId, TerminalCreateRequest, TerminalId, TerminalSessionInfo, ThreadId,
    ThreadPullRequestSnapshot,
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
    {
        StatusCode::BAD_REQUEST
    } else if lower.contains("no such file") || lower.contains("not found") {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    ApiError::new(status, code, message, status.is_server_error())
}

#[derive(Debug, Deserialize)]
pub struct DiffQuery {
    pub path: String,
    #[serde(default)]
    pub staged: bool,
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
pub struct FileSearchQuery {
    pub q: String,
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
) -> ApiResult<GitFilePatch> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let path = query.path;
    let staged = query.staged;
    let patch = tokio::task::spawn_blocking(move || vcs::git_file_diff(root, &path, staged))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(patch))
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
) -> ApiResult<GitBranchesSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let snapshot = tokio::task::spawn_blocking(move || {
        let root = PathBuf::from(root);
        vcs::git_list_branches(&root)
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
) -> ApiResult<Vec<FileSearchMatch>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id))?;
    let q = query.q;
    let matches = tokio::task::spawn_blocking(move || filesystem::search_files(root, &q, 100))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(matches))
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
