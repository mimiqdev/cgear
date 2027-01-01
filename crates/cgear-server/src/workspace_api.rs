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
    CiRerunResponse, CloneProjectRequest, CloneProjectResponse, CommandId, CommandReceiptStatus,
    CreateProjectFromThreadRequest, CreateProjectFromThreadResponse, EnsureScratchProjectRequest,
    EnsureScratchProjectResponse,
    FileContent, FileContentSearchResult, FileEntry, FileEntrySearchResult, FileWriteRequest,
    FileWriteResult, FsBrowseResult, GitBranchesSnapshot, GitCommitRequest,
    GitCommitResult, GitCommitsSnapshot, GitDiffScope, GitOperationResult, GitRefKind,
    GitStackedActionRequest, GitStackedActionResult,
    GitStatusSnapshot, IgnoredFilesResult, IsoDateTime, LayerfsProjectInitState,
    LayerfsProjectStatus, OrchestrationCommand, ProjectId,
    ProjectScriptSettings, ProjectScriptsSnapshot, SaveProjectScriptsRequest,
    PullRequestCreateRequest, PullRequestInfo, RunId, RunRecord, TerminalCreateRequest, TerminalId,
    TerminalSessionInfo, ThreadId, ThreadPullRequestSnapshot, ThreadSearchResult, ThreadTurnDiff,
    VcsDiffSnapshot,
};
use cgear_core::{CheckpointEngine, ProjectionStore, SettingsStore};
use cgear_workspace::{checkpoint, filesystem, forge, pty::PtyLocation, vcs};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::http_ws::{
    ApiError, ApiResult, AppState, ByteRangeDecision, authenticate_bearer_or_query_token,
    authenticate_with_scope, build_byte_range_response, parse_byte_range,
    range_not_satisfiable_response,
};

/// Writes share a permit, while a handoff requires exclusive access until delivery settles.
/// Owned permits travel into blocking jobs so dropping an HTTP request cannot release them early.
#[derive(Default, Clone)]
pub(crate) struct WorkspaceGates(
    std::sync::Arc<std::sync::Mutex<HashMap<ThreadId, std::sync::Weak<tokio::sync::RwLock<()>>>>>,
);

impl WorkspaceGates {
    fn gate(&self, id: &ThreadId) -> std::sync::Arc<tokio::sync::RwLock<()>> {
        let mut gates = self.0.lock().expect("workspace gates poisoned");
        if let Some(gate) = gates.get(id).and_then(std::sync::Weak::upgrade) {
            return gate;
        }
        gates.retain(|_, gate| gate.strong_count() > 0);
        let gate = std::sync::Arc::new(tokio::sync::RwLock::new(()));
        gates.insert(id.clone(), std::sync::Arc::downgrade(&gate));
        gate
    }

    // Serialize the last authority check and PTY registration with handoff.
    // Once registered, a running terminal independently blocks handoff.
    pub(crate) fn script_launch(&self, id: &ThreadId) -> tokio::sync::OwnedRwLockReadGuard<()> {
        // Only called on a blocking worker, never while holding the DB or PTY lock.
        self.gate(id).blocking_read_owned()
    }

    pub(crate) async fn settlement_launch(
        &self,
        id: &ThreadId,
    ) -> tokio::sync::OwnedRwLockReadGuard<()> {
        self.gate(id).read_owned().await
    }

    pub(crate) fn exclusive(
        &self,
        id: &ThreadId,
    ) -> Result<tokio::sync::OwnedRwLockWriteGuard<()>, ApiError> {
        self.gate(id).try_write_owned().map_err(|_| {
            ApiError::new(
                StatusCode::CONFLICT,
                "workspace_busy",
                "A workspace update or handoff is in progress.",
                true,
            )
        })
    }
}

struct PrewarmEntry {
    generation: u64,
    status: Option<LayerfsProjectStatus>,
}

/// In-memory per-project tracker for background LayerFS `project init` prewarm operations.
#[derive(Default, Clone)]
pub(crate) struct LayerfsPrewarmTracker(
    std::sync::Arc<std::sync::Mutex<HashMap<ProjectId, PrewarmEntry>>>,
);

impl LayerfsPrewarmTracker {
    pub(crate) fn get(&self, project_id: &ProjectId) -> Option<LayerfsProjectStatus> {
        self.0
            .lock()
            .expect("layerfs prewarm tracker poisoned")
            .get(project_id)
            .and_then(|e| e.status.clone())
    }

    pub(crate) fn get_with_generation(
        &self,
        project_id: &ProjectId,
    ) -> (Option<LayerfsProjectStatus>, u64) {
        self.0
            .lock()
            .expect("layerfs prewarm tracker poisoned")
            .get(project_id)
            .map(|e| (e.status.clone(), e.generation))
            .unwrap_or((None, 0))
    }

    /// Atomically transition `project_id` to `Initializing` unless already `Initializing` or `Ready`.
    pub(crate) fn try_begin(
        &self,
        project_id: &ProjectId,
    ) -> Result<LayerfsProjectStatus, (StatusCode, LayerfsProjectStatus)> {
        let mut map = self.0.lock().expect("layerfs prewarm tracker poisoned");
        if let Some(existing) = map.get(project_id).and_then(|e| e.status.as_ref()) {
            match existing.state {
                LayerfsProjectInitState::Initializing => {
                    return Err((StatusCode::ACCEPTED, existing.clone()));
                }
                LayerfsProjectInitState::Ready => {
                    return Err((StatusCode::OK, existing.clone()));
                }
                LayerfsProjectInitState::Idle | LayerfsProjectInitState::Failed => {}
            }
        }
        let next_gen = map
            .get(project_id)
            .map(|e| e.generation.saturating_add(1))
            .unwrap_or(1);
        let status = LayerfsProjectStatus {
            project_id: project_id.as_str().to_owned(),
            state: LayerfsProjectInitState::Initializing,
            commit: None,
            error: None,
            started_at: Some(IsoDateTime::now()),
            finished_at: None,
        };
        map.insert(
            project_id.clone(),
            PrewarmEntry {
                generation: next_gen,
                status: Some(status.clone()),
            },
        );
        Ok(status)
    }

    pub(crate) fn finish_ready(&self, project_id: &ProjectId, commit: Option<String>) {
        let mut map = self.0.lock().expect("layerfs prewarm tracker poisoned");
        let (next_gen, started_at) = map
            .get(project_id)
            .map(|e| {
                (
                    e.generation.saturating_add(1),
                    e.status.as_ref().and_then(|s| s.started_at.clone()),
                )
            })
            .unwrap_or((1, None));
        map.insert(
            project_id.clone(),
            PrewarmEntry {
                generation: next_gen,
                status: Some(LayerfsProjectStatus {
                    project_id: project_id.as_str().to_owned(),
                    state: LayerfsProjectInitState::Ready,
                    commit: commit.filter(|c| !c.trim().is_empty()),
                    error: None,
                    started_at,
                    finished_at: Some(IsoDateTime::now()),
                }),
            },
        );
    }

    pub(crate) fn finish_failed(&self, project_id: &ProjectId, error: String) {
        let mut map = self.0.lock().expect("layerfs prewarm tracker poisoned");
        let (next_gen, started_at) = map
            .get(project_id)
            .map(|e| {
                (
                    e.generation.saturating_add(1),
                    e.status.as_ref().and_then(|s| s.started_at.clone()),
                )
            })
            .unwrap_or((1, None));
        map.insert(
            project_id.clone(),
            PrewarmEntry {
                generation: next_gen,
                status: Some(LayerfsProjectStatus {
                    project_id: project_id.as_str().to_owned(),
                    state: LayerfsProjectInitState::Failed,
                    commit: None,
                    error: Some(error),
                    started_at,
                    finished_at: Some(IsoDateTime::now()),
                }),
            },
        );
    }

    pub(crate) fn record_ready(
        &self,
        project_id: &ProjectId,
        commit: Option<String>,
    ) -> LayerfsProjectStatus {
        let mut map = self.0.lock().expect("layerfs prewarm tracker poisoned");
        if let Some(existing) = map.get(project_id).and_then(|e| e.status.as_ref())
            && existing.state == LayerfsProjectInitState::Initializing
        {
            return existing.clone();
        }
        let commit = commit.filter(|c| !c.trim().is_empty());
        let (next_gen, prev) = map
            .get(project_id)
            .map(|e| (e.generation.saturating_add(1), e.status.as_ref()))
            .unwrap_or((1, None));
        let status = LayerfsProjectStatus {
            project_id: project_id.as_str().to_owned(),
            state: LayerfsProjectInitState::Ready,
            commit: commit.or_else(|| prev.and_then(|s| s.commit.clone())),
            error: None,
            started_at: prev.and_then(|s| s.started_at.clone()),
            finished_at: prev
                .and_then(|s| s.finished_at.clone())
                .or_else(|| Some(IsoDateTime::now())),
        };
        map.insert(
            project_id.clone(),
            PrewarmEntry {
                generation: next_gen,
                status: Some(status.clone()),
            },
        );
        status
    }

    /// Record an uncached read-only probe result only if no newer `init`/`refresh-base`
    /// mutation advanced the project's generation while the probe was in flight.
    pub(crate) fn record_ready_if_generation(
        &self,
        project_id: &ProjectId,
        expected_generation: u64,
        commit: Option<String>,
    ) -> LayerfsProjectStatus {
        let mut map = self.0.lock().expect("layerfs prewarm tracker poisoned");
        let current_gen = map.get(project_id).map(|e| e.generation).unwrap_or(0);
        if current_gen != expected_generation
            && let Some(existing) = map.get(project_id).and_then(|e| e.status.as_ref())
        {
            return existing.clone();
        }
        let commit = commit.filter(|c| !c.trim().is_empty());
        let prev = map.get(project_id).and_then(|e| e.status.as_ref());
        let status = LayerfsProjectStatus {
            project_id: project_id.as_str().to_owned(),
            state: LayerfsProjectInitState::Ready,
            commit: commit.or_else(|| prev.and_then(|s| s.commit.clone())),
            error: None,
            started_at: prev.and_then(|s| s.started_at.clone()),
            finished_at: prev
                .and_then(|s| s.finished_at.clone())
                .or_else(|| Some(IsoDateTime::now())),
        };
        map.insert(
            project_id.clone(),
            PrewarmEntry {
                generation: current_gen.saturating_add(1),
                status: Some(status.clone()),
            },
        );
        status
    }
}

pub(crate) struct WorkspaceWrite(tokio::sync::OwnedRwLockReadGuard<()>);

impl WorkspaceWrite {
    fn spawn<T: Send + 'static>(
        self,
        job: impl FnOnce() -> T + Send + 'static,
    ) -> tokio::task::JoinHandle<T> {
        tokio::task::spawn_blocking(move || {
            let _permit = self.0;
            job()
        })
    }
}

pub(crate) async fn writable_root(state: &AppState, id: &ThreadId) -> Result<(WorkspaceWrite, String), ApiError> {
    let (write, _) = writable_thread(state, id)?;
    Ok((write, resolve_thread_workspace_root(state, id).await?))
}

fn writable_thread(
    state: &AppState,
    id: &ThreadId,
) -> Result<(WorkspaceWrite, cgear_contracts::ThreadShell), ApiError> {
    let permit = state
        .workspace_gates
        .gate(id)
        .try_read_owned()
        .map_err(|_| {
            ApiError::new(
                StatusCode::CONFLICT,
                "handoff_locked",
                "Handoff in progress.",
                false,
            )
        })?;
    let thread = state
        .orchestrator
        .get_thread_shell(id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Thread {id} not found.")))?;
    if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&thread) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "handoff_locked",
            reason,
            false,
        ));
    }
    Ok((WorkspaceWrite(permit), thread))
}

#[cfg(test)]
#[tokio::test]
async fn handoff_excludes_lifecycle_script_registration() {
    let gates = WorkspaceGates::default();
    let id = ThreadId::new("setup");
    let transfer = gates.exclusive(&id).ok().unwrap();
    let worker = gates.clone();
    let owner = id.clone();
    let (started, ready) = tokio::sync::oneshot::channel();
    let launch = tokio::task::spawn_blocking(move || {
        started.send(()).unwrap();
        worker.script_launch(&owner)
    });
    ready.await.unwrap();
    assert!(!launch.is_finished());
    drop(transfer);
    let permit = launch.await.unwrap();
    assert!(gates.exclusive(&id).is_err());
    assert!(gates.exclusive(&ThreadId::new("other")).is_ok());
    drop(permit);
    assert!(gates.exclusive(&id).is_ok());
}

#[cfg(test)]
#[tokio::test]
async fn handoff_waits_for_detached_write_and_blocks_new_writes() {
    let gates = WorkspaceGates::default();
    let id = ThreadId::new("writing");
    let write = WorkspaceWrite(gates.gate(&id).try_read_owned().unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    let (done, finished) = tokio::sync::oneshot::channel::<()>();
    drop(write.spawn(move || {
        rx.recv().unwrap();
        done
    }));
    assert!(gates.exclusive(&id).is_err());
    assert!(gates.exclusive(&ThreadId::new("other")).is_ok());
    tx.send(()).unwrap();
    // The detached job's return value is dropped after its permit.
    assert!(finished.await.is_err());
    let transfer = gates.exclusive(&id).ok().unwrap();
    assert!(gates.gate(&id).try_read_owned().is_err());
    assert!(gates.exclusive(&id).is_err());
    drop(transfer);
    assert!(gates.gate(&id).try_read_owned().is_ok());
}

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

    async fn inspect_evidence(
        &self,
        root_path: &str,
        git_ref: &str,
        paths: &[String],
        commits: &[String],
    ) -> Result<(Vec<bool>, Vec<bool>)> {
        let root = root_path.to_owned();
        let git_ref = git_ref.to_owned();
        let paths = paths.to_vec();
        let commits = commits.to_vec();
        tokio::task::spawn_blocking(move || {
            checkpoint::inspect_checkpoint_evidence(root, &git_ref, &paths, &commits)
        })
        .await?
    }
}

pub(crate) enum RawFileAccess {
    Workspace { root: String },
    UnboundLeadRasterOnly,
}

async fn resolve_thread_raw_file_access(
    state: &AppState,
    thread_id: &ThreadId,
    allow_unbound_lead_raster: bool,
) -> Result<RawFileAccess, ApiError> {
    let (workspace, fallback_root) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let conn = db.connection();
        let thread = ProjectionStore::get_thread_shell(conn, thread_id)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {thread_id} not found.")))?;
        let effective_project = ProjectionStore::resolve_effective_project(conn, &thread)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let Some(project) = effective_project else {
            if allow_unbound_lead_raster {
                return Ok(RawFileAccess::UnboundLeadRasterOnly);
            }
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "topic_no_bound_project",
                "Topic has no bound project. Bind a project first.",
                false,
            ));
        };
        (thread.workspace, project.workspace_root)
    };
    if let Some(ws) = workspace.as_ref() {
        let root = ws.root_path.trim();
        if !root.is_empty() {
            if ws.mode != cgear_contracts::WorkspaceMode::Shared
                || ws.backend != cgear_contracts::WorkspaceBackendKind::GitWorktree
            {
                let router = state.workspace_router.clone();
                let ws_clone = ws.clone();
                tokio::task::spawn_blocking(move || {
                    cgear_contracts::WorkspaceBackend::ensure_ready(router.as_ref(), &ws_clone)
                })
                .await
                .map_err(|err| ApiError::internal(err.to_string()))?
                .map_err(map_workspace_backend_err)?;
            }
            return Ok(RawFileAccess::Workspace {
                root: root.to_owned(),
            });
        }
    }
    let root = fallback_root.trim();
    if root.is_empty() {
        return Err(ApiError::bad_request(format!(
            "Thread {thread_id} has no configured workspace root."
        )));
    }
    Ok(RawFileAccess::Workspace {
        root: root.to_owned(),
    })
}

fn map_workspace_backend_err(err: cgear_contracts::WorkspaceBackendError) -> ApiError {
    let status = match &err {
        cgear_contracts::WorkspaceBackendError::MountUnavailable { .. }
        | cgear_contracts::WorkspaceBackendError::MountBroken { .. } => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        cgear_contracts::WorkspaceBackendError::CapacityExceeded { .. } => {
            StatusCode::INSUFFICIENT_STORAGE
        }
        cgear_contracts::WorkspaceBackendError::Unavailable { .. }
        | cgear_contracts::WorkspaceBackendError::Unsupported { .. } => StatusCode::CONFLICT,
        cgear_contracts::WorkspaceBackendError::NotARepository(_) => StatusCode::BAD_REQUEST,
        cgear_contracts::WorkspaceBackendError::Io(_)
        | cgear_contracts::WorkspaceBackendError::CommandFailed(_) => {
            StatusCode::INTERNAL_SERVER_ERROR
        }
    };
    ApiError::new(status, err.code(), err.to_string(), status.is_server_error())
}

