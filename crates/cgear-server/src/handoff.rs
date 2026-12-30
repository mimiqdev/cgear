//! Cross-machine thread handoff routes: preview, start (lock -> export -> release -> transfer),
//! receive (apply bundle -> adopt), and cancel.

use std::path::PathBuf;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, EnvironmentId, HandoffId, HandoffTransferPayload, HandoffWorkspaceSummary,
    LinkOrigin, PeerLinkId, ProjectId, ProjectShell, RuntimeMode, ThreadHandoffMode,
    ThreadHandoffRecord, ThreadId, narrow_runtime_mode,
};
use cgear_core::{PeerStore, ProjectionStore};
use cgear_workspace::vcs;
use serde::{Deserialize, Serialize};

use crate::auth::runtime_mode_from_str;
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};
use crate::peer::{
    HEADER_MODE_LIMIT, get_active_peer_link_with_token, peer_get_projects,
    peer_post_handoff_receive, record_peer_call_error, record_peer_health,
};
use crate::workspace_api::resolve_thread_workspace_root;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPreviewRequest {
    pub link_id: PeerLinkId,
    #[serde(default)]
    pub target_project_id: Option<ProjectId>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPreviewResponse {
    pub source: Option<HandoffWorkspaceSummary>,
    pub target_environment_id: EnvironmentId,
    pub target_projects: Vec<ProjectShell>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartHandoffRequest {
    pub link_id: PeerLinkId,
    pub target_project_id: ProjectId,
    pub mode: ThreadHandoffMode,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelHandoffRequest {
    pub handoff_id: HandoffId,
}

pub(crate) async fn post_handoff_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<HandoffPreviewRequest>, JsonRejection>,
) -> ApiResult<HandoffPreviewResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let root = resolve_thread_workspace_root(&state, &tid)?;
    let (link, peer_token) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        get_active_peer_link_with_token(&db, &req.link_id)?
    };

    // A task folder may have no Git root. A root-only summary would also
    // misrepresent the other checkouts when the project itself is Git.
    let thread = state
        .orchestrator
        .get_thread_shell(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?;
    let source = if thread.workspace.is_some_and(|w| !w.repositories.is_empty()) {
        None
    } else {
        Some(
            tokio::task::spawn_blocking(move || vcs::summarize_handoff_workspace(root))
                .await
                .map_err(|err| ApiError::internal(err.to_string()))?
                .map_err(|err| {
                    ApiError::new(
                        StatusCode::BAD_REQUEST,
                        "handoff_summary_failed",
                        err.to_string(),
                        false,
                    )
                })?,
        )
    };

    let target_projects =
        match peer_get_projects(&state.http_client, &link.peer_base_url, &peer_token).await {
            Ok(projects) => {
                let _ = record_peer_health(state.orchestrator.db(), &link.id, true, None);
                projects
            }
            Err(err) => {
                record_peer_call_error(state.orchestrator.db(), &link.id, &err);
                return Err(ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "peer_unreachable",
                    err.to_string(),
                    true,
                ));
            }
        };

    Ok(Json(HandoffPreviewResponse {
        source,
        target_environment_id: link.peer_environment_id,
        target_projects,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdoptOriginRequest {
    link_id: PeerLinkId,
}

pub(crate) async fn post_handoff_adopt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<AdoptOriginRequest>, JsonRejection>,
) -> ApiResult<cgear_contracts::ThreadShell> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    crate::auth::require_scope(&session, AuthScope::AccessWrite).map_err(ApiError::from_auth)?;
    if session.max_runtime_mode != RuntimeMode::FullAccess
        || parse_optional_mode_limit(&headers)?.is_some_and(|m| m != RuntimeMode::FullAccess)
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "handoff_adopt_denied",
            "Full access is required to adopt a linked thread.",
            false,
        ));
    }
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let thread = state.orchestrator
        .adopt_link_origin(&ThreadId::new(thread_id), &req.link_id)
        .await
        .map_err(|err| ApiError::new(
            StatusCode::CONFLICT, "handoff_adopt_failed", err.to_string(), false,
        ))?;
    Ok(Json(thread))
}