pub(crate) async fn get_workspace_backends(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<cgear_contracts::WorkspaceBackendCapabilities> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let layerfs_bin = {
        let db = state.db();
        cgear_core::SettingsStore::get_server_settings(db.connection())
            .ok()
            .and_then(|s| s.layerfs_bin)
    };
    let mut layerfs = tokio::task::spawn_blocking(move || {
        cgear_workspace::probe_layerfs_capability(layerfs_bin.as_deref())
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?;
    if layerfs.available
        && !state
            .workspace_router
            .has_backend(cgear_contracts::WorkspaceBackendKind::Layerfs)
    {
        layerfs.available = false;
        layerfs.reason = Some("LayerFS backend is not registered on this server".to_owned());
    }
    Ok(Json(cgear_contracts::WorkspaceBackendCapabilities {
        git_worktree: state
            .workspace_router
            .has_backend(cgear_contracts::WorkspaceBackendKind::GitWorktree),
        layerfs,
    }))
}

pub(crate) async fn post_thread_workspace_remount(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<Value> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Peer links may not remount thread workspaces.",
            false,
        ));
    }
    let tid = ThreadId::new(thread_id);
    let (_write, thread) = writable_thread(&state, &tid)?;
    if thread.link_origin.as_ref().is_some_and(|link| link.fenced) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Workspace remount is not allowed on fenced peer links.",
            false,
        ));
    }
    let Some(binding) = thread.workspace.clone() else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} does not have an isolated LayerFS workspace."),
            false,
        ));
    };
    if binding.backend != cgear_contracts::WorkspaceBackendKind::Layerfs {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} uses {:?}, not LayerFS.", binding.backend),
            false,
        ));
    }
    let caller = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        ProjectionStore::layerfs_caller_for_thread(db.connection(), &thread)
            .unwrap_or_else(|_| format!("thread:{}", tid.as_str()))
    };
    let _mount = state.orchestrator.lock_layerfs_mount(&binding.root_path).await;
    let expected_handle = binding.layerfs.as_ref().map(|m| m.workspace_handle.clone());
    let old_last_commit_id = binding
        .layerfs
        .as_ref()
        .and_then(|m| m.last_commit_id.clone());
    let mut updated = cgear_contracts::WorkspaceBackend::remount_workspace(
        state.workspace_router.as_ref(),
        &binding,
        &caller,
    )
    .await
    .map_err(map_workspace_backend_err)?;

    enum RemountPersistOutcome {
        Updated(cgear_contracts::WorkspaceBinding),
        ThreadDeleted,
        WorkspaceChanged,
    }

    {
        let mut db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let outcome = db
            .transaction(|tx| -> anyhow::Result<RemountPersistOutcome> {
                let Some(current_thread) = ProjectionStore::get_thread_shell(tx, &tid)? else {
                    return Ok(RemountPersistOutcome::ThreadDeleted);
                };
                let current_meta = current_thread
                    .workspace
                    .as_ref()
                    .filter(|w| w.backend == cgear_contracts::WorkspaceBackendKind::Layerfs)
                    .and_then(|w| w.layerfs.as_ref());
                let current_handle = current_meta.map(|m| m.workspace_handle.clone());
                if current_handle != expected_handle {
                    return Ok(RemountPersistOutcome::WorkspaceChanged);
                }
                if let (Some(curr), Some(ref mut upd_meta)) =
                    (current_meta, updated.layerfs.as_mut())
                {
                    let advanced_concurrently = curr.last_commit_id != old_last_commit_id
                        && curr.last_commit_id.is_some();
                    if advanced_concurrently || upd_meta.last_commit_id.is_none() {
                        upd_meta.last_commit_id = curr.last_commit_id.clone();
                    }
                }
                ProjectionStore::record_layerfs_remount(
                    tx, expected_handle.as_deref().ok_or_else(|| anyhow::anyhow!("missing LayerFS handle"))?,
                    &updated,
                    cgear_core::projection::LayerfsRemount::Rework,
                )?;
                Ok(RemountPersistOutcome::Updated(updated.clone()))
            })
            .map_err(|err| ApiError::internal(err.to_string()))?;
        match outcome {
            RemountPersistOutcome::Updated(persisted_ws) => {
                updated = persisted_ws;
            }
            RemountPersistOutcome::ThreadDeleted => {
                return Err(ApiError::not_found(format!(
                    "Thread {tid} was deleted while remounting its workspace."
                )));
            }
            RemountPersistOutcome::WorkspaceChanged => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "workspace_changed",
                    format!("Thread {tid}'s workspace changed while remounting."),
                    false,
                ));
            }
        }
    }

    Ok(Json(json!({ "workspace": updated })))
}

pub(crate) async fn post_project_layerfs_init(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<(StatusCode, Json<LayerfsProjectStatus>), ApiError> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Peer links may not initialize project LayerFS bases.",
            false,
        ));
    }
    let pid = ProjectId::new(project_id);
    let project = state
        .orchestrator
        .get_project_shell(&pid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Project {pid} not found.")))?;
    if !state
        .workspace_router
        .has_backend(cgear_contracts::WorkspaceBackendKind::Layerfs)
    {
        return Err(map_workspace_backend_err(
            cgear_contracts::WorkspaceBackendError::Unavailable {
                backend: cgear_contracts::WorkspaceBackendKind::Layerfs,
                reason: "LayerFS backend is not registered or available on this host".to_owned(),
            },
        ));
    }
    let initial = match state.layerfs_prewarm.try_begin(&pid) {
        Ok(status) => status,
        Err((code, existing)) => return Ok((code, Json(existing))),
    };

    let router = state.workspace_router.clone();
    let tracker = state.layerfs_prewarm.clone();
    let root = project.workspace_root.clone();
    let pid_task = pid.clone();
    tokio::spawn(async move {
        let init_res = cgear_contracts::WorkspaceBackend::prewarm_project_for(
            router.as_ref(),
            cgear_contracts::WorkspaceBackendKind::Layerfs,
            &root,
        )
        .await;
        match init_res {
            Ok(()) => {
                let commit = cgear_contracts::WorkspaceBackend::get_project_base_status(
                    router.as_ref(),
                    &root,
                    "system:cgear",
                )
                .await
                .ok()
                .flatten();
                tracker.finish_ready(&pid_task, commit);
            }
            Err(err) => {
                tracker.finish_failed(&pid_task, err.to_string());
            }
        }
    });

    Ok((StatusCode::ACCEPTED, Json(initial)))
}

pub(crate) async fn get_project_layerfs_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> ApiResult<LayerfsProjectStatus> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let pid = ProjectId::new(project_id);
    let project = state
        .orchestrator
        .get_project_shell(&pid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Project {pid} not found.")))?;

    let (cached, generation) = state.layerfs_prewarm.get_with_generation(&pid);
    if let Some(cached) = cached {
        return Ok(Json(cached));
    }
    if !state
        .workspace_router
        .has_backend(cgear_contracts::WorkspaceBackendKind::Layerfs)
    {
        return Ok(Json(LayerfsProjectStatus {
            project_id: pid.as_str().to_owned(),
            state: LayerfsProjectInitState::Idle,
            commit: None,
            error: Some("LayerFS backend is not registered on this host".to_owned()),
            started_at: None,
            finished_at: None,
        }));
    }

    match cgear_contracts::WorkspaceBackend::get_project_base_status(
        state.workspace_router.as_ref(),
        &project.workspace_root,
        "system:cgear",
    )
    .await
    {
        Ok(Some(commit)) => Ok(Json(
            state
                .layerfs_prewarm
                .record_ready_if_generation(&pid, generation, Some(commit)),
        )),
        Ok(None) => {
            if let Some(current) = state.layerfs_prewarm.get(&pid) {
                return Ok(Json(current));
            }
            Ok(Json(LayerfsProjectStatus {
                project_id: pid.as_str().to_owned(),
                state: LayerfsProjectInitState::Idle,
                commit: None,
                error: None,
                started_at: None,
                finished_at: None,
            }))
        }
        Err(err) => {
            if let Some(current) = state.layerfs_prewarm.get(&pid) {
                return Ok(Json(current));
            }
            Ok(Json(LayerfsProjectStatus {
                project_id: pid.as_str().to_owned(),
                state: LayerfsProjectInitState::Idle,
                commit: None,
                error: Some(err.to_string()),
                started_at: None,
                finished_at: None,
            }))
        }
    }
}

pub(crate) async fn post_project_layerfs_refresh_base(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> ApiResult<Value> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Peer links may not refresh project LayerFS bases.",
            false,
        ));
    }
    let pid = ProjectId::new(project_id);
    let project = state
        .orchestrator
        .get_project_shell(&pid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Project {pid} not found.")))?;
    let commit = cgear_contracts::WorkspaceBackend::refresh_project_base(
        state.workspace_router.as_ref(),
        &project.workspace_root,
        "system:cgear",
    )
    .await
    .map_err(map_workspace_backend_err)?;
    state.layerfs_prewarm.record_ready(&pid, Some(commit.clone()));
    Ok(Json(json!({
        "projectId": pid.as_str(),
        "commit": commit,
    })))
}

pub(crate) async fn post_workspace_layerfs_compact(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<cgear_contracts::LayerfsCompactResult> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Peer links may not compact the LayerFS store.",
            false,
        ));
    }
    let result = cgear_contracts::WorkspaceBackend::compact_store(
        state.workspace_router.as_ref(),
        "system:cgear",
    )
    .await
    .map_err(map_workspace_backend_err)?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnmountThreadWorkspaceRequest {
    #[serde(default)]
    pub discard: bool,
}

fn thread_has_active_run(thread: &cgear_contracts::ThreadShell) -> bool {
    thread.active_run_id.is_some()
        || matches!(
            thread.status,
            cgear_contracts::ThreadStatus::Running | cgear_contracts::ThreadStatus::WaitingApproval
        )
}

fn thread_has_active_pty(pty_manager: &cgear_workspace::PtyManager, thread_id: &ThreadId) -> bool {
    pty_manager.list_sessions(thread_id).iter().any(|s| s.running)
}

fn is_layerfs_worker_thread(caller: &str, thread: &cgear_contracts::ThreadShell) -> bool {
    !caller.contains(":lead:")
        && (caller.contains(":worker:")
            || thread.lineage.relationship_to_parent
                == Some(cgear_contracts::ThreadRelationship::Subagent))
}

fn persist_layerfs_commit_if_unchanged(
    state: &AppState,
    tid: &ThreadId,
    expected_handle: &Option<String>,
    commit_id: &str,
) -> Result<Option<cgear_contracts::WorkspaceBinding>, ApiError> {
    let mut db = state
        .orchestrator
        .db()
        .lock()
        .expect("database mutex poisoned");
    db.transaction(|tx| -> anyhow::Result<Option<cgear_contracts::WorkspaceBinding>> {
        let Some(current_thread) = ProjectionStore::get_thread_shell(tx, tid)? else {
            return Ok(None);
        };
        let Some(mut ws) = current_thread.workspace.clone() else {
            return Ok(None);
        };
        if ws.backend != cgear_contracts::WorkspaceBackendKind::Layerfs {
            return Ok(None);
        }
        let Some(ref mut meta) = ws.layerfs else {
            return Ok(None);
        };
        if Some(meta.workspace_handle.clone()) != *expected_handle {
            return Ok(None);
        }
        meta.last_commit_id = Some(commit_id.to_owned());
        ProjectionStore::update_thread_workspace(tx, tid, &ws)?;
        Ok(Some(ws))
    })
    .map_err(|err| ApiError::internal(err.to_string()))
}

fn mount_work_pending(conn: &rusqlite::Connection, id: &ThreadId) -> anyhow::Result<bool> {
    Ok(ProjectionStore::has_pending_layerfs_capture(conn, id)? || conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM runs WHERE thread_id = ?1 AND status IN ('queued','running')
            UNION ALL SELECT 1 FROM checkpoints WHERE thread_id = ?1 AND status = 'pending'
            UNION ALL SELECT 1 FROM pending_settle_scripts WHERE thread_id = ?1
            UNION ALL SELECT 1 FROM worktree_setup WHERE thread_id = ?1 AND status IN ('pending','starting','waiting'))",
        [id.as_str()], |row| row.get(0),
    )?)
}

#[derive(Clone, Copy)]
enum UnmountPolicy {
    Explicit,
    SettledWorkers,
    Automatic(u32),
}

impl UnmountPolicy {
    fn eligible(self, conn: &rusqlite::Connection, thread: &cgear_contracts::ThreadShell) -> anyhow::Result<bool> {
        match self {
            Self::Explicit => Ok(true),
            Self::SettledWorkers => {
                let caller = ProjectionStore::layerfs_caller_for_thread(conn, thread)?;
                Ok((thread.archived_at.is_some() || thread.settled_at.is_some())
                    && is_layerfs_worker_thread(&caller, thread))
            }
            Self::Automatic(minutes) => {
                use rusqlite::OptionalExtension;

                // A user remount starts a fresh rework window, even on a settled thread.
                let Some(handle) = layerfs_handle_of(thread) else { return Ok(false) };
                let lifecycle = conn.query_row(
                    "SELECT remounted_at FROM layerfs_mount_lifecycle WHERE workspace_handle = ?1",
                    [handle], |row| row.get::<_, Option<String>>(0),
                ).optional()?;
                let remounted_at = match lifecycle {
                    Some(None) => return Ok(false),
                    Some(Some(at)) => Some(IsoDateTime::new(at)),
                    None => None,
                };
                let transition = thread.archived_at.as_ref().or(thread.settled_at.as_ref());
                if transition.is_some() && transition > remounted_at.as_ref() {
                    return Ok(true);
                }
                let activity = thread.last_activity_at.as_ref().unwrap_or(&thread.updated_at);
                let last_use = remounted_at.as_ref().map_or(activity, |at| at.max(activity));
                Ok(minutes > 0 && last_use.age_secs().is_some_and(|age| age >= i64::from(minutes) * 60))
            }
        }
    }
}

fn layerfs_handle_of(thread: &cgear_contracts::ThreadShell) -> Option<&str> {
    thread
        .workspace
        .as_ref()
        .filter(|w| w.backend == cgear_contracts::WorkspaceBackendKind::Layerfs)
        .and_then(|w| w.layerfs.as_ref())
        .map(|m| m.workspace_handle.as_str())
}

fn layerfs_threads(conn: &rusqlite::Connection, handle: Option<&str>) -> anyhow::Result<Vec<cgear_contracts::ThreadShell>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id FROM threads WHERE json_extract(workspace_json, '$.backend') = 'layerfs'
         AND (json_extract(workspace_json, '$.layerfs.workspaceHandle') = ?1
              OR (?1 IS NULL AND NOT EXISTS (
                  SELECT 1 FROM layerfs_mount_lifecycle
                  WHERE workspace_handle = json_extract(threads.workspace_json, '$.layerfs.workspaceHandle')
                  AND remounted_at IS NULL)))
         ORDER BY id"
    )?;
    let ids = stmt.query_map([handle], |row| row.get::<_, String>(0))?;
    let mut threads = Vec::new();
    for id in ids {
        if let Some(thread) = ProjectionStore::get_thread_shell(conn, &ThreadId::new(id?))? {
            threads.push(thread);
        }
    }
    Ok(threads)
}

fn threads_sharing_layerfs_handle(
    conn: &rusqlite::Connection,
    handle: &str,
) -> Result<Vec<cgear_contracts::ThreadShell>, ApiError> {
    layerfs_threads(conn, Some(handle)).map_err(|err| ApiError::internal(err.to_string()))
}

struct SharedHandleGuards {
    locked_ids: std::collections::BTreeSet<ThreadId>,
    _guards: Vec<tokio::sync::OwnedRwLockWriteGuard<()>>,
}

impl SharedHandleGuards {
    fn ensure_locked(&mut self, state: &AppState, id: &ThreadId) -> Result<(), ApiError> {
        if !self.locked_ids.contains(id) {
            let guard = state.workspace_gates.exclusive(id)?;
            self.locked_ids.insert(id.clone());
            self._guards.push(guard);
        }
        Ok(())
    }
}