pub(crate) async fn post_handoff_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<StartHandoffRequest>, JsonRejection>,
) -> ApiResult<ThreadHandoffRecord> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    // Keep the export and delivery alive if the initiating browser disconnects.
    tokio::spawn(send_transfer(state, ThreadId::new(thread_id), req, session.max_runtime_mode, session.session_id))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
}

async fn send_transfer(
    state: AppState,
    tid: ThreadId,
    req: StartHandoffRequest,
    caller_ceiling: RuntimeMode,
    session_id: cgear_contracts::SessionId,
) -> ApiResult<ThreadHandoffRecord> {
    execute_handoff_transfer(
        &state.orchestrator,
        &state.http_client,
        &state.workspace_gates,
        Some(state.pty_manager.as_ref()),
        tid,
        &req.link_id,
        req.target_project_id,
        req.mode,
        caller_ceiling,
        Some(&session_id),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_handoff_transfer(
    orchestrator: &cgear_core::Orchestrator,
    http_client: &crate::peer_http::PeerHttpClient,
    workspace_gates: &crate::workspace_api::WorkspaceGates,
    pty_manager: Option<&cgear_workspace::PtyManager>,
    tid: ThreadId,
    link_id: &PeerLinkId,
    target_project_id: ProjectId,
    mode: ThreadHandoffMode,
    caller_ceiling: RuntimeMode,
    source_session: Option<&cgear_contracts::SessionId>,
) -> ApiResult<ThreadHandoffRecord> {
    let caller_ceiling = narrow_runtime_mode(caller_ceiling, orchestrator.config().host_max_runtime_mode);

    let (link, peer_token) = {
        let db = orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        get_active_peer_link_with_token(&db, link_id)?
    };

    let _transfer = workspace_gates.exclusive(&tid)?;
    if pty_manager.is_some_and(|mgr| mgr.list_sessions(&tid).iter().any(|s| s.running)) {
        return Err(ApiError::new(
            StatusCode::CONFLICT, "terminal_busy",
            "Close running terminals before handing off this thread.", true,
        ));
    }
    // 1. Lock the source thread in Offered state before exporting/transferring.
    let offered = orchestrator
        .offer_handoff(
            &tid,
            mode,
            link.peer_environment_id.clone(),
            Some(target_project_id.clone()),
            None,
        )
        .await
        .map_err(|err| {
            let msg = err.to_string();
            let (status, code) = if msg.contains("not found") {
                (StatusCode::NOT_FOUND, "handoff_offer_failed")
            } else if msg.contains("limited link") || msg.contains("fenced") {
                (StatusCode::FORBIDDEN, "handoff_origin_fenced")
            } else {
                (StatusCode::CONFLICT, "handoff_offer_failed")
            };
            ApiError::new(status, code, msg, false)
        })?;

    let retrying = offered.status == cgear_contracts::ThreadHandoffStatus::Released;
    // 2. Build portable transcript and optional workspace bundle. Cancel the Offered
    //    lock if local preparation fails so the thread stays usable.
    let prep: Result<HandoffTransferPayload, ApiError> = async {
        if retrying {
            let mut saved = orchestrator.pending_handoff_export(&offered)
                .map_err(|err| ApiError::internal(err.to_string()))?;
            let ceiling = narrow_runtime_mode(link.max_runtime_mode, caller_ceiling);
            saved.thread.runtime_mode = narrow_runtime_mode(saved.thread.runtime_mode, ceiling);
            return Ok(saved);
        }
        let root = if mode == ThreadHandoffMode::WithWorkspace {
            let db = orchestrator
                .db()
                .lock()
                .expect("database mutex poisoned");
            let conn = db.connection();
            let thread = ProjectionStore::get_thread_shell(conn, &tid)
                .map_err(|err| ApiError::internal(err.to_string()))?
                .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?;
            if let Some(root) = thread
                .workspace
                .as_ref()
                .map(|ws| ws.root_path.trim())
                .filter(|root| !root.is_empty())
            {
                Some(root.to_owned())
            } else {
                let project = ProjectionStore::resolve_effective_project(conn, &thread)
                    .map_err(|err| ApiError::internal(err.to_string()))?
                    .ok_or_else(|| {
                        ApiError::new(
                            StatusCode::CONFLICT,
                            "topic_no_bound_project",
                            "Topic has no bound project. Bind a project first.",
                            false,
                        )
                    })?;
                let root = project.workspace_root.trim();
                if root.is_empty() {
                    return Err(ApiError::bad_request(format!(
                        "Thread {tid} has no configured workspace root."
                    )));
                }
                Some(root.to_owned())
            }
        } else {
            None
        };
        let (transcript_items, portable_context) = orchestrator
            .build_portable_context(&tid)
            .map_err(|err| ApiError::internal(err.to_string()))?;

        let (summary, workspace_bundle) = if let Some(root_path) = root {
            let root_for_summary = root_path.clone();
            let summary = tokio::task::spawn_blocking(move || {
                vcs::summarize_handoff_workspace(root_for_summary)
            })
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(|err| ApiError::bad_request(err.to_string()))?;

            let bundle = tokio::task::spawn_blocking(move || vcs::export_handoff_bundle(root_path))
                .await
                .map_err(|err| ApiError::internal(err.to_string()))?
                .map_err(|err| {
                    let msg = err.to_string();
                    let status = if msg.contains("50 MiB") {
                        StatusCode::PAYLOAD_TOO_LARGE
                    } else {
                        StatusCode::BAD_REQUEST
                    };
                    ApiError::new(status, "handoff_bundle_failed", msg, false)
                })?;
            (Some(summary), Some(bundle))
        } else {
            (None, None)
        };

        let mut thread_shell = orchestrator
            .get_thread_shell(&tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?;
        // Lower the exported runtime mode to the link and caller ceilings (upstream modeWithinLink).
        let link_ceiling = narrow_runtime_mode(link.max_runtime_mode, caller_ceiling);
        thread_shell.runtime_mode = narrow_runtime_mode(thread_shell.runtime_mode, link_ceiling);
        let mut handoff_meta = offered.clone();
        handoff_meta.summary = summary;
        handoff_meta.error = None;
        thread_shell.handoff = Some(handoff_meta);
        if workspace_bundle.is_none() {
            thread_shell.workspace = None;
        }

        Ok(HandoffTransferPayload {
            handoff_id: offered.id.clone(),
            thread: thread_shell,
            transcript_items,
            portable_context,
            workspace_bundle,
            target_project_id: Some(target_project_id.clone()),
        })
    }
    .await;

    let transfer_payload = match prep {
        Ok(payload) => payload,
        Err(err) => {
            if !retrying {
                let _ = orchestrator.cancel_handoff(&offered.id).await;
            }
            return Err(err);
        }
    };

    // 3. Persist Released (read-only lock) durably BEFORE activating the target copy.
    let released = if retrying {
        offered
    } else {
        let authority = source_session.map(|session_id| (link_id, session_id));
        match orchestrator.mark_handoff_released(&transfer_payload, authority).await {
            Ok(record) => record,
            Err(err) => {
                let _ = orchestrator.cancel_handoff(&offered.id).await;
                return Err(ApiError::internal(err.to_string()));
            }
        }
    };

    deliver(orchestrator, http_client, &link, &peer_token, transfer_payload, released, caller_ceiling, retrying).await
}

async fn deliver(
    orchestrator: &cgear_core::Orchestrator,
    http_client: &crate::peer_http::PeerHttpClient,
    link: &cgear_contracts::PeerLinkRecord,
    peer_token: &str,
    transfer_payload: HandoffTransferPayload,
    released: ThreadHandoffRecord,
    caller_ceiling: RuntimeMode,
    retrying: bool,
) -> ApiResult<ThreadHandoffRecord> {
    // 4. Push the payload to the target peer.
    //    - On deterministic 4xx peer rejection (e.g. missing target project), target did not
    //      adopt: transition handoff to Failed so source is unlocked.
    //    - On network/5xx error (ambiguous delivery), keep source Released with error recorded
    //      so retrying with the same target resumes using the same handoff_id.
    if let Err(err) = peer_post_handoff_receive(
        http_client,
        &link.peer_base_url,
        peer_token,
        &transfer_payload,
        narrow_runtime_mode(link.max_runtime_mode, caller_ceiling),
    )
    .await
    {
        record_peer_call_error(orchestrator.db(), &link.id, &err);
        let err_msg = format!("{err:#}");
        let is_client_rejection = err.downcast_ref::<StatusCode>().is_some_and(|status| {
            matches!(status.as_u16(), 400 | 401 | 403 | 404 | 409 | 413 | 422)
        });
        // A later rejection cannot disprove adoption on an earlier attempt.
        if is_client_rejection && !retrying {
            let _ = orchestrator
                .fail_handoff(&released.id, err_msg.clone())
                .await;
            return Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "handoff_rejected_by_peer",
                err_msg,
                false,
            ));
        }
        orchestrator
            .record_handoff_delivery(&released.id, Some(err_msg.clone()))
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?;
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "handoff_transfer_failed",
            err_msg,
            true,
        ));
    }

    let _ = record_peer_health(orchestrator.db(), &link.id, true, None);
    let confirmed = orchestrator
        .record_handoff_delivery(&released.id, None)
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(confirmed))
}

pub(crate) fn parse_optional_mode_limit(headers: &HeaderMap) -> Result<Option<RuntimeMode>, ApiError> {
    let Some(value) = headers.get(HEADER_MODE_LIMIT) else {
        return Ok(None);
    };
    let text = value
        .to_str()
        .map_err(|_| ApiError::bad_request(format!("Invalid UTF-8 in header {HEADER_MODE_LIMIT}.")))?
        .trim();
    if text.is_empty() {
        return Ok(None);
    }
    runtime_mode_from_str(text).map(Some).ok_or_else(|| {
        ApiError::bad_request(format!(
            "Invalid {HEADER_MODE_LIMIT} header `{text}`; expected approval-required, auto-accept-edits, auto, or full-access."
        ))
    })
}

fn map_handoff_receive_error(err: anyhow::Error) -> ApiError {
    if err.is::<cgear_core::orchestrator::HandoffImportConflict>() {
        return ApiError::new(StatusCode::CONFLICT, "handoff_import_conflict", err.to_string(), false);
    }
    let msg = err.to_string();
    if msg.contains("fenced") || msg.contains("limited link") {
        ApiError::new(StatusCode::FORBIDDEN, "handoff_origin_fenced", msg, false)
    } else if msg.contains("targets environment") {
        ApiError::new(StatusCode::FORBIDDEN, "handoff_target_mismatch", msg, false)
    } else if msg.contains("private topic scratch") {
        ApiError::new(StatusCode::FORBIDDEN, "handoff_scratch_forbidden", msg, false)
    } else {
        ApiError::internal(msg)
    }
}