fn exclusive_threads_for_unmount(
    state: &AppState,
    primary_tid: &ThreadId,
) -> Result<(SharedHandleGuards, cgear_contracts::ThreadShell), ApiError> {
    let primary_guard = state.workspace_gates.exclusive(primary_tid)?;
    let (primary, sharing_ids) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let conn = db.connection();
        let primary = ProjectionStore::get_thread_shell(conn, primary_tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {primary_tid} not found.")))?;
        let mut ids = std::collections::BTreeSet::new();
        ids.insert(primary_tid.clone());
        if let Some(handle) = layerfs_handle_of(&primary) {
            for t in threads_sharing_layerfs_handle(conn, handle)? {
                ids.insert(t.id);
            }
        }
        (primary, ids)
    };
    let mut guards = SharedHandleGuards {
        locked_ids: std::collections::BTreeSet::from([primary_tid.clone()]),
        _guards: vec![primary_guard],
    };
    for id in sharing_ids {
        guards.ensure_locked(state, &id)?;
    }
    if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&primary) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "handoff_locked",
            reason,
            false,
        ));
    }
    Ok((guards, primary))
}

fn validate_shared_handle_before_unmount(
    state: &AppState,
    guards: &mut SharedHandleGuards,
    primary_tid: &ThreadId,
    expected_handle: &str,
    policy: UnmountPolicy,
) -> Result<cgear_contracts::ThreadShell, ApiError> {
    let (primary, sharing) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let conn = db.connection();
        let primary = ProjectionStore::get_thread_shell(conn, primary_tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| {
                ApiError::not_found(format!("Thread {primary_tid} was deleted while committing."))
            })?;
        let current_handle = layerfs_handle_of(&primary);
        if current_handle != Some(expected_handle) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "workspace_changed",
                format!(
                    "Thread {primary_tid}'s workspace changed while committing before unmount."
                ),
                false,
            ));
        }
        let sharing = threads_sharing_layerfs_handle(conn, expected_handle)?;
        let path = &primary.workspace.as_ref().unwrap().root_path;
        let other_binding: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE json_extract(workspace_json, '$.rootPath') = ?1
             AND json_extract(workspace_json, '$.layerfs.workspaceHandle') IS NOT ?2)",
            rusqlite::params![path, expected_handle], |row| row.get(0),
        ).map_err(|err| ApiError::internal(err.to_string()))?;
        if other_binding {
            return Err(ApiError::new(StatusCode::CONFLICT, "workspace_busy",
                "Another workspace binding uses this mount path.", true));
        }
        let mut busy_reasons: Vec<(ThreadId, &'static str, String)> = Vec::new();
        for t in &sharing {
            if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(t) {
                busy_reasons.push((t.id.clone(), "handoff_locked", reason));
                continue;
            }
            if t.link_origin.as_ref().is_some_and(|l| l.fenced) {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    format!(
                        "Workspace unmount is not allowed while shared thread {} is a fenced peer link.",
                        t.id
                    ),
                    false,
                ));
            }
            if thread_has_active_run(t)
                || t.pending_request_count > 0
                || mount_work_pending(conn, &t.id).map_err(|err| ApiError::internal(err.to_string()))?
            {
                busy_reasons.push((
                    t.id.clone(),
                    "workspace_busy",
                    format!(
                        "Thread {} sharing LayerFS workspace '{expected_handle}' has pending work and cannot be unmounted.",
                        t.id
                    ),
                ));
                continue;
            }
            if !policy.eligible(conn, t).map_err(|err| ApiError::internal(err.to_string()))? {
                busy_reasons.push((
                    t.id.clone(), "workspace_busy",
                    format!("Thread {} sharing LayerFS workspace '{expected_handle}' is still active.", t.id),
                ));
            }
        }
        if let Some((_, code, msg)) = busy_reasons.into_iter().next() {
            return Err(ApiError::new(StatusCode::CONFLICT, code, msg, code == "workspace_busy"));
        }
        (primary, sharing)
    };

    if let Some(ws) = &primary.workspace
        && state.pty_manager.has_running_session_under(std::path::Path::new(&ws.root_path))
    {
        return Err(ApiError::new(StatusCode::CONFLICT, "workspace_busy",
            "A terminal is running on this LayerFS mount.", true));
    }
    for t in &sharing {
        guards.ensure_locked(state, &t.id)?;
        if thread_has_active_pty(&state.pty_manager, &t.id) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "workspace_busy",
                format!(
                    "Thread {} sharing LayerFS workspace '{expected_handle}' has an active terminal session and cannot be unmounted.",
                    t.id
                ),
                true,
            ));
        }
    }
    Ok(primary)
}

pub(crate) async fn post_thread_workspace_unmount(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<Value> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Peer links may not unmount thread workspaces.",
            false,
        ));
    }
    let req: UnmountThreadWorkspaceRequest = parse_optional_json(&body)?;
    let tid = ThreadId::new(thread_id);
    // Hold exclusive workspace locks on ALL threads sharing this LayerFS workspace handle
    // across commit, post-commit revalidation, and unmount so terminal creation (shared lock)
    // and concurrent activity on sibling/parent/side-chat threads cannot race.
    let (mut guards, thread) = exclusive_threads_for_unmount(&state, &tid)?;
    if thread.link_origin.as_ref().is_some_and(|link| link.fenced) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Workspace unmount is not allowed on fenced peer links.",
            false,
        ));
    }
    let Some(binding) = thread.workspace.clone() else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} does not have an isolated LayerFS workspace."),
            false,
        ));
    };
    if binding.backend != cgear_contracts::WorkspaceBackendKind::Layerfs {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} uses {:?}, not LayerFS.", binding.backend),
            false,
        ));
    }
    let expected_handle = binding
        .layerfs
        .as_ref()
        .map(|m| m.workspace_handle.clone())
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::CONFLICT,
                "workspace_backend_unavailable",
                format!("Thread {tid}'s LayerFS workspace is missing handle metadata."),
                false,
            )
        })?;
    let _mount = state.orchestrator.lock_layerfs_mount(&binding.root_path).await;
    let expected_handle_opt = Some(expected_handle.clone());
    validate_shared_handle_before_unmount(&state, &mut guards, &tid, &expected_handle, UnmountPolicy::Explicit)?;

    let caller = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        ProjectionStore::layerfs_caller_for_thread(db.connection(), &thread)
            .unwrap_or_else(|_| format!("thread:{}", tid.as_str()))
    };
    let mut committed_id: Option<String> = None;
    let mut updated_binding = binding.clone();

    if !req.discard {
        match cgear_contracts::WorkspaceBackend::commit_workspace_state(
            state.workspace_router.as_ref(),
            &binding,
            "cgear: commit before unmount",
            &caller,
        )
        .await
        {
            Ok(Some(cid)) => {
                if let Some(ws) =
                    persist_layerfs_commit_if_unchanged(&state, &tid, &expected_handle_opt, &cid)?
                {
                    updated_binding = ws;
                }
                committed_id = Some(cid);
            }
            Ok(None) => {}
            // Fail closed on ANY commit error (including MountUnavailable / timeout):
            // never unmount a potentially dirty workspace without discard: true.
            Err(err) => return Err(map_workspace_backend_err(err)),
        }
    }

    state.orchestrator.release_idle_layerfs_sessions(&guards.locked_ids).await;
    // Revalidate ALL threads sharing this workspace handle immediately before unmount.
    validate_shared_handle_before_unmount(&state, &mut guards, &tid, &expected_handle, UnmountPolicy::Explicit)?;

    cgear_contracts::WorkspaceBackend::unmount_workspace(
        state.workspace_router.as_ref(),
        &updated_binding,
        &caller,
    )
    .await
    .map_err(map_workspace_backend_err)?;

    ProjectionStore::record_layerfs_unmount(state.db().connection(), &expected_handle)
        .map_err(|err| ApiError::internal(err.to_string()))?;

    Ok(Json(json!({
        "unmounted": true,
        "discarded": req.discard,
        "commitId": committed_id,
        "workspace": updated_binding,
    })))
}

pub(crate) async fn post_workspace_layerfs_unmount_idle(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Value> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Peer links may not unmount idle workspaces.",
            false,
        ));
    }
    if !state
        .workspace_router
        .has_backend(cgear_contracts::WorkspaceBackendKind::Layerfs)
    {
        return Err(map_workspace_backend_err(
            cgear_contracts::WorkspaceBackendError::Unavailable {
                backend: cgear_contracts::WorkspaceBackendKind::Layerfs,
                reason: "LayerFS backend is not registered or available on this host".to_owned(),
            },
        ));
    }

    let report = unmount_idle(&state, UnmountPolicy::SettledWorkers).await?;
    Ok(Json(json!({
        "unmounted": report.unmounted,
        "unmountedCount": report.unmounted.len(),
        "skipped": report.skipped,
        "errors": report.errors,
    })))
}

/// Run once on startup, after settle/archive, and once a minute for idle expiry.
pub(crate) async fn layerfs_lifecycle(state: AppState) {
    let wake = state.orchestrator.layerfs_sweep_notify();
    let mut timer = tokio::time::interval(std::time::Duration::from_secs(60));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = timer.tick() => {}
            _ = wake.notified() => {}
        }
        if state.workspace_router.has_backend(cgear_contracts::WorkspaceBackendKind::Layerfs)
            && let Err(error) = sweep_layerfs_workspaces(&state).await
        {
            tracing::warn!(%error, "LayerFS lifecycle sweep failed");
        }
    }
}

pub async fn sweep_layerfs_workspaces(state: &AppState) -> anyhow::Result<usize> {
    let minutes = SettingsStore::get_server_settings(state.db().connection())?
        .layerfs_idle_unmount_minutes.unwrap_or(cgear_contracts::DEFAULT_LAYERFS_IDLE_UNMOUNT_MINUTES);
    let report = unmount_idle(state, UnmountPolicy::Automatic(minutes)).await
        .map_err(|err| anyhow::anyhow!("{}", err.message()))?;
    for error in report.errors {
        tracing::warn!(%error, "could not release idle LayerFS workspace");
    }
    Ok(report.unmounted.len())
}

struct UnmountReport {
    unmounted: Vec<String>,
    skipped: Vec<Value>,
    errors: Vec<Value>,
}

async fn unmount_idle(state: &AppState, policy: UnmountPolicy) -> Result<UnmountReport, ApiError> {
    let candidates = state.orchestrator.with_read_transaction(|conn| {
        let mut out = Vec::new();
        for thread in layerfs_threads(conn, None)? {
            let Some(ws) = &thread.workspace else { continue };
            if thread.link_origin.as_ref().is_some_and(|l| l.fenced)
                || thread_has_active_run(&thread) || thread.pending_request_count > 0
                || (matches!(policy, UnmountPolicy::Automatic(_))
                    && !cgear_core::orchestrator::owns_layerfs_workspace(&thread.id, ws))
                || !policy.eligible(conn, &thread)?
                || mount_work_pending(conn, &thread.id)?
            {
                continue;
            }
            let caller = ProjectionStore::layerfs_caller_for_thread(conn, &thread)?;
            out.push((thread.id, caller));
        }
        Ok(out)
    }).map_err(|err| ApiError::internal(err.to_string()))?;

    let mut unmounted: Vec<String> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let mut handled_handles = std::collections::HashSet::new();

    for (tid, caller) in candidates {
        if thread_has_active_pty(&state.pty_manager, &tid) {
            skipped.push(json!({ "threadId": tid.as_str(), "reason": "active_pty" }));
            continue;
        }
        // Hold exclusive workspace locks on ALL threads sharing this LayerFS handle
        // across commit, post-commit revalidation, and unmount.
        let Ok((mut guards, thread)) = exclusive_threads_for_unmount(state, &tid) else {
            skipped.push(json!({ "threadId": tid.as_str(), "reason": "busy" }));
            continue;
        };
        let Some(binding) = thread
            .workspace
            .clone()
            .filter(|w| w.backend == cgear_contracts::WorkspaceBackendKind::Layerfs)
        else {
            continue;
        };
        let Some(expected_handle) = binding.layerfs.as_ref().map(|m| m.workspace_handle.clone())
        else {
            continue;
        };
        if matches!(policy, UnmountPolicy::Automatic(_))
            && !cgear_core::orchestrator::owns_layerfs_workspace(&tid, &binding)
        {
            continue;
        }
        let _mount = state.orchestrator.lock_layerfs_mount(&binding.root_path).await;
        if !handled_handles.insert(expected_handle.clone()) {
            continue;
        }
        if validate_shared_handle_before_unmount(state, &mut guards, &tid, &expected_handle, policy)
            .is_err()
        {
            skipped.push(json!({ "threadId": tid.as_str(), "reason": "skipped_busy" }));
            continue;
        }
        let expected_handle_opt = Some(expected_handle.clone());

        match cgear_contracts::WorkspaceBackend::commit_workspace_state(
            state.workspace_router.as_ref(),
            &binding,
            "cgear: commit idle worker before unmount",
            &caller,
        )
        .await
        {
            Ok(Some(cid)) => {
                if let Err(err) =
                    persist_layerfs_commit_if_unchanged(state, &tid, &expected_handle_opt, &cid)
                {
                    errors.push(json!({ "threadId": tid.as_str(), "error": err.message() }));
                    continue;
                }
            }
            Ok(None) => {}
            // Fail closed on ANY commit error (including MountUnavailable / timeout):
            // never unmount a potentially dirty worker workspace after commit failed.
            Err(err) => {
                errors.push(json!({ "threadId": tid.as_str(), "error": err.to_string() }));
                continue;
            }
        }

        state.orchestrator.release_idle_layerfs_sessions(&guards.locked_ids).await;
        // Revalidate ALL threads sharing this workspace handle immediately before unmount.
        if validate_shared_handle_before_unmount(state, &mut guards, &tid, &expected_handle, policy)
            .is_err()
        {
            skipped.push(json!({ "threadId": tid.as_str(), "reason": "skipped_busy" }));
            continue;
        }

        match cgear_contracts::WorkspaceBackend::unmount_workspace(
            state.workspace_router.as_ref(),
            &binding,
            &caller,
        )
        .await
        {
            Ok(()) => {
                ProjectionStore::record_layerfs_unmount(state.db().connection(), &expected_handle)
                    .map_err(|err| ApiError::internal(err.to_string()))?;
                tracing::info!(thread = %tid, workspace = %expected_handle, "unmounted idle LayerFS workspace");
                unmounted.push(tid.as_str().to_owned());
            }
            Err(err) => errors.push(json!({ "threadId": tid.as_str(), "error": err.to_string() })),
        }
    }

    Ok(UnmountReport { unmounted, skipped, errors })
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LayerfsExportGitBranchRequest {
    #[serde(default)]
    pub target_branch: Option<String>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct LayerfsProvenanceQuery {
    pub path: String,
}

fn validate_relative_provenance_path(raw: &str) -> Result<String, ApiError> {
    if raw.contains('\0') {
        return Err(ApiError::bad_request(
            "Provenance path must not contain NUL bytes.",
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request(
            "Provenance path must not be empty.",
        ));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || std::path::Path::new(trimmed).is_absolute() {
        return Err(ApiError::bad_request(
            "Provenance path must be relative to the workspace root.",
        ));
    }
    if trimmed.contains('\\') {
        return Err(ApiError::bad_request(
            "Provenance path must use forward slashes.",
        ));
    }
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(ApiError::bad_request(
                "Provenance path must not contain '..' segments.",
            ));
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        return Err(ApiError::bad_request(
            "Provenance path must name a file or directory.",
        ));
    }
    Ok(segments.join("/"))
}

fn run_git_cmd(cwd: &str, args: &[&str]) -> Result<std::process::Output, ApiError> {
    std::process::Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .map_err(|err| ApiError::internal(format!("failed to execute git: {err}")))
}

pub(crate) async fn post_thread_workspace_export_git_branch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<Value> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if session.is_peer_link {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Peer links may not export thread workspaces.",
            false,
        ));
    }
    let req: LayerfsExportGitBranchRequest = parse_optional_json(&body)?;
    let tid = ThreadId::new(thread_id);
    let (write, thread) = writable_thread(&state, &tid)?;
    if thread.link_origin.as_ref().is_some_and(|link| link.fenced) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Workspace export is not allowed on fenced peer links.",
            false,
        ));
    }
    let Some(binding) = thread.workspace.clone() else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} does not have an isolated LayerFS workspace."),
            false,
        ));
    };
    if binding.backend != cgear_contracts::WorkspaceBackendKind::Layerfs {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} uses {:?}, not LayerFS.", binding.backend),
            false,
        ));
    }
    let project_root = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        ProjectionStore::resolve_effective_project(db.connection(), &thread)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map(|p| p.workspace_root)
            .ok_or_else(|| {
                ApiError::new(
                    StatusCode::CONFLICT,
                    "topic_no_bound_project",
                    "Thread has no bound project.",
                    false,
                )
            })?
    };

    let router = state.workspace_router.clone();
    let result = write
        .spawn(move || -> Result<Value, ApiError> {
            cgear_contracts::WorkspaceBackend::ensure_ready(router.as_ref(), &binding)
                .map_err(map_workspace_backend_err)?;

            let mount_path = binding.root_path.clone();
            let symbolic_out = run_git_cmd(&mount_path, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
            let detected_branch = if symbolic_out.status.success() {
                let s = String::from_utf8_lossy(&symbolic_out.stdout).trim().to_owned();
                (!s.is_empty()).then_some(s)
            } else {
                None
            };
            let source_branch = detected_branch
                .clone()
                .or_else(|| binding.branch.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned));
            let src_ref = match detected_branch {
                Some(ref b) => format!("refs/heads/{b}"),
                None => "HEAD".to_owned(),
            };

            let target_branch = match req.target_branch.as_deref() {
                Some(raw) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() || trimmed != raw {
                        return Err(ApiError::bad_request(
                            "targetBranch must be a non-empty branch name without surrounding whitespace.",
                        ));
                    }
                    trimmed.to_owned()
                }
                None => source_branch.ok_or_else(|| {
                    ApiError::bad_request(
                        "Source workspace is detached and has no recorded branch; provide targetBranch.",
                    )
                })?,
            };
            if target_branch.starts_with('-') || target_branch.contains('\0') {
                return Err(ApiError::bad_request("Invalid targetBranch name."));
            }
            let check_fmt = run_git_cmd(
                &project_root,
                &["check-ref-format", "--branch", &target_branch],
            )?;
            if !check_fmt.status.success() {
                let detail = String::from_utf8_lossy(&check_fmt.stderr).trim().to_owned();
                return Err(ApiError::bad_request(format!(
                    "Invalid targetBranch '{target_branch}': {detail}"
                )));
            }

            let host_head_out = run_git_cmd(&project_root, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
            if host_head_out.status.success() {
                let host_branch = String::from_utf8_lossy(&host_head_out.stdout).trim().to_owned();
                if host_branch == target_branch {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "branch_checked_out",
                        format!("Branch '{target_branch}' is currently checked out in the host repository."),
                        false,
                    ));
                }
            }

            let target_ref = format!("refs/heads/{target_branch}");
            let exists_out = run_git_cmd(&project_root, &["show-ref", "--verify", "--quiet", &target_ref])?;
            if exists_out.status.success() && !req.force {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "branch_already_exists",
                    format!("Branch '{target_branch}' already exists in the host repository. Pass force: true to overwrite."),
                    false,
                ));
            }

            // Git-native export only; never invoke `layerfs branch merge`.
            let refspec = if req.force {
                format!("+{src_ref}:{target_ref}")
            } else {
                format!("{src_ref}:{target_ref}")
            };
            let fetch_out = run_git_cmd(
                &project_root,
                &["fetch", "--no-tags", "--", &mount_path, &refspec],
            )?;
            if !fetch_out.status.success() {
                let stderr = String::from_utf8_lossy(&fetch_out.stderr).trim().to_owned();
                if stderr.contains("checked out at") || stderr.contains("refusing to fetch into branch") {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "branch_checked_out",
                        stderr,
                        false,
                    ));
                }
                if stderr.contains("non-fast-forward") {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "branch_already_exists",
                        stderr,
                        false,
                    ));
                }
                return Err(ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "git_export_failed",
                    format!("Failed to export branch '{target_branch}': {stderr}"),
                    true,
                ));
            }

            let rev_spec = format!("{target_ref}^{{commit}}");
            let sha_out = run_git_cmd(&project_root, &["rev-parse", "--verify", &rev_spec])?;
            if !sha_out.status.success() {
                let stderr = String::from_utf8_lossy(&sha_out.stderr).trim().to_owned();
                return Err(ApiError::internal(format!(
                    "Exported branch '{target_branch}' could not be resolved: {stderr}"
                )));
            }
            let head_sha = String::from_utf8_lossy(&sha_out.stdout).trim().to_owned();

            Ok(json!({
                "branch": target_branch,
                "headSha": head_sha,
                "sourceMount": mount_path,
            }))
        })
        .await
        .map_err(|err| ApiError::internal(err.to_string()))??;

    Ok(Json(result))
}

pub(crate) async fn get_thread_workspace_provenance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<LayerfsProvenanceQuery>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    let rel_path = validate_relative_provenance_path(&query.path)?;
    let (thread, caller) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let thread = ProjectionStore::get_thread_shell(db.connection(), &tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?;
        let caller = ProjectionStore::layerfs_caller_for_thread(db.connection(), &thread)
            .unwrap_or_else(|_| format!("thread:{}", tid.as_str()));
        (thread, caller)
    };
    if thread.link_origin.as_ref().is_some_and(|link| link.fenced) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Workspace provenance is not allowed on fenced peer links.",
            false,
        ));
    }
    let Some(binding) = thread.workspace else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} does not have an isolated LayerFS workspace."),
            false,
        ));
    };
    if binding.backend != cgear_contracts::WorkspaceBackendKind::Layerfs {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("Thread {tid} uses {:?}, not LayerFS.", binding.backend),
            false,
        ));
    }
    let page = cgear_contracts::WorkspaceBackend::file_history_provenance(
        state.workspace_router.as_ref(),
        &binding,
        &rel_path,
        &caller,
    )
    .await
    .map_err(map_workspace_backend_err)?;

    Ok(Json(json!({
        "path": rel_path,
        "entries": page.entries,
        "truncated": page.truncated,
    })))
}

/// Resolves the authoritative workspace root for `thread_id`.
///
/// Prefers `thread.workspace.root_path`, otherwise falls back to the effective
/// owning project (`ProjectionStore::resolve_effective_project` — so Topic Lead
/// threads resolve to their bound primary project, or first bound project when
/// no primary is set). Never falls back to a client or server cwd.
/// Rejects unbound Topic Lead threads with `409 topic_no_bound_project`.
pub(crate) async fn resolve_thread_workspace_root(
    state: &AppState,
    thread_id: &ThreadId,
) -> Result<String, ApiError> {
    match resolve_thread_raw_file_access(state, thread_id, false).await? {
        RawFileAccess::Workspace { root } => Ok(root),
        RawFileAccess::UnboundLeadRasterOnly => unreachable!("disabled above"),
    }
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
    pub tracked_only: bool,
    pub completion_token: Option<String>,
    #[serde(default)]
    pub completion_delta: bool,
    #[serde(default)]
    pub metadata_only: bool,
    #[serde(default)]
    pub include_file_fingerprints: bool,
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
    pub expected_branch: Option<String>,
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
#[serde(rename_all = "camelCase")]
pub struct FileReadQuery {
    pub path: String,
    #[serde(default)]
    pub allow_missing: bool,
}

#[derive(Debug, Deserialize)]
pub struct FileRawQuery {
    pub path: String,
    #[serde(default)]
    pub token: Option<String>,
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
#[serde(rename_all = "camelCase")]
pub struct FileEntriesQuery {
    kind: Option<cgear_contracts::FileEntryKind>,
    #[serde(default)]
    image_only: bool,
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
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    let snapshot = tokio::task::spawn_blocking(move || vcs::git_status(root))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("vcs_error", err))?;
    Ok(Json(snapshot))
}

#[path = "review_previews.rs"]
mod review_previews;
pub(crate) use review_previews::ReviewPreviews;

pub(crate) async fn get_vcs_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<DiffQuery>,
) -> ApiResult<VcsDiffSnapshot> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id.clone())).await?;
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
    if query.metadata_only && path.as_deref().is_some_and(|p| !p.is_empty()) {
        return Err(ApiError::bad_request("metadataOnly cannot be combined with path"));
    }
    let previews = state.review_previews.clone();
    if (query.tracked_only || query.completion_token.is_some() || query.completion_delta)
        && (!query.metadata_only || !matches!(scope, GitDiffScope::Working | GitDiffScope::Unstaged)
            || query.target_ref.is_some() || query.base_ref.is_some()
            || (query.tracked_only && (query.completion_token.is_some() || query.completion_delta))) {
        return Err(ApiError::bad_request("Invalid working review completion options"));
    }
    let owner = (session.session_id.clone(), thread_id);
    let target_ref = query.target_ref;
    let base_ref = query.base_ref;
    let ignore_whitespace = query.ignore_whitespace.unwrap_or(true);
    let snapshot = tokio::task::spawn_blocking(move || {
        if query.metadata_only {
            let mut result = vcs::review_metadata(
                root.as_ref(), scope, target_ref.as_deref(), base_ref.as_deref(), ignore_whitespace,
                query.include_file_fingerprints, query.tracked_only,
            )?;
            previews.complete(owner, root, &mut result, query.include_file_fingerprints,
                query.completion_token, query.completion_delta);
            return Ok(result);
        }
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

pub(crate) async fn post_review_file_contents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<cgear_contracts::ReviewDiffFileContentsInput>, JsonRejection>,
) -> ApiResult<cgear_contracts::ReviewDiffFileContentsResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    let result = tokio::task::spawn_blocking(move || vcs::git_review_file_contents(root.as_ref(), &request))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
    Ok(Json(result))
}

pub(crate) async fn post_vcs_diff_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<cgear_contracts::ReviewDiffGroupRequest>, JsonRejection>,
) -> ApiResult<cgear_contracts::ReviewDiffGroup> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    let result = tokio::task::spawn_blocking(move || vcs::git_diff_group(root.as_ref(), &request))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
    Ok(Json(result))
}

pub(crate) async fn post_vcs_init(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<GitOperationResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let result = write.spawn(move || vcs::git_init(root))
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
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let result = write.spawn(move || vcs::git_pull(root))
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
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let result = write.spawn(move || {
        if let Some(expected) = parsed.expected_branch {
            if forge::current_branch(&root).as_deref() != Some(expected.as_str()) {
                return Err(ApiError::bad_request("Branch changed before push. Refresh and review the target."));
            }
        }
        vcs::git_push(root, parsed.set_upstream).map_err(|err| map_workspace_err("vcs_error", err))
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))??;
    Ok(Json(result))
}

pub(crate) async fn get_vcs_commits(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<CommitsQuery>,
) -> ApiResult<GitCommitsSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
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
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let (write, root) = writable_root(&state, &tid).await?;
    let root_for_invalidate = root.clone();
    let action_id = req.action_id.clone();
    if action_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 128) {
        return Err(ApiError::bad_request("Invalid action ID"));
    }
    let progress = state.git_progress.clone();
    let result = write.spawn(move || {
        cgear_workspace::stacked::run_with_progress(std::path::Path::new(&root), req, |phase, hook| {
            if let Some(id) = &action_id {
                let frame = cgear_contracts::WsServerFrame::GitActionProgress {
                    thread_id: tid.clone(), action_id: id.clone(), phase: phase.into(), hook,
                };
                let _ = progress.send((session.session_id.clone(), frame));
            }
        })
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
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let snapshot = write.spawn(move || {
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
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let snapshot = write.spawn(move || {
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
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let result = write.spawn(move || vcs::git_commit(root, &body.message))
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
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let snapshot = write.spawn(move || {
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
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    list_branches_for_root(root, query).await
}

fn get_project(
    state: &AppState,
    project_id: &ProjectId,
) -> Result<cgear_contracts::ProjectShell, ApiError> {
    state
        .orchestrator
        .get_project_shell(project_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found("Project not found.".to_owned()))
}

pub(crate) async fn get_project_folders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> ApiResult<cgear_contracts::WorkspaceScanFoldersResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    let result = tokio::task::spawn_blocking(move || {
        cgear_workspace::folders::scan_project_folders(&project.workspace_root)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
pub(crate) struct ProjectPullRequestQuery {
    reference: String,
}

pub(crate) async fn get_project_pull_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<ProjectPullRequestQuery>,
) -> ApiResult<PullRequestInfo> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    let pr = tokio::task::spawn_blocking(move || {
        forge::resolve_pull_request(std::path::Path::new(&project.workspace_root), &query.reference)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| ApiError::bad_request(err.to_string()))?;
    Ok(Json(pr))
}

pub(crate) async fn get_project_branches(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<BranchesQuery>,
) -> ApiResult<GitBranchesSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    list_branches_for_root(project.workspace_root, query).await
}

pub(crate) async fn get_project_git_remote(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> ApiResult<cgear_contracts::ProjectGitRemoteInfo> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    let info = tokio::task::spawn_blocking(move || vcs::git_remote_info(&project.workspace_root))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(info))
}

async fn list_branches_for_root(root: String, query: BranchesQuery) -> ApiResult<GitBranchesSnapshot> {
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
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let create = body.create.unwrap_or(false);
    let snapshot = write.spawn(move || {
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
    let root = resolve_thread_workspace_root(&state, &tid).await?;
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
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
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
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    read_file_for_root(&state, root, query).await
}

pub(crate) async fn get_project_file_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<FileReadQuery>,
) -> ApiResult<FileContent> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    read_file_for_root(&state, project.workspace_root, query).await
}

async fn read_file_for_root(
    state: &AppState,
    root: String,
    query: FileReadQuery,
) -> ApiResult<FileContent> {
    let raw_path = query.path;
    let allow_missing = query.allow_missing;
    let internal_ctx = ServerInternalPaths::from_state(state);
    let content = tokio::task::spawn_blocking(move || -> Result<FileContent, ApiError> {
        let trimmed = raw_path.trim();
        let (candidate, is_file_url) = strip_local_file_url(trimmed)?;
        if is_unc_or_network_path(candidate) {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "path_forbidden",
                "Network and UNC paths are not allowed.",
                false,
            ));
        }
        let input = std::path::Path::new(candidate);
        if is_file_url || input.is_absolute() {
            let normalized = validate_absolute_local_path(candidate)?;
            if internal_ctx.is_internal(&normalized) {
                return Err(server_internal_error());
            }
            let display_path = normalized.to_string_lossy().into_owned();
            let canonical_target = match std::fs::canonicalize(&normalized) {
                Ok(path) => path,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound && allow_missing => {
                    return Ok(FileContent {
                        exists: false,
                        path: display_path,
                        content: String::new(),
                        sha256: String::new(),
                        size_bytes: 0,
                        binary: false,
                        truncated: false,
                    });
                }
                Err(err) => return Err(map_canonicalize_error(err, &display_path)),
            };
            if internal_ctx.is_internal(&canonical_target) {
                return Err(server_internal_error());
            }
            let meta = std::fs::metadata(&canonical_target).map_err(|err| match err.kind() {
                std::io::ErrorKind::NotFound => ApiError::not_found(format!("File not found: {display_path}")),
                _ => ApiError::internal(format!("Could not inspect file: {err}")),
            })?;
            if !meta.is_file() {
                return Err(ApiError::bad_request("Path must refer to a regular file."));
            }
            filesystem::read_absolute_file(&canonical_target, &display_path, allow_missing)
                .map_err(|err| map_workspace_err("fs_error", err))
        } else {
            if let Ok(resolved) = filesystem::resolve_safe_path(&root, &raw_path)
                && internal_ctx.is_internal(&resolved)
            {
                return Err(server_internal_error());
            }
            filesystem::read_file_with_options(root, &raw_path, allow_missing)
                .map_err(|err| map_workspace_err("fs_error", err))
        }
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))??;
    Ok(Json(content))
}

const MAX_RAW_FILE_BYTES: u64 = 128 * 1024 * 1024;

fn raw_content_type_for_path(path: &std::path::Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "pdf" => "application/pdf",
        "md" | "markdown" | "mdx" => "text/markdown; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "jsonl" => "application/x-ndjson; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "tsv" => "text/tab-separated-values; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "txt" | "log" | "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go"
        | "java" | "c" | "h" | "cc" | "cpp" | "hpp" | "sh" | "bash" | "zsh" | "toml"
        | "yaml" | "yml" | "xml" | "css" | "scss" | "sql" | "ini" | "cfg" | "conf" => {
            "text/plain; charset=utf-8"
        }
        _ => "application/octet-stream",
    }
}

fn lexically_normalize_path(path: &std::path::Path) -> Option<PathBuf> {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    Some(out)
}

fn canonical_or_lexical(path: &std::path::Path) -> PathBuf {
    std::fs::canonicalize(path)
        .unwrap_or_else(|_| lexically_normalize_path(path).unwrap_or_else(|| path.to_path_buf()))
}

fn is_path_within(path: &std::path::Path, root: &std::path::Path) -> bool {
    path == root || path.starts_with(root)
}

fn server_internal_error() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "path_forbidden",
        "Access to server-internal files is forbidden.",
        false,
    )
}

/// Snapshot of C-Gear's own database and state paths that read-only client file
/// endpoints must never serve, aligned with upstream T3 `serverInternalPaths.ts`
/// (`/tmp/t3code` @ `739704f1`).
#[derive(Clone)]
pub(crate) struct ServerInternalPaths {
    db_path: Option<PathBuf>,
    state_dir: Option<PathBuf>,
    attachments_dir: Option<PathBuf>,
    topic_cwd_root: Option<PathBuf>,
    legacy_topic_scratch_root: Option<PathBuf>,
}

impl ServerInternalPaths {
    pub(crate) fn from_state(state: &AppState) -> Self {
        let cwd_root = state.orchestrator.effective_topic_cwd_root();
        let legacy_topic_scratch_root = cwd_root.parent().map(|parent| parent.join("topic-scratch"));
        Self {
            db_path: state.db_path.clone(),
            state_dir: state.state_dir.clone(),
            attachments_dir: Some(state.attachment_store.root_dir().to_path_buf()),
            topic_cwd_root: Some(cwd_root),
            legacy_topic_scratch_root,
        }
    }

    pub(crate) fn from_orchestrator(orchestrator: &cgear_core::Orchestrator) -> Self {
        let cwd_root = orchestrator.effective_topic_cwd_root();
        let legacy_topic_scratch_root = cwd_root.parent().map(|parent| parent.join("topic-scratch"));
        Self {
            db_path: None,
            state_dir: None,
            attachments_dir: None,
            topic_cwd_root: Some(cwd_root),
            legacy_topic_scratch_root,
        }
    }

    pub(crate) fn is_internal(&self, path: &std::path::Path) -> bool {
        // macOS does not resolve `/dev/fd/N` to the open file's path.
        if is_path_within(path, std::path::Path::new("/dev/fd")) {
            return true;
        }

        if let Some(ref attachments_dir) = self.attachments_dir {
            let attachments_dir = canonical_or_lexical(attachments_dir);
            if is_path_within(path, &attachments_dir) {
                return true;
            }
        }

        if let Some(ref cwd_root) = self.topic_cwd_root {
            let canonical_cwd = canonical_or_lexical(cwd_root);
            if is_path_within(path, &canonical_cwd) {
                return true;
            }
        }

        // Keep legacy on-disk `<data_dir>/topic-scratch` protected even after DB rows are removed.
        if let Some(ref legacy_scratch_root) = self.legacy_topic_scratch_root {
            let canonical_scratch = canonical_or_lexical(legacy_scratch_root);
            if is_path_within(path, &canonical_scratch) {
                return true;
            }
        }

        if let Some(ref db_path) = self.db_path {
            let canonical_db = canonical_or_lexical(db_path);
            if path == canonical_db {
                return true;
            }
            if let (Some(db_dir), Some(db_name), Some(file_dir), Some(file_name)) = (
                canonical_db.parent(),
                canonical_db.file_name().and_then(|n| n.to_str()),
                path.parent(),
                path.file_name().and_then(|n| n.to_str()),
            ) && file_dir == db_dir
            {
                for suffix in ["-wal", "-shm", "-journal"] {
                    if file_name == format!("{db_name}{suffix}") {
                        return true;
                    }
                }
            }
        }

        if let Some(ref state_dir) = self.state_dir {
            let canonical_state = canonical_or_lexical(state_dir);
            let secrets_dir = canonical_or_lexical(&canonical_state.join("secrets"));
            if is_path_within(path, &secrets_dir) {
                return true;
            }
            let legacy_state_scratch = canonical_or_lexical(&canonical_state.join("topic-scratch"));
            if is_path_within(path, &legacy_state_scratch) {
                return true;
            }
            if path.parent() == Some(canonical_state.as_path())
                && let Some(file_name) = path.file_name().and_then(|n| n.to_str())
            {
                let lower = file_name.to_ascii_lowercase();
                if lower == crate::lock::LOCK_FILE_NAME
                    || lower == "cgear.db"
                    || lower.starts_with("cgear.db-")
                    || lower.contains(".sqlite")
                {
                    return true;
                }
            }
        }

        false
    }
}

/// Strips a local `file://` or `file://localhost` prefix. Rejects non-local
/// authorities (e.g. `file://host/share`) as forbidden network paths.
fn strip_local_file_url(trimmed: &str) -> Result<(&str, bool), ApiError> {
    if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("file://") {
        let rest = &trimmed[7..];
        let local = if rest.len() >= 10 && rest[..10].eq_ignore_ascii_case("localhost/") {
            &rest[9..]
        } else if rest.starts_with('/') {
            rest
        } else {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "path_forbidden",
                "Network file URLs are not allowed.",
                false,
            ));
        };
        Ok((local, true))
    } else {
        Ok((trimmed, false))
    }
}