pub(crate) async fn post_peer_handoff_receive(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<HandoffTransferPayload>, JsonRejection>,
) -> ApiResult<ThreadHandoffRecord> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let mode_limit = parse_optional_mode_limit(&headers)?;
    let effective_ceiling = mode_limit.map_or(session.max_runtime_mode, |limit| {
        narrow_runtime_mode(session.max_runtime_mode, limit)
    });
    let Json(transfer) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;

    // Derive LinkOrigin from the authenticated peer session instead of trusting the wire payload.
    // Bind link_id to the server-verified session ID so one peer cannot spoof another link's origin.
    let source_environment_id = transfer
        .thread
        .handoff
        .as_ref()
        .map(|h| h.source_environment_id.clone())
        .filter(|env| !env.as_str().trim().is_empty())
        .unwrap_or_else(|| EnvironmentId::new(format!("session:{}", session.session_id)));
    let derived_origin = LinkOrigin {
        source_environment_id,
        link_id: PeerLinkId::new(format!("session:{}", session.session_id)),
        fenced: effective_ceiling != RuntimeMode::FullAccess,
        source_topic_id: None,
    };

    // Serialize both the receipt and the checkout, including when the sender
    // loses its HTTP connection while Git is preparing the workspace.
    tokio::spawn(receive_transfer(state, transfer, effective_ceiling, derived_origin))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
}