fn is_unc_or_network_path(raw: &str) -> bool {
    raw.starts_with("//") || raw.starts_with("\\\\")
}

fn has_parent_dir_segment(raw: &str) -> bool {
    use std::path::Component;
    std::path::Path::new(raw)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
        || raw.split(['/', '\\']).any(|seg| seg == "..")
}

fn validate_absolute_local_path(candidate: &str) -> Result<PathBuf, ApiError> {
    if candidate.is_empty() {
        return Err(ApiError::bad_request("File path must not be empty."));
    }
    if candidate.contains('\0') {
        return Err(ApiError::bad_request("File path contains invalid NUL byte."));
    }
    if is_unc_or_network_path(candidate) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "path_forbidden",
            "Network and UNC paths are not allowed.",
            false,
        ));
    }
    if has_parent_dir_segment(candidate) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "path_traversal",
            "Parent directory traversal is not allowed in absolute paths.",
            false,
        ));
    }
    let path = std::path::Path::new(candidate);
    if !path.is_absolute() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "path_forbidden",
            "File URL must resolve to an absolute local path.",
            false,
        ));
    }
    lexically_normalize_path(path).ok_or_else(|| {
        ApiError::new(
            StatusCode::FORBIDDEN,
            "path_traversal",
            "Invalid absolute file path.",
            false,
        )
    })
}

fn map_canonicalize_error(err: std::io::Error, trimmed: &str) -> ApiError {
    match err.kind() {
        std::io::ErrorKind::NotFound => ApiError::not_found(format!("File not found: {trimmed}")),
        std::io::ErrorKind::PermissionDenied => ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            format!("Permission denied: {trimmed}"),
            false,
        ),
        _ => ApiError::internal(format!("Could not access file: {err}")),
    }
}

fn is_safe_raster_image_extension(path: &std::path::Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "jfif" | "webp" | "gif" | "avif" | "bmp" | "ico"
    )
}

fn is_sensitive_raw_image_path(path: &std::path::Path) -> bool {
    for component in path.components() {
        if let std::path::Component::Normal(part) = component {
            let lower = part.to_string_lossy().to_ascii_lowercase();
            if lower == "secrets"
                || lower == ".ssh"
                || lower == ".gnupg"
                || lower == ".aws"
                || lower == ".env"
                || lower.starts_with(".env.")
                || lower == "auth.json"
            {
                return true;
            }
        }
    }
    false
}

fn expand_leading_tilde(candidate: &str) -> Option<String> {
    let rest = candidate.strip_prefix("~/")?;
    if rest.is_empty() || std::path::Path::new(rest).is_absolute() || rest.starts_with('\\') {
        return None;
    }
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)?;
    if !home.is_absolute() {
        return None;
    }
    home.join(rest).to_str().map(ToOwned::to_owned)
}

fn ensure_unbound_lead_raster_image(path: &std::path::Path) -> Result<(), ApiError> {
    if is_sensitive_raw_image_path(path) || !is_safe_raster_image_extension(path) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "path_forbidden",
            "Unbound Topic Lead threads may only read safe local raster image files.",
            false,
        ));
    }
    Ok(())
}

fn resolve_raw_file_path(
    access: &RawFileAccess,
    raw_path: &str,
    internal_ctx: &ServerInternalPaths,
) -> Result<PathBuf, ApiError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("File path must not be empty."));
    }
    if trimmed.contains('\0') {
        return Err(ApiError::bad_request("File path contains invalid NUL byte."));
    }

    let (candidate_str, is_file_url) = strip_local_file_url(trimmed)?;
    if is_unc_or_network_path(candidate_str) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "path_forbidden",
            "Network and UNC paths are not allowed.",
            false,
        ));
    }

    let input = std::path::Path::new(candidate_str);
    let is_absolute = is_file_url || input.is_absolute();
    let resolve_tilde_raster = |candidate: &str| -> Result<PathBuf, ApiError> {
        let expanded = expand_leading_tilde(candidate).ok_or_else(|| {
            ApiError::new(
                StatusCode::FORBIDDEN,
                "path_forbidden",
                "Invalid home-relative image path.",
                false,
            )
        })?;
        let normalized = validate_absolute_local_path(&expanded)?;
        if internal_ctx.is_internal(&normalized) {
            return Err(server_internal_error());
        }
        ensure_unbound_lead_raster_image(&normalized)?;
        let target = std::fs::canonicalize(&normalized)
            .map_err(|err| map_canonicalize_error(err, trimmed))?;
        if internal_ctx.is_internal(&target) {
            return Err(server_internal_error());
        }
        ensure_unbound_lead_raster_image(&target)?;
        Ok(target)
    };
    let canonical_target = match access {
        RawFileAccess::UnboundLeadRasterOnly => {
            if !is_file_url && candidate_str.starts_with("~/") {
                resolve_tilde_raster(candidate_str)?
            } else {
                if !is_absolute {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "topic_no_bound_project",
                        "Topic has no bound project. Bind a project first.",
                        false,
                    ));
                }
                let normalized = validate_absolute_local_path(candidate_str)?;
                if internal_ctx.is_internal(&normalized) {
                    return Err(server_internal_error());
                }
                ensure_unbound_lead_raster_image(&normalized)?;
                let target = std::fs::canonicalize(&normalized)
                    .map_err(|err| map_canonicalize_error(err, trimmed))?;
                if internal_ctx.is_internal(&target) {
                    return Err(server_internal_error());
                }
                ensure_unbound_lead_raster_image(&target)?;
                target
            }
        }
        RawFileAccess::Workspace { root } => {
            if !is_file_url && candidate_str.starts_with("~/") {
                resolve_tilde_raster(candidate_str)?
            } else if is_absolute {
                // Absolute local paths outside workspaceRoot are allowed read-only,
                // excluding UNC/network paths, `..` traversal, and server-internal files.
                let normalized = validate_absolute_local_path(candidate_str)?;
                if internal_ctx.is_internal(&normalized) {
                    return Err(server_internal_error());
                }
                let target = std::fs::canonicalize(&normalized)
                    .map_err(|err| map_canonicalize_error(err, trimmed))?;
                if internal_ctx.is_internal(&target) {
                    return Err(server_internal_error());
                }
                target
            } else {
                // Relative paths remain strictly jailed to workspaceRoot.
                let root_path = std::path::Path::new(root);
                let canonical_root = std::fs::canonicalize(root_path).map_err(|err| {
                    ApiError::internal(format!("Workspace root unavailable: {err}"))
                })?;
                let candidate = canonical_root.join(input);

                // Lexical containment check prevents leaking file existence outside the workspace via 404 vs 403.
                let Some(normalized) = lexically_normalize_path(&candidate) else {
                    return Err(ApiError::new(
                        StatusCode::FORBIDDEN,
                        "path_outside_workspace",
                        "Path escapes workspace root.",
                        false,
                    ));
                };
                if !normalized.starts_with(&canonical_root) {
                    return Err(ApiError::new(
                        StatusCode::FORBIDDEN,
                        "path_outside_workspace",
                        "Path escapes workspace root.",
                        false,
                    ));
                }

                let target = std::fs::canonicalize(&candidate)
                    .map_err(|err| map_canonicalize_error(err, trimmed))?;
                if !target.starts_with(&canonical_root) || target == canonical_root {
                    return Err(ApiError::new(
                        StatusCode::FORBIDDEN,
                        "path_outside_workspace",
                        "Path escapes workspace root.",
                        false,
                    ));
                }
                if internal_ctx.is_internal(&target) {
                    return Err(server_internal_error());
                }
                target
            }
        }
    };

    let meta = std::fs::metadata(&canonical_target)
        .map_err(|err| ApiError::internal(format!("Could not inspect file: {err}")))?;
    if !meta.is_file() {
        return Err(ApiError::bad_request("Path must refer to a regular file."));
    }
    Ok(canonical_target)
}

pub(crate) async fn get_file_raw(
    method: axum::http::Method,
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<FileRawQuery>,
) -> Result<axum::response::Response, ApiError> {
    authenticate_bearer_or_query_token(
        &state,
        &headers,
        query.token.as_deref(),
        AuthScope::OrchestrationRead,
    )?;
    let access = resolve_thread_raw_file_access(&state, &ThreadId::new(thread_id), true).await?;
    let raw_path = query.path;
    let head = method == axum::http::Method::HEAD;
    let has_range = headers.contains_key(axum::http::header::RANGE);
    let internal_ctx = ServerInternalPaths::from_state(&state);

    let (canonical_target, total) = tokio::task::spawn_blocking(move || -> Result<(PathBuf, u64), ApiError> {
        let target = resolve_raw_file_path(&access, &raw_path, &internal_ctx)?;
        let len = std::fs::metadata(&target)
            .map_err(|err| ApiError::internal(format!("Could not inspect file: {err}")))?
            .len();
        Ok((target, len))
    })
    .await
    .map_err(|err| ApiError::internal(format!("raw file worker panicked: {err}")))??;

    let mut range = if has_range {
        parse_byte_range(&headers, total)
    } else {
        ByteRangeDecision::Full
    };
    if matches!(range, ByteRangeDecision::Unsatisfiable) {
        return Ok(range_not_satisfiable_response(total));
    }

    match range {
        ByteRangeDecision::Full if !head && total > MAX_RAW_FILE_BYTES => {
            return Err(ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "file_too_large",
                "File exceeds the full-read size limit; use a Range request.",
                false,
            ));
        }
        ByteRangeDecision::Partial { start, end } if !head => {
            let max_end = start.saturating_add(MAX_RAW_FILE_BYTES - 1).min(total - 1);
            if end > max_end {
                range = ByteRangeDecision::Partial {
                    start,
                    end: max_end,
                };
            }
        }
        _ => {}
    }

    let mime = raw_content_type_for_path(&canonical_target).to_owned();
    let body = if head {
        Vec::new()
    } else {
        tokio::task::spawn_blocking(move || -> Result<Vec<u8>, ApiError> {
            use std::io::{Read, Seek, SeekFrom};
            let mut file = std::fs::File::open(&canonical_target).map_err(|err| match err.kind() {
                std::io::ErrorKind::NotFound => ApiError::not_found("File not found."),
                std::io::ErrorKind::PermissionDenied => ApiError::new(
                    StatusCode::FORBIDDEN,
                    "permission_denied",
                    "Permission denied.",
                    false,
                ),
                _ => ApiError::internal(format!("Failed to open file: {err}")),
            })?;
            match range {
                ByteRangeDecision::Full => {
                    let mut buf = Vec::with_capacity(total.min(1024 * 1024) as usize);
                    file.read_to_end(&mut buf)
                        .map_err(|err| ApiError::internal(format!("Failed to read file: {err}")))?;
                    Ok(buf)
                }
                ByteRangeDecision::Partial { start, end } => {
                    let len = end.saturating_sub(start) + 1;
                    file.seek(SeekFrom::Start(start))
                        .map_err(|err| ApiError::internal(format!("Failed to seek file: {err}")))?;
                    let mut buf = Vec::with_capacity(len.min(1024 * 1024) as usize);
                    file.take(len)
                        .read_to_end(&mut buf)
                        .map_err(|err| ApiError::internal(format!("Failed to read file range: {err}")))?;
                    Ok(buf)
                }
                ByteRangeDecision::Unsatisfiable => Ok(Vec::new()),
            }
        })
        .await
        .map_err(|err| ApiError::internal(format!("raw file worker panicked: {err}")))??
    };

    let csp = if mime.starts_with("text/html") || mime == "image/svg+xml" {
        Some("sandbox")
    } else {
        None
    };
    Ok(build_byte_range_response(
        body,
        total,
        mime,
        "private, no-cache".to_owned(),
        range,
        csp,
    ))
}

pub(crate) async fn post_file_write(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<FileWriteRequest>, JsonRejection>,
) -> ApiResult<FileWriteResult> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let (write, root) = writable_root(&state, &ThreadId::new(thread_id)).await?;
    let result = write.spawn(move || filesystem::write_file(root, request))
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
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    let q = query.q;
    let case_sensitive = query.case_sensitive;
    let whole_word = query.whole_word;
    let use_regex = query.regex;
    let result = tokio::task::spawn_blocking(move || {
        // Match T3 PROJECT_CONTENT_SEARCH_LIMIT across files. The workspace
        // keeps a separate 100-hit per-file budget and the UI windows the result.
        filesystem::search_files_content(root, &q, 500, case_sensitive, whole_word, use_regex)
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
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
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
    let internal_ctx = ServerInternalPaths::from_state(&state);
    if let Some(ref raw) = path
        && !raw.trim().is_empty()
    {
        let normalized = canonical_or_lexical(std::path::Path::new(raw.trim()));
        if internal_ctx.is_internal(&normalized) {
            return Err(server_internal_error());
        }
    }
    let mut result =
        tokio::task::spawn_blocking(move || filesystem::browse_directory(path.as_deref()))
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(|err| map_workspace_err("fs_error", err))?;
    let current = canonical_or_lexical(std::path::Path::new(&result.path));
    if internal_ctx.is_internal(&current) {
        return Err(server_internal_error());
    }
    result
        .entries
        .retain(|entry| !internal_ctx.is_internal(&canonical_or_lexical(std::path::Path::new(&entry.path))));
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

// Resolve filesystem aliases after releasing the database connection.
async fn existing_project(
    state: &AppState,
    root: PathBuf,
) -> Result<(PathBuf, Option<cgear_contracts::ProjectShell>), ApiError> {
    let orch = state.orchestrator.clone();
    tokio::task::spawn_blocking(move || {
        let root = std::fs::canonicalize(&root).unwrap_or(root);
        let projects = orch
            .with_read_connection(|conn| ProjectionStore::list_projects(conn, false))
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let project = projects.into_iter().find(|proj| {
            std::path::Path::new(&proj.workspace_root) == root
                || std::fs::canonicalize(&proj.workspace_root).is_ok_and(|p| p == root)
        });
        Ok((root, project))
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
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
    tokio::fs::create_dir_all(&scratch_dir).await.map_err(|err| {
        ApiError::internal(format!(
            "Failed to create scratch directory {}: {err}",
            scratch_dir.display()
        ))
    })?;
    let (canonical_dir, existing) = existing_project(&state, scratch_dir).await?;
    let workspace_root = canonical_dir.to_string_lossy().into_owned();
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

pub(crate) fn resolve_clone_destination(
    projects_root: &std::path::Path,
    url: &str,
    destination_dir: Option<&str>,
    name: Option<&str>,
) -> Result<(PathBuf, String), ApiError> {
    let valid_url = cgear_workspace::clone::validate_clone_url(url)
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
    let inferred = cgear_workspace::clone::infer_repo_name(&valid_url);
    let trimmed_name = name.map(str::trim).filter(|s| !s.is_empty());

    let dest = if let Some(raw_dest) = destination_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw_dest);
        cgear_workspace::clone::validate_destination_path(&candidate)
            .map_err(|err| ApiError::bad_request(err.to_string()))?;
        if candidate.is_absolute() {
            candidate
        } else {
            projects_root.join(candidate)
        }
    } else {
        let folder = trimmed_name
            .or(inferred.as_deref())
            .ok_or_else(|| {
                ApiError::bad_request(
                    "Could not infer repository folder name from URL; provide `name` or `destinationDir`.",
                )
            })?;
        let valid_folder = cgear_workspace::clone::validate_destination_name(folder)
            .map_err(|err| ApiError::bad_request(err.to_string()))?;
        projects_root.join(valid_folder)
    };

    let title = trimmed_name
        .map(str::to_owned)
        .or(inferred)
        .or_else(|| dest.file_name().and_then(|s| s.to_str()).map(str::to_owned))
        .unwrap_or_else(|| "Project".to_owned());

    Ok((dest, title))
}

pub(crate) async fn post_clone_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<CloneProjectResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let parsed: CloneProjectRequest = serde_json::from_slice(&body)
        .map_err(|err| ApiError::bad_request(format!("Invalid clone request JSON: {err}")))?;

    let valid_url = cgear_workspace::clone::validate_clone_url(&parsed.url)
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
    let branch = parsed
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(cgear_workspace::clone::validate_branch_name)
        .transpose()
        .map_err(|err| ApiError::bad_request(err.to_string()))?;

    let (dest, title) = resolve_clone_destination(
        &state.projects_root(),
        &valid_url,
        parsed.destination_dir.as_deref(),
        parsed.name.as_deref(),
    )?;
    if state.orchestrator.overlaps_topic_cwd_root(&dest.to_string_lossy()) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Cannot clone a repository into the server-internal Topic runtime cwd directory.",
            false,
        ));
    }

    if let Ok(meta) = tokio::fs::symlink_metadata(&dest).await {
        if !meta.is_dir() {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "destination_exists",
                format!("Destination path already exists and is not a directory: {}", dest.display()),
                false,
            ));
        }
        let non_empty = tokio::fs::read_dir(&dest)
            .await
            .map_err(|err| ApiError::internal(format!("Failed to inspect destination: {err}")))?
            .next_entry()
            .await
            .map_err(|err| ApiError::internal(format!("Failed to inspect destination: {err}")))?
            .is_some();
        if non_empty {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "destination_not_empty",
                format!("Destination directory already exists and is not empty: {}", dest.display()),
                false,
            ));
        }
    }

    let req = cgear_workspace::clone::CloneRepositoryRequest {
        url: valid_url,
        destination_dir: dest,
        branch,
        timeout: None,
    };
    let cloned = tokio::task::spawn_blocking(move || cgear_workspace::clone::clone_repository(req))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| {
            let msg = err.to_string();
            let lower = msg.to_ascii_lowercase();
            if lower.contains("timed out") {
                ApiError::new(StatusCode::GATEWAY_TIMEOUT, "clone_timeout", msg, true)
            } else if lower.contains("already exists") {
                ApiError::new(StatusCode::CONFLICT, "destination_exists", msg, false)
            } else {
                ApiError::new(StatusCode::BAD_GATEWAY, "clone_failed", msg, false)
            }
        })?;

    let workspace_root = cloned.path.to_string_lossy().into_owned();
    let project_id = ProjectId::generate();
    let receipt = state
        .orchestrator
        .dispatch_with_ceiling(
            OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title,
                workspace_root: workspace_root.clone(),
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
                .unwrap_or_else(|| "Failed to register cloned project.".to_owned()),
        ));
    }

    let project = state
        .orchestrator
        .get_project_shell(&project_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::internal("Registered cloned project not found.".to_owned()))?;

    Ok(Json(CloneProjectResponse {
        project,
        path: workspace_root,
        remote_url: cloned.remote_url,
        branch: cloned.branch,
    }))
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
    let raw_root = resolve_thread_workspace_root(&state, &tid).await?;
    let (canonical_dir, existing) = existing_project(&state, raw_root.into()).await?;
    let workspace_root = canonical_dir.to_string_lossy().into_owned();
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
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    let q = query.query;
    let limit = query.limit.unwrap_or(80).clamp(1, 500);
    let filter = cgear_contracts::FileEntryFilter { kind: query.kind, image_only: query.image_only };
    let result =
        tokio::task::spawn_blocking(move || filesystem::search_file_entries(root, &q, limit, filter))
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(|err| map_workspace_err("fs_error", err))?;
    Ok(Json(result))
}

#[path = "project_scripts.rs"]
pub(crate) mod project_scripts;

pub(crate) async fn get_project_scripts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<ProjectScriptsSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let snapshot =
        project_scripts::load_project_scripts(&state, &ThreadId::new(thread_id)).await?;
    Ok(Json(snapshot))
}

pub(crate) async fn run_project_script(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Json(request): Json<cgear_contracts::RunProjectScriptRequest>,
) -> ApiResult<TerminalSessionInfo> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    let (write, location) = terminal_location(&state, &tid).await?;
    let script = request.script;
    let scripts = project_scripts::load_project_scripts(&state, &tid).await?;
    if !scripts.scripts.contains(&script) {
        return Err(ApiError::new(StatusCode::CONFLICT, "script_changed",
            "Project scripts changed. Review the updated menu before running.", false));
    }
    let owner = session.has_scope(AuthScope::TerminalRead).then_some(session.session_id);
    write.spawn(move || {
        state.pty_manager.launch_manual_script(
            &tid, &location, &script.command, script.options.stop_on_settle.unwrap_or(false),
            owner.as_ref().map(|id| id.as_str()), request.preferred_terminal_id.as_ref(),
            || Ok(state.orchestrator.get_thread_shell(&tid)?.is_some_and(|thread|
                thread.archived_at.is_none() && cgear_core::orchestrator::check_handoff_mutation_lock(&thread).is_none())),
        )
    }).await.map_err(|err| ApiError::internal(err.to_string()))?
        .map(Json).map_err(|err| map_workspace_err("terminal_error", err))
}

pub(crate) async fn get_worktree_setup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<Option<cgear_contracts::WorktreeSetupSnapshot>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    crate::worktree_setup::snapshot(state.db().connection(), &ThreadId::new(thread_id))
        .map(Json).map_err(|err| ApiError::internal(err.to_string()))
}

pub(crate) async fn retry_worktree_setup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Json(request): Json<cgear_contracts::RetryWorktreeSetup>,
) -> ApiResult<cgear_contracts::WorktreeSetupSnapshot> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let id = ThreadId::new(thread_id);
    let (_permit, _) = writable_thread(&state, &id)?;
    let setup = state.orchestrator.worktree_setup()
        .ok_or_else(|| ApiError::internal("Worktree setup unavailable."))?;
    let snapshot = crate::worktree_setup::retry(
        state.db().connection(), &id, request, state.orchestrator.config().host_max_runtime_mode,
    ).map_err(|error| ApiError::internal(error.to_string()))?
        .ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "setup_changed",
            "Setup or project settings changed. Reload before retrying.", false))?;
    tokio::spawn(async move {
        if let Err(error) = setup.prepare(&id).await {
            tracing::warn!(%error, "worktree setup retry failed");
        }
    });
    Ok(Json(snapshot))
}

fn validate_save_project_scripts_request(
    request: &SaveProjectScriptsRequest,
) -> Result<(), ApiError> {
    if request.scripts.len() > 100 {
        return Err(ApiError::bad_request("At most 100 project scripts are allowed"));
    }
    let mut ids = std::collections::HashSet::new();
    let mut names = std::collections::HashSet::new();
    for script in &request.scripts {
        let suffix = script.id.strip_prefix("settings:").unwrap_or_default();
        if script.source != "settings" || suffix.is_empty() || script.id.len() > 100
            || !suffix.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || !ids.insert(&script.id) || !names.insert(script.name.to_lowercase())
            || script.name.trim().is_empty() || script.name != script.name.trim()
            || script.name.chars().any(char::is_control) || script.name.encode_utf16().count() > 100
            || script.command.trim().is_empty() || script.command.contains('\0')
            || script.command.encode_utf16().count() > 16_384
            || script.options.preview_url.as_ref().is_some_and(|url| url.len() > 2048 || url.chars().any(char::is_control))
        {
            return Err(ApiError::bad_request("Invalid or duplicate project script"));
        }
    }
    Ok(())
}

pub(crate) async fn get_project_scripts_by_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> ApiResult<ProjectScriptSettings> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let pid = ProjectId::new(project_id);
    let _ = get_project(&state, &pid)?;
    let db = state.db();
    let settings = SettingsStore::get_project_scripts(db.connection(), &pid)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(settings))
}

pub(crate) async fn save_project_scripts_by_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    payload: Result<Json<SaveProjectScriptsRequest>, JsonRejection>,
) -> ApiResult<ProjectScriptSettings> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    validate_save_project_scripts_request(&request)?;
    let pid = ProjectId::new(project_id);
    let mut db = state.db();
    let tx = db.connection_mut().transaction().map_err(|err| ApiError::internal(err.to_string()))?;
    if ProjectionStore::get_project_shell(&tx, &pid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .is_none()
    {
        return Err(ApiError::not_found("Project not found.".to_owned()));
    }
    let next = SettingsStore::save_project_scripts(&tx, &pid, request)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "scripts_changed",
            "Project scripts changed. Reload before saving.".to_owned(), false))?;
    tx.commit().map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(next))
}

pub(crate) async fn save_project_scripts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<SaveProjectScriptsRequest>, JsonRejection>,
) -> ApiResult<ProjectScriptSettings> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    validate_save_project_scripts_request(&request)?;
    let mut db = state.db();
    let tx = db.connection_mut().transaction().map_err(|err| ApiError::internal(err.to_string()))?;
    let thread = ProjectionStore::get_thread_shell(&tx, &ThreadId::new(thread_id))
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found("Thread not found"))?;
    let effective_pid = ProjectionStore::resolve_effective_project_id(&tx, &thread)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::CONFLICT,
                "topic_no_bound_project",
                "Topic has no bound project. Bind a project first.",
                false,
            )
        })?;
    let next = SettingsStore::save_project_scripts(&tx, &effective_pid, request)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "scripts_changed",
            "Project scripts changed. Reload before saving.".to_owned(), false))?;
    tx.commit().map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(next))
}

async fn terminal_location(
    state: &AppState,
    tid: &ThreadId,
) -> Result<(WorkspaceWrite, PtyLocation), ApiError> {
    let (write, thread) = writable_thread(state, tid)?;
    let project = {
        let db = state.orchestrator.db().lock().expect("database mutex poisoned");
        ProjectionStore::resolve_effective_project(db.connection(), &thread)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| {
                ApiError::new(
                    StatusCode::CONFLICT,
                    "topic_no_bound_project",
                    "Topic has no bound project. Bind a project first.",
                    false,
                )
            })?
    };
    let project_root = project.workspace_root.trim();
    if project_root.is_empty() {
        return Err(ApiError::bad_request("Project root is unavailable."));
    }
    let is_worktree = thread.workspace.as_ref()
        .is_some_and(|ws| ws.mode == cgear_contracts::WorkspaceMode::Worktree);
    let cwd = thread.workspace.as_ref().map_or(project_root, |ws| ws.root_path.trim());
    if cwd.is_empty() {
        return Err(ApiError::bad_request("Terminal workspace is unavailable."));
    }
    if let Some(ws) = thread.workspace.as_ref()
        && ws.mode == cgear_contracts::WorkspaceMode::Worktree
        && ws.backend == cgear_contracts::WorkspaceBackendKind::Layerfs
    {
        let router = state.workspace_router.clone();
        let ws_clone = ws.clone();
        tokio::task::spawn_blocking(move || {
            cgear_contracts::WorkspaceBackend::ensure_ready(router.as_ref(), &ws_clone)
        })
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(map_workspace_backend_err)?;
    }
    Ok((write, PtyLocation {
        cwd: PathBuf::from(cwd),
        project_root: PathBuf::from(project_root),
        is_worktree,
    }))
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
    let (write, location) = terminal_location(&state, &tid).await?;
    let pty = state.pty_manager.clone();
    let orchestrator = state.orchestrator.clone();
    let info = write.spawn(move || {
        pty.create_session_if(&tid, location, req, || {
            Ok(orchestrator.get_thread_shell(&tid)?.is_some_and(|thread| thread.archived_at.is_none()))
        })
    })
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("terminal_error", err))?
        .ok_or_else(|| ApiError::new(
            StatusCode::CONFLICT, "terminal_owner_inactive", "Thread archived or deleted.", false,
        ))?;
    Ok(Json(info))
}

pub(crate) async fn get_terminals(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<Vec<TerminalSessionInfo>> {
    authenticate_with_scope(&state, &headers, AuthScope::TerminalRead)?;
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(&state, &tid)?;
    Ok(Json(state.pty_manager.list_sessions(&tid)))
}

fn owned_terminal_id(state: &AppState, thread_id: String, terminal_id: String) -> Result<TerminalId, ApiError> {
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(state, &tid)?;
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
    Ok(term_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalGeneration {
    session_generation: String,
}

pub(crate) async fn post_terminal_restart(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, terminal_id)): Path<(String, String)>,
    Query(expected): Query<TerminalGeneration>,
) -> ApiResult<TerminalSessionInfo> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let (write, location) = terminal_location(&state, &ThreadId::new(thread_id.clone())).await?;
    let id = owned_terminal_id(&state, thread_id, terminal_id)?;
    let pty = state.pty_manager.clone();
    let info = write.spawn(move || {
        pty.restart_exited(&id, &expected.session_generation, &location)
    }).await.map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("terminal_error", err))?;
    Ok(Json(info))
}