async fn receive_transfer(
    state: AppState,
    transfer: HandoffTransferPayload,
    effective_ceiling: RuntimeMode,
    derived_origin: LinkOrigin,
) -> ApiResult<ThreadHandoffRecord> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let slot = |id: &str| {
        let mut hasher = DefaultHasher::new();
        id.hash(&mut hasher);
        hasher.finish() as usize % state.receive_locks.len()
    };
    let a = slot(transfer.thread.id.as_str());
    let b = slot(transfer.handoff_id.as_str());
    let _first = state.receive_locks[a.min(b)].lock().await;
    let _second = if a != b {
        Some(state.receive_locks[a.max(b)].lock().await)
    } else {
        None
    };

    // Validate target environment, idempotency, and fencing rules BEFORE applying any git bundle.
    if let Some(record) = state
        .orchestrator
        .validate_handoff_receive(&transfer, effective_ceiling, Some(&derived_origin))
        .map_err(map_handoff_receive_error)?
    {
        return Ok(Json(record));
    }

    let existing_thread = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        ProjectionStore::get_thread_shell(db.connection(), &transfer.thread.id)
            .map_err(|err| ApiError::internal(err.to_string()))?
    };

    let target_project_id = transfer
        .target_project_id
        .clone()
        .or_else(|| existing_thread.as_ref().and_then(|thread| thread.project_id.clone()))
        .or_else(|| transfer.thread.project_id.clone())
        .ok_or_else(|| ApiError::bad_request("Handoff payload is missing target projectId."))?;
    let target_project = state
        .orchestrator
        .get_project_shell(&target_project_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| {
            ApiError::not_found(format!("Target project {target_project_id} not found."))
        })?;
    if target_project.project_kind == cgear_contracts::ProjectKind::TopicScratch {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "handoff_scratch_forbidden",
            format!(
                "Cannot receive handoff into private topic scratch project {target_project_id}."
            ),
            false,
        ));
    }
    if let Some(ref existing) = existing_thread
        && existing.project_id.as_ref().is_some_and(|pid| {
            state
                .orchestrator
                .get_project_shell(pid)
                .ok()
                .flatten()
                .is_some_and(|p| p.project_kind == cgear_contracts::ProjectKind::TopicScratch)
        })
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "handoff_scratch_forbidden",
            format!(
                "Cannot receive handoff into private topic scratch thread {}.",
                existing.id
            ),
            false,
        ));
    }

    // Always apply an incoming workspace bundle when present (including on handback
    // so commits/dirty edits made on the remote peer are never silently dropped).
    // Only reuse an existing workspace binding as-is for conversation-only handbacks.
    let adopted_workspace = if let Some(bundle) = transfer.workspace_bundle.clone() {
        let repo_root = PathBuf::from(target_project.workspace_root);
        let worktrees_root = state.worktrees_root.clone();
        let thread_id = transfer.thread.id.clone();
        let binding = tokio::task::spawn_blocking(move || {
            vcs::apply_handoff_bundle(repo_root, &bundle, &thread_id, worktrees_root)
        })
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "handoff_apply_failed",
                err.to_string(),
                false,
            )
        })?;
        Some(binding)
    } else {
        existing_thread.and_then(|thread| thread.workspace)
    };

    let adopted_thread = state
        .orchestrator
        .adopt_handoff_with_authority(
            transfer,
            adopted_workspace,
            effective_ceiling,
            Some(derived_origin),
        )
        .await
        .map_err(map_handoff_receive_error)?;

    let record = adopted_thread
        .handoff
        .ok_or_else(|| ApiError::internal("adopted thread missing handoff record"))?;
    Ok(Json(record))
}

pub(crate) async fn post_handoff_cancel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<CancelHandoffRequest>, JsonRejection>,
) -> ApiResult<ThreadHandoffRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);
    let existing = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        PeerStore::get_handoff(db.connection(), &req.handoff_id)
            .map_err(|err| ApiError::internal(err.to_string()))?
    }
    .ok_or_else(|| ApiError::not_found(format!("Handoff {} not found.", req.handoff_id)))?;
    if existing.thread_id != tid {
        return Err(ApiError::not_found(format!(
            "Handoff {} does not belong to thread {tid}.",
            req.handoff_id
        )));
    }
    let cancelled = state
        .orchestrator
        .cancel_handoff(&req.handoff_id)
        .await
        .map_err(|err| {
            let msg = err.to_string();
            ApiError::new(StatusCode::CONFLICT, "handoff_cancel_failed", msg, false)
        })?;
    Ok(Json(cancelled))
}


mod recovery;
pub(crate) use recovery::recover_handoffs;