pub(crate) async fn post_terminal_clear(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, terminal_id)): Path<(String, String)>,
    Query(expected): Query<TerminalGeneration>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let term_id = owned_terminal_id(&state, thread_id, terminal_id)?;
    state.pty_manager.clear_history(&term_id, &expected.session_generation)
        .map_err(|err| map_workspace_err("terminal_error", err))?;
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn delete_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, terminal_id)): Path<(String, String)>,
    Query(expected): Query<TerminalGeneration>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let term_id = owned_terminal_id(&state, thread_id, terminal_id)?;
    let pty = state.pty_manager.clone();
    tokio::task::spawn_blocking(move || pty.close_session(&term_id, &expected.session_generation))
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
    let root = resolve_thread_workspace_root(&state, &tid).await?;
    let snapshot = state
        .pr_watcher
        .get_snapshot_cached(root, None, query.refresh)
        .await;
    Ok(Json(snapshot))
}

async fn writable_pr_root(state: &AppState, id: &ThreadId) -> Result<(WorkspaceWrite, String), ApiError> {
    let (write, thread) = writable_thread(state, id)?;
    if thread.link_origin.as_ref().is_some_and(|link| link.fenced) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Pull request write operations are not allowed on fenced peer links.",
            false,
        ));
    }
    Ok((write, resolve_thread_workspace_root(state, id).await?))
}

async fn resolve_pr_target_for_http(
    state: &AppState,
    thread_id: &ThreadId,
    root: &str,
    url: Option<&str>,
    repository: Option<&str>,
    number: Option<u64>,
    host: Option<&str>,
) -> Result<forge::ParsedPullRequestTarget, ApiError> {
    let url = url.map(str::trim).filter(|s| !s.is_empty());
    let repository = repository.map(str::trim).filter(|s| !s.is_empty());
    let host = host.map(str::trim).filter(|s| !s.is_empty());

    if url.is_some() || repository.is_some() || number.is_some() {
        if url.is_none()
            && repository.is_none()
            && let Some(num) = number
        {
            let linked = state.orchestrator.db().lock().ok().and_then(|db| {
                ProjectionStore::list_thread_pull_requests(db.connection(), thread_id, None)
                    .ok()?
                    .into_iter()
                    .find(|l| l.number == num)
            });
            if let Some(link) = linked {
                return Ok(forge::ParsedPullRequestTarget {
                    host: link.host,
                    repository: link.repository,
                    number: link.number,
                    url: link.url,
                });
            }
        }
        return forge::resolve_pull_request_target(
            Some(std::path::Path::new(root)),
            url,
            repository,
            number,
            host,
        )
        .map_err(|err| ApiError::bad_request(err.to_string()));
    }

    let root_for_call = root.to_owned();
    tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let path = std::path::Path::new(&root_for_call);
        let snap = forge::get_branch_pull_request(path, None);
        if let Some(err) = snap.error {
            anyhow::bail!("{err}");
        }
        let pr = snap.pull_request.ok_or_else(|| {
            anyhow::anyhow!(
                "This thread's branch has no known PR. Pass url or number, or open one first."
            )
        })?;
        Ok(forge::parse_pull_request_url(&pr.url).unwrap_or_else(|_| {
            let h = forge::detect_forge_remote(path)
                .map(|r| r.host.to_ascii_lowercase())
                .unwrap_or_else(|| "github.com".to_owned());
            forge::ParsedPullRequestTarget {
                host: h,
                repository: pr.repo,
                number: pr.number,
                url: pr.url,
            }
        }))
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("forge_error", err))
}

pub(crate) async fn get_thread_pull_requests(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(&state, &tid)?;
    let pull_requests = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        ProjectionStore::list_thread_pull_requests(db.connection(), &tid, None)
            .map_err(|err| ApiError::internal(err.to_string()))?
    };
    Ok(Json(json!({ "pullRequests": pull_requests })))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestWatchBody {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub until: Option<cgear_contracts::PullRequestWatchUntil>,
}

pub(crate) async fn post_thread_pr_watch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let parsed: PullRequestWatchBody = parse_optional_json(&body)?;
    let tid = ThreadId::new(thread_id);
    let (_write, root) = writable_pr_root(&state, &tid).await?;
    let target = resolve_pr_target_for_http(
        &state,
        &tid,
        &root,
        parsed.url.as_deref(),
        parsed.repository.as_deref(),
        parsed.number,
        parsed.host.as_deref(),
    )
    .await?;
    let outcome = state
        .pr_watcher
        .watch_pull_request(
            &state.orchestrator,
            &tid,
            &root,
            &target.host,
            &target.repository,
            target.number,
            &target.url,
            parsed.until,
        )
        .await
        .map_err(|err| map_workspace_err("forge_error", err))?;

    let mut out = json!({
        "host": outcome.host,
        "repository": outcome.repository,
        "number": outcome.number,
        "url": outcome.url,
        "watching": outcome.watching,
        "wasWatching": outcome.was_watching,
    });
    if let Some(state_str) = outcome.state {
        out["state"] = json!(state_str);
    }
    if let Some(checks_state) = outcome.checks_state {
        out["checksState"] = json!(checks_state);
    }
    if let Some(next) = outcome.next {
        out["next"] = json!(next);
    }
    Ok(Json(out))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestUnwatchBody {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub host: Option<String>,
}

pub(crate) async fn delete_thread_pr_watch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let parsed: PullRequestUnwatchBody = parse_optional_json(&body)?;
    let tid = ThreadId::new(thread_id);
    let (_write, root) = writable_pr_root(&state, &tid).await?;
    let target = resolve_pr_target_for_http(
        &state,
        &tid,
        &root,
        parsed.url.as_deref(),
        parsed.repository.as_deref(),
        parsed.number,
        parsed.host.as_deref(),
    )
    .await?;
    let outcome = state
        .pr_watcher
        .unwatch_pull_request(
            &state.orchestrator,
            &tid,
            &target.host,
            &target.repository,
            target.number,
            &target.url,
        )
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(json!({
        "host": outcome.host,
        "repository": outcome.repository,
        "number": outcome.number,
        "url": outcome.url,
        "watching": false,
        "wasWatching": outcome.was_watching,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestRespondBody {
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub review_thread_id: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub resolved: Option<bool>,
}

pub(crate) async fn post_thread_pr_respond(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<PullRequestRespondBody>, JsonRejection>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(parsed) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let (write, root) = writable_pr_root(&state, &tid).await?;
    let has_body = parsed.body.as_deref().is_some_and(|s| !s.trim().is_empty());
    let has_thread = parsed
        .review_thread_id
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    if !has_body && (!has_thread || parsed.resolved.is_none()) {
        return Err(ApiError::bad_request(
            "Pass body, or reviewThreadId with resolved.",
        ));
    }
    if !has_thread && parsed.resolved.is_some() {
        return Err(ApiError::bad_request("resolved needs reviewThreadId."));
    }
    let target = resolve_pr_target_for_http(
        &state,
        &tid,
        &root,
        parsed.url.as_deref(),
        parsed.repository.as_deref(),
        parsed.number,
        parsed.host.as_deref(),
    )
    .await?;
    let input = forge::RespondPullRequestInput {
        review_thread_id: parsed.review_thread_id,
        body: parsed.body,
        resolved: parsed.resolved,
    };
    let number = target.number;
    let outcome = write
        .spawn(move || forge::respond_pull_request(root, number, &input))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("forge_error", err))?;
    Ok(Json(json!({
        "host": target.host,
        "repository": target.repository,
        "number": target.number,
        "url": target.url,
        "replied": outcome.replied,
        "resolved": outcome.resolved,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestInlineCommentBody {
    pub path: String,
    pub line: u64,
    #[serde(default)]
    pub start_line: Option<u64>,
    #[serde(default)]
    pub side: Option<String>,
    pub body: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestReviewBody {
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    pub verdict: String,
    #[serde(default)]
    pub expected_head_sha: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub comments: Vec<PullRequestInlineCommentBody>,
}

pub(crate) async fn post_thread_pr_review(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<PullRequestReviewBody>, JsonRejection>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(parsed) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let (write, root) = writable_pr_root(&state, &tid).await?;
    let verdict = forge::PullRequestReviewVerdict::parse(&parsed.verdict)
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
    if verdict == forge::PullRequestReviewVerdict::Approve
        && parsed
            .expected_head_sha
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
    {
        return Err(ApiError::bad_request(
            "Approving needs expectedHeadSha.",
        ));
    }
    if parsed.comments.len() > 50 {
        return Err(ApiError::bad_request(
            "At most 50 inline comments are allowed.",
        ));
    }
    let mut comments = Vec::with_capacity(parsed.comments.len());
    for (idx, item) in parsed.comments.into_iter().enumerate() {
        let path = item.path.trim().to_owned();
        let body = item.body.trim().to_owned();
        if path.is_empty() || body.is_empty() || item.line == 0 {
            return Err(ApiError::bad_request(format!(
                "comments[{idx}] requires non-empty path, body, and line > 0."
            )));
        }
        if item.start_line == Some(0) {
            return Err(ApiError::bad_request(format!(
                "comments[{idx}].startLine must be > 0."
            )));
        }
        let side = match item.side.as_deref() {
            None => forge::ReviewCommentSide::New,
            Some(raw) => forge::ReviewCommentSide::parse(raw)
                .map_err(|err| ApiError::bad_request(err.to_string()))?,
        };
        comments.push(forge::InlineReviewComment {
            path,
            line: item.line,
            start_line: item.start_line,
            side,
            body,
        });
    }
    let target = resolve_pr_target_for_http(
        &state,
        &tid,
        &root,
        parsed.url.as_deref(),
        parsed.repository.as_deref(),
        parsed.number,
        parsed.host.as_deref(),
    )
    .await?;
    let input = forge::ReviewPullRequestInput {
        verdict,
        expected_head_sha: parsed.expected_head_sha,
        body: parsed.body,
        comments,
    };
    let root_for_call = root.clone();
    let number = target.number;
    write
        .spawn(move || forge::review_pull_request(root_for_call, number, &input))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("forge_error", err))?;
    state.pr_watcher.invalidate_workspace(&root);
    Ok(Json(json!({
        "host": target.host,
        "repository": target.repository,
        "number": target.number,
        "url": target.url,
    })))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestMergeBody {
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub expected_head_sha: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub auto: Option<bool>,
}

pub(crate) async fn post_thread_pr_merge(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<PullRequestMergeBody>, JsonRejection>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(parsed) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let (write, root) = writable_pr_root(&state, &tid).await?;
    let method = match parsed.method.as_deref() {
        Some(raw) => forge::PullRequestMergeMethod::parse(raw)
            .map_err(|err| ApiError::bad_request(err.to_string()))?,
        None => forge::PullRequestMergeMethod::Merge,
    };
    let auto = parsed.auto.unwrap_or(false);
    let target = resolve_pr_target_for_http(
        &state,
        &tid,
        &root,
        parsed.url.as_deref(),
        parsed.repository.as_deref(),
        parsed.number,
        parsed.host.as_deref(),
    )
    .await?;
    let input = forge::MergePullRequestInput {
        expected_head_sha: parsed.expected_head_sha,
        method,
        auto,
    };
    let root_for_call = root.clone();
    let number = target.number;
    let outcome = write
        .spawn(move || forge::merge_pull_request(root_for_call, number, &input))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("forge_error", err))?;

    state.pr_watcher.invalidate_workspace(&root);
    let ended_now = !auto || matches!(outcome.state.as_deref(), Some("merged") | Some("closed"));
    if ended_now {
        let _ = state.pr_watcher.suppress_watch_on_self_end(
            &state.orchestrator,
            &tid,
            &target.host,
            &target.repository,
            target.number,
            outcome.updated_info.as_ref(),
        );
    } else if let Some(ref info) = outcome.updated_info {
        let updated = if let Ok(db) = state.orchestrator.db().lock() {
            ProjectionStore::update_thread_pull_request_snapshot(
                db.connection(),
                &tid,
                &target.host,
                &target.repository,
                target.number,
                info,
            )
            .unwrap_or(false)
        } else {
            false
        };
        if updated {
            let _ = state.orchestrator.broadcast_thread_updated(&tid);
        }
    }

    let mut out = json!({
        "host": target.host,
        "repository": target.repository,
        "number": target.number,
        "url": target.url,
        "state": outcome.state,
        "autoMergeEnabled": outcome.auto_merge_enabled,
    });
    if let Some(note) = outcome.note {
        out["note"] = json!(note);
    }
    Ok(Json(out))
}

pub(crate) async fn post_review_fast_forward(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Json(request): Json<cgear_contracts::ReviewFastForward>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = ThreadId::new(thread_id);
    let permit = state.workspace_gates.exclusive(&tid)?;
    let thread = state.orchestrator.get_thread_shell(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found("Thread not found."))?;
    if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&thread) {
        return Err(ApiError::new(StatusCode::CONFLICT, "handoff_locked", reason, false));
    }
    if thread.active_run_id.is_some() || thread.archived_at.is_some() {
        return Err(ApiError::bad_request("Wait for an idle, unarchived thread before updating."));
    }
    let project = {
        let db = state.orchestrator.db().lock().expect("database mutex poisoned");
        ProjectionStore::resolve_effective_project(db.connection(), &thread)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found("Project not found."))?
    };
    let binding = thread.workspace.ok_or_else(|| ApiError::bad_request("Missing review checkout."))?;
    if binding.backend != cgear_contracts::WorkspaceBackendKind::GitWorktree {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!("review fast-forward is not implemented for {:?} yet", binding.backend),
            false,
        ));
    }
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        cgear_contracts::WorkspaceBackend::validate_managed_workspace(
            state.workspace_router.as_ref(),
            std::path::Path::new(&project.workspace_root),
            &tid,
            &binding,
        )?;
        cgear_workspace::worktree::fast_forward_review(
            &state.worktrees_root,
            std::path::Path::new(&project.workspace_root),
            &tid,
            &binding,
            &request,
            || state.orchestrator.get_thread_shell(&tid).ok().flatten().is_some_and(|latest| {
                latest.project_id == thread.project_id
                    && latest.workspace.as_ref() == Some(&binding)
                    && latest.active_run_id.is_none()
                    && latest.archived_at.is_none()
                    && cgear_core::orchestrator::check_handoff_mutation_lock(&latest).is_none()
            }),
        )
    }).await.map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| ApiError::new(StatusCode::CONFLICT, "review_not_updated", err.to_string(), false))?;
    Ok(Json(json!({"ok": true})))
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
    let (write, root) = writable_root(&state, &tid).await?;
    let root_for_call = root.clone();
    let pr = write.spawn(move || forge::create_pull_request(root_for_call, &req))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| map_workspace_err("forge_error", err))?;
    state.pr_watcher.invalidate_workspace(&root);
    let target = forge::parse_pull_request_url(&pr.url).ok();
    let (host, repo, number, url) = match target {
        Some(t) => (t.host, t.repository, t.number, t.url),
        None => {
            let detected_host = forge::detect_forge_remote(&root)
                .map(|r| r.host.to_ascii_lowercase())
                .unwrap_or_else(|| match pr.forge {
                    cgear_contracts::ForgeKind::Github => "github.com".to_owned(),
                    cgear_contracts::ForgeKind::Forgejo => "codeberg.org".to_owned(),
                });
            (detected_host, pr.repo.clone(), pr.number, pr.url.clone())
        }
    };
    if number > 0 && !url.trim().is_empty() {
        let now = cgear_contracts::IsoDateTime::now();
        let linked = if let Ok(db) = state.orchestrator.db().lock() {
            ProjectionStore::upsert_thread_pull_request(
                db.connection(),
                &tid,
                &host,
                &repo,
                number,
                &url,
                cgear_contracts::PullRequestLinkSource::Created,
                &now,
                Some(&pr),
            )
            .is_ok()
        } else {
            false
        };
        if linked {
            let _ = state.orchestrator.broadcast_thread_updated(&tid);
        }
    }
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
    let root = resolve_thread_workspace_root(&state, &tid).await?;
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
    let (write, root) = writable_root(&state, &tid).await?;
    let root_for_call = root.clone();
    let failed_only = parsed.failed_only.unwrap_or(true);
    let res = write.spawn(move || {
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityQuery {
    number: u64,
    url: String,
    head_branch: String,
    head_sha: Option<String>,
    kind: cgear_contracts::PullRequestActivityKind,
    page: u32,
    #[serde(default)]
    linked: bool,
}

pub(crate) async fn get_thread_pr_activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<ActivityQuery>,
) -> ApiResult<cgear_contracts::PullRequestActivityPage> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    pull_request_activity_for_root(root, query).await
}

pub(crate) async fn get_project_pr_activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<ActivityQuery>,
) -> ApiResult<cgear_contracts::PullRequestActivityPage> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    pull_request_activity_for_root(project.workspace_root, query).await
}

async fn pull_request_activity_for_root(
    root: String,
    query: ActivityQuery,
) -> ApiResult<cgear_contracts::PullRequestActivityPage> {
    if query.page == 0 || query.number == 0 {
        return Err(ApiError::bad_request("Invalid PR number or page".to_owned()));
    }
    let result = tokio::task::spawn_blocking(move || {
        forge::fetch_pull_request_activity(
            std::path::Path::new(&root),
            query.number,
            &query.url,
            &query.head_branch,
            query.kind,
            query.page,
            query.head_sha.as_deref(),
            !query.linked,
        )
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| {
        if err.is::<forge::ActivityTargetChanged>() {
            ApiError::new(StatusCode::CONFLICT, "pr_changed", err.to_string(), false)
        } else {
            map_workspace_err("forge_error", err)
        }
    })?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestDiffQuery {
    forge: cgear_contracts::ForgeKind,
    repo: String,
    number: u64,
    #[serde(default)]
    head_sha: Option<String>,
}

pub(crate) async fn get_thread_pr_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<PullRequestDiffQuery>,
) -> ApiResult<cgear_contracts::PullRequestDiffResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    pull_request_diff_for_root(root, query).await
}

pub(crate) async fn get_project_pr_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<PullRequestDiffQuery>,
) -> ApiResult<cgear_contracts::PullRequestDiffResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    pull_request_diff_for_root(project.workspace_root, query).await
}

async fn pull_request_diff_for_root(
    root: String,
    query: PullRequestDiffQuery,
) -> ApiResult<cgear_contracts::PullRequestDiffResponse> {
    if query.number == 0 || query.repo.trim().is_empty() {
        return Err(ApiError::bad_request("Invalid PR number or repository".to_owned()));
    }
    let result = tokio::task::spawn_blocking(move || {
        forge::fetch_pull_request_diff(
            std::path::Path::new(&root),
            query.forge,
            &query.repo,
            query.number,
            query.head_sha.as_deref(),
        )
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| map_workspace_err("forge_error", err))?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscussionQuery {
    number: u64,
    url: String,
    head_branch: String,
    review_thread_id: Option<String>,
    after: Option<String>,
    #[serde(default)]
    linked: bool,
}

pub(crate) async fn get_thread_pr_discussions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<DiscussionQuery>,
) -> ApiResult<cgear_contracts::PullRequestDiscussionPage> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let root = resolve_thread_workspace_root(&state, &ThreadId::new(thread_id)).await?;
    pull_request_discussions_for_root(root, query).await
}

pub(crate) async fn get_project_pr_discussions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<DiscussionQuery>,
) -> ApiResult<cgear_contracts::PullRequestDiscussionPage> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let project = get_project(&state, &ProjectId::new(project_id))?;
    pull_request_discussions_for_root(project.workspace_root, query).await
}

async fn pull_request_discussions_for_root(
    root: String,
    query: DiscussionQuery,
) -> ApiResult<cgear_contracts::PullRequestDiscussionPage> {
    if !(1..=i32::MAX as u64).contains(&query.number)
        || [query.review_thread_id.as_ref(), query.after.as_ref()]
            .into_iter().flatten()
            .any(|v| v.trim().is_empty() || v.len() > 2048 || v.chars().any(char::is_control))
    {
        return Err(ApiError::bad_request("Invalid PR number, thread or cursor".to_owned()));
    }
    let result = tokio::task::spawn_blocking(move || {
        forge::fetch_pull_request_discussions(
            std::path::Path::new(&root),
            query.number,
            &query.url,
            &query.head_branch,
            query.review_thread_id.as_deref(),
            query.after.as_deref(),
            !query.linked,
        )
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(|err| {
        if err.is::<forge::ActivityTargetChanged>() {
            ApiError::new(StatusCode::CONFLICT, "pr_changed", err.to_string(), false)
        } else {
            map_workspace_err("forge_error", err)
        }
    })?;
    Ok(Json(result))
}

pub(crate) async fn get_task_folder_inspection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<cgear_contracts::TaskFolderInspection> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    tokio::task::spawn_blocking(move || inspect_task_folder(&state, &tid))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
}

fn inspect_task_folder(state: &AppState, tid: &ThreadId) -> ApiResult<cgear_contracts::TaskFolderInspection> {
    let (binding, project, other_roots, busy, fenced) = {
        let db = state.orchestrator.db().lock().expect("database mutex poisoned");
        let conn = db.connection();
        let thread = ProjectionStore::get_thread_shell(conn, tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found("Thread not found"))?;
        let fenced = cgear_core::orchestrator::check_handoff_mutation_lock(&thread).is_some();
        let project = ProjectionStore::resolve_effective_project(conn, &thread)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found("Project not found"))?;
        let binding = thread.workspace.filter(|ws| !ws.repositories.is_empty())
            .ok_or_else(|| ApiError::bad_request("Thread has no task folder"))?;
        let busy = thread.active_run_id.is_some() || thread.pending_request_count != 0 ||
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM runs WHERE thread_id=?1 AND status IN ('queued','running'))",
                [tid.as_str()], |row| row.get::<_, bool>(0),
            ).map_err(|err| ApiError::internal(err.to_string()))?;
        // Include archived owners. Release SQLite before resolving paths or running Git.
        let mut stmt = conn.prepare(
            "SELECT workspace_root FROM projects UNION
             SELECT json_extract(workspace_json, '$.rootPath') FROM threads
             WHERE id <> ?1 AND workspace_json IS NOT NULL",
        ).map_err(|err| ApiError::internal(err.to_string()))?;
        let roots = stmt.query_map([tid.as_str()], |row| row.get::<_, String>(0))
            .map_err(|err| ApiError::internal(err.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| ApiError::internal(err.to_string()))?;
        (binding, project.workspace_root, roots, busy, fenced)
    };
    if binding.backend != cgear_contracts::WorkspaceBackendKind::GitWorktree {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "workspace_backend_unavailable",
            format!(
                "task folder inspection is not implemented for {:?} yet",
                binding.backend
            ),
            false,
        ));
    }
    let mut report = cgear_workspace::GitWorktreeBackend::new(&state.worktrees_root)
        .inspect_task_folder(std::path::Path::new(&project), tid, &binding)
        .map_err(|_| ApiError::new(StatusCode::CONFLICT, "task_folder_unverified",
            "Could not verify the managed task folder.", false))?;
    let root = std::path::Path::new(&binding.root_path);
    if other_roots.iter().any(|path| {
        std::path::Path::new(path).starts_with(root)
            || std::fs::canonicalize(path).is_ok_and(|resolved| resolved.starts_with(root))
    }) {
        report.blockers.push("Another project or thread uses this folder".into());
    }
    if busy {
        report.blockers.push("Active run, queued work or pending request".into());
    }
    if fenced {
        report.blockers.push("Thread locked for handoff".into());
    }
    if state.pty_manager.list_sessions(tid).iter().any(|session| session.running) {
        report.blockers.push("Running terminal".into());
    }
    Ok(Json(report))
}

// ---------------------------------------------------------------------------
// Issue linking & reading endpoints
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IssueTargetQuery {
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub reference: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IssueListQuery {
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

fn map_issue_err(err: anyhow::Error) -> ApiError {
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    let status = if lower.contains("outside the project's repository") {
        StatusCode::FORBIDDEN
    } else if lower.contains("not an issue")
        || lower.contains("unsupported issue")
        || lower.contains("invalid issue")
        || lower.contains("invalid repository")
        || lower.contains("cannot be empty")
        || lower.contains("must be positive")
        || lower.contains("points to a pull request")
        || lower.contains("exceeds maximum size")
        || lower.contains("provide an issue")
    {
        StatusCode::BAD_REQUEST
    } else if lower.contains("not found") || lower.contains("404") {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::BAD_GATEWAY
    };
    ApiError::new(status, "issue_error", msg, false)
}

async fn writable_issue_root(state: &AppState, id: &ThreadId) -> Result<(WorkspaceWrite, String), ApiError> {
    let (write, thread) = writable_thread(state, id)?;
    if thread.link_origin.as_ref().is_some_and(|link| link.fenced) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Issue write operations are not allowed on fenced peer links.",
            false,
        ));
    }
    Ok((write, resolve_thread_workspace_root(state, id).await?))
}

pub(crate) async fn get_thread_issues(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> ApiResult<cgear_contracts::ThreadIssuesResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(&state, &tid)?;
    let issues = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        ProjectionStore::list_thread_issues(db.connection(), &tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
    };
    Ok(Json(cgear_contracts::ThreadIssuesResponse { issues }))
}

pub(crate) async fn post_thread_issue(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    body: Bytes,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let req: cgear_contracts::LinkIssueRequest = parse_optional_json(&body)?;
    let tid = ThreadId::new(thread_id);
    let (_write, root) = writable_issue_root(&state, &tid).await?;
    let target = cgear_workspace::forge_issues::resolve_issue_target(
        Some(std::path::Path::new(&root)),
        req.url.as_deref(),
        req.reference.as_deref(),
        req.repository.as_deref(),
        req.number,
        req.host.as_deref(),
    )
    .map_err(|err| ApiError::bad_request(err.to_string()))?;

    let remote = target.to_remote();
    let number = target.number;
    let detail = tokio::task::spawn_blocking(move || {
        cgear_workspace::forge_issues::read_issue(root, Some(&remote), number)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(map_issue_err)?;

    let link = cgear_contracts::ThreadIssueLink {
        thread_id: tid,
        forge: detail.forge,
        host: detail.host,
        repository: detail.repository,
        number: detail.number,
        url: detail.url,
        display_key: detail.display_key,
        title: detail.title,
        state: detail.state,
        source: cgear_contracts::IssueLinkSource::Manual,
        linked_at: cgear_contracts::IsoDateTime::now(),
    };
    let (saved, already_linked) = state
        .orchestrator
        .link_thread_issue(&link)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(json!({ "issue": saved, "alreadyLinked": already_linked })))
}

pub(crate) async fn delete_thread_issue(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    Query(query): Query<IssueTargetQuery>,
    body: Bytes,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let body_parsed: IssueTargetQuery = if body.is_empty() {
        IssueTargetQuery::default()
    } else {
        parse_optional_json(&body)?
    };
    let host = query.host.or(body_parsed.host);
    let repository = query.repository.or(body_parsed.repository);
    let number = query.number.or(body_parsed.number);
    let url = query.url.or(body_parsed.url);
    let reference = query.reference.or(body_parsed.reference);

    let tid = ThreadId::new(thread_id);
    let (_write, root) = writable_issue_root(&state, &tid).await?;
    let target = if let (Some(h), Some(r), Some(n)) = (
        host.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        repository.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        number.filter(|n| *n > 0),
    ) {
        (h.to_ascii_lowercase(), r.to_owned(), n)
    } else {
        let parsed = cgear_workspace::forge_issues::resolve_issue_target(
            Some(std::path::Path::new(&root)),
            url.as_deref(),
            reference.as_deref(),
            repository.as_deref(),
            number,
            host.as_deref(),
        )
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
        (parsed.host, parsed.repository, parsed.number)
    };

    let was_linked = state
        .orchestrator
        .unlink_thread_issue(&tid, &target.0, &target.1, target.2)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(json!({
        "host": target.0,
        "repository": target.1,
        "number": target.2,
        "wasLinked": was_linked,
    })))
}

pub(crate) async fn get_thread_issue_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, number)): Path<(String, u64)>,
    Query(query): Query<IssueTargetQuery>,
) -> ApiResult<cgear_contracts::IssueDetail> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    if number == 0 {
        return Err(ApiError::bad_request("Issue number must be positive."));
    }
    let tid = ThreadId::new(thread_id);
    ensure_thread_exists(&state, &tid)?;
    let root = resolve_thread_workspace_root(&state, &tid).await?;
    let linked = if query.host.is_none() && query.repository.is_none() {
        state.orchestrator.db().lock().ok().and_then(|db| {
            ProjectionStore::list_thread_issues(db.connection(), &tid)
                .ok()?
                .into_iter()
                .find(|link| link.number == number)
        })
    } else {
        None
    };
    issue_detail_for_root(root, number, query, linked).await
}

pub(crate) async fn get_project_issue_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((project_id, number)): Path<(String, u64)>,
    Query(query): Query<IssueTargetQuery>,
) -> ApiResult<cgear_contracts::IssueDetail> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    if number == 0 {
        return Err(ApiError::bad_request("Issue number must be positive."));
    }
    let project = get_project(&state, &ProjectId::new(project_id))?;
    issue_detail_for_root(project.workspace_root, number, query, None).await
}

async fn issue_detail_for_root(
    root: String,
    number: u64,
    query: IssueTargetQuery,
    linked: Option<cgear_contracts::ThreadIssueLink>,
) -> ApiResult<cgear_contracts::IssueDetail> {
    let target = if query.host.is_some() || query.repository.is_some() {
        cgear_workspace::forge_issues::resolve_issue_target(
            Some(std::path::Path::new(&root)),
            None,
            None,
            query.repository.as_deref(),
            Some(number),
            query.host.as_deref(),
        )
        .map_err(|err| ApiError::bad_request(err.to_string()))?
    } else if let Some(link) = linked {
        cgear_workspace::forge_issues::resolve_issue_target(
            Some(std::path::Path::new(&root)),
            Some(&link.url),
            None,
            Some(&link.repository),
            Some(link.number),
            Some(&link.host),
        )
        .map_err(|err| ApiError::bad_request(err.to_string()))?
    } else {
        cgear_workspace::forge_issues::resolve_issue_target(
            Some(std::path::Path::new(&root)),
            None,
            None,
            None,
            Some(number),
            None,
        )
        .map_err(|err| ApiError::bad_request(err.to_string()))?
    };

    let remote = target.to_remote();
    let detail = tokio::task::spawn_blocking(move || {
        cgear_workspace::forge_issues::read_issue(root, Some(&remote), number)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(map_issue_err)?;
    Ok(Json(detail))
}

pub(crate) async fn post_thread_issue_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((thread_id, number)): Path<(String, u64)>,
    body: Bytes,
) -> ApiResult<cgear_contracts::IssueComment> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    if number == 0 {
        return Err(ApiError::bad_request("Issue number must be positive."));
    }
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Err(ApiError::bad_request("Request body cannot be empty."));
    }
    let req: cgear_contracts::IssueCommentCreateRequest =
        serde_json::from_slice(&body).map_err(|err| ApiError::bad_request(err.to_string()))?;
    let tid = ThreadId::new(thread_id);
    let (_write, root) = writable_issue_root(&state, &tid).await?;
    let target = cgear_workspace::forge_issues::resolve_issue_target(
        Some(std::path::Path::new(&root)),
        None,
        None,
        req.repository.as_deref(),
        Some(number),
        req.host.as_deref(),
    )
    .map_err(|err| ApiError::bad_request(err.to_string()))?;

    let remote = target.to_remote();
    let comment_body = req.body;
    let comment = tokio::task::spawn_blocking(move || {
        cgear_workspace::forge_issues::comment_issue(root, Some(&remote), number, &comment_body)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(map_issue_err)?;
    Ok(Json(comment))
}

pub(crate) async fn get_project_issues(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<IssueListQuery>,
) -> ApiResult<cgear_contracts::IssueListResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let pid = ProjectId::new(project_id);
    let project = get_project(&state, &pid)?;
    let list_state = match query.state.as_deref() {
        Some(raw) if !raw.trim().is_empty() => cgear_workspace::forge_issues::IssueListState::parse(raw)
            .map_err(|err| ApiError::bad_request(err.to_string()))?,
        _ => cgear_workspace::forge_issues::IssueListState::Open,
    };
    let limit = query
        .limit
        .unwrap_or(cgear_workspace::forge_issues::DEFAULT_ISSUE_LIST_LIMIT);
    if !(1..=cgear_workspace::forge_issues::MAX_ISSUE_LIST_LIMIT).contains(&limit) {
        return Err(ApiError::bad_request(format!(
            "Parameter `limit` must be between 1 and {}.",
            cgear_workspace::forge_issues::MAX_ISSUE_LIST_LIMIT
        )));
    }
    let root = project.workspace_root;
    let q = query.query.filter(|s| !s.trim().is_empty());
    let response = tokio::task::spawn_blocking(move || {
        cgear_workspace::forge_issues::list_issues(root, list_state, q.as_deref(), limit)
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?
    .map_err(map_issue_err)?;
    Ok(Json(response))
}
