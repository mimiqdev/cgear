//! Cross-machine thread handoff routes: preview, start (lock -> export -> release -> transfer),
//! receive (apply bundle -> adopt), and cancel.

use std::path::PathBuf;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, EnvironmentId, HandoffId, HandoffTransferPayload, HandoffWorkspaceSummary,
    PeerLinkId, ProjectId, ProjectShell, ThreadHandoffMode, ThreadHandoffRecord,
    ThreadHandoffStatus, ThreadId,
};
use cgear_core::{PeerStore, ProjectionStore};
use cgear_workspace::vcs;
use serde::{Deserialize, Serialize};

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};
use crate::peer::{get_active_peer_link_with_token, peer_get_projects, peer_post_handoff_receive};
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
    pub source: HandoffWorkspaceSummary,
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

    let source = tokio::task::spawn_blocking(move || vcs::summarize_handoff_workspace(root))
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?
        .map_err(|err| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "handoff_summary_failed",
                err.to_string(),
                false,
            )
        })?;

    let target_projects =
        peer_get_projects(&state.http_client, &link.peer_base_url, &peer_token)
            .await
            .map_err(|err| {
                ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "peer_unreachable",
                    err.to_string(),
                    true,
                )
            })?;

    Ok(Json(HandoffPreviewResponse {
        source,
        target_environment_id: link.peer_environment_id,
        target_projects,
    }))
}

pub(crate) async fn post_handoff_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
    payload: Result<Json<StartHandoffRequest>, JsonRejection>,
) -> ApiResult<ThreadHandoffRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let tid = ThreadId::new(thread_id);

    let (link, peer_token) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        get_active_peer_link_with_token(&db, &req.link_id)?
    };

    let root = if req.mode == ThreadHandoffMode::WithWorkspace {
        Some(resolve_thread_workspace_root(&state, &tid)?)
    } else {
        None
    };

    // 1. Lock the source thread in Offered state before exporting/transferring.
    let offered = state
        .orchestrator
        .offer_handoff(
            &tid,
            req.mode,
            link.peer_environment_id.clone(),
            Some(req.target_project_id.clone()),
            None,
        )
        .await
        .map_err(|err| {
            let msg = err.to_string();
            let status = if msg.contains("not found") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::CONFLICT
            };
            ApiError::new(status, "handoff_offer_failed", msg, false)
        })?;

    // 2. Build portable transcript and optional workspace bundle. Cancel the Offered
    //    lock if local preparation fails so the thread stays usable.
    let prep: Result<HandoffTransferPayload, ApiError> = async {
        let (transcript_items, portable_context) = state
            .orchestrator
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

        let mut thread_shell = state
            .orchestrator
            .get_thread_shell(&tid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?;
        let mut handoff_meta = offered.clone();
        handoff_meta.summary = summary;
        thread_shell.handoff = Some(handoff_meta);

        Ok(HandoffTransferPayload {
            handoff_id: offered.id.clone(),
            thread: thread_shell,
            transcript_items,
            portable_context,
            workspace_bundle,
            target_project_id: Some(req.target_project_id.clone()),
        })
    }
    .await;

    let transfer_payload = match prep {
        Ok(payload) => payload,
        Err(err) => {
            let _ = state.orchestrator.cancel_handoff(&offered.id).await;
            return Err(err);
        }
    };

    // 3. Persist Released (read-only lock) durably BEFORE activating the target copy.
    let mut released = state
        .orchestrator
        .mark_handoff_released(&offered.id)
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;

    // Persist the workspace summary alongside the Released record if present.
    if let Some(ref summary) = transfer_payload
        .thread
        .handoff
        .as_ref()
        .and_then(|h| h.summary.clone())
    {
        released.summary = Some(summary.clone());
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let _ = PeerStore::save_handoff(db.connection(), &released);
    }

    // 4. Push the payload to the target peer.
    //    - On deterministic 4xx peer rejection (e.g. missing target project), target did not
    //      adopt: transition handoff to Failed so source is unlocked.
    //    - On network/5xx error (ambiguous delivery), keep source Released with error recorded
    //      so retrying with the same target resumes using the same handoff_id.
    if let Err(err) = peer_post_handoff_receive(
        &state.http_client,
        &link.peer_base_url,
        &peer_token,
        &transfer_payload,
    )
    .await
    {
        let err_msg = err.to_string();
        let is_client_rejection = err_msg.contains("HTTP 400")
            || err_msg.contains("HTTP 401")
            || err_msg.contains("HTTP 403")
            || err_msg.contains("HTTP 404")
            || err_msg.contains("HTTP 409")
            || err_msg.contains("HTTP 413")
            || err_msg.contains("HTTP 422")
            || err_msg.contains("status 400")
            || err_msg.contains("status 401")
            || err_msg.contains("status 403")
            || err_msg.contains("status 404")
            || err_msg.contains("status 409")
            || err_msg.contains("status 413")
            || err_msg.contains("status 422");
        if is_client_rejection {
            let _ = state
                .orchestrator
                .fail_handoff(&released.id, err_msg.clone())
                .await;
            return Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "handoff_rejected_by_peer",
                err_msg,
                false,
            ));
        }
        released.error = Some(err_msg.clone());
        {
            let db = state
                .orchestrator
                .db()
                .lock()
                .expect("database mutex poisoned");
            let _ = PeerStore::save_handoff(db.connection(), &released);
        }
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "handoff_transfer_failed",
            err_msg,
            true,
        ));
    }

    Ok(Json(released))
}

pub(crate) async fn post_peer_handoff_receive(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<HandoffTransferPayload>, JsonRejection>,
) -> ApiResult<ThreadHandoffRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(transfer) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;

    // Idempotency: return existing Adopted record without re-applying git bundle.
    let (already_adopted, existing_workspace) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let conn = db.connection();
        let existing_handoff = PeerStore::get_handoff(conn, &transfer.handoff_id)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let existing_ws = ProjectionStore::get_thread_shell(conn, &transfer.thread.id)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .and_then(|thread| thread.workspace);
        (existing_handoff, existing_ws)
    };
    if let Some(record) = already_adopted
        && record.status == ThreadHandoffStatus::Adopted
    {
        return Ok(Json(record));
    }

    // Always apply an incoming workspace bundle when present (including on handback
    // so commits/dirty edits made on the remote peer are never silently dropped).
    // Only reuse an existing workspace binding as-is for conversation-only handbacks.
    let adopted_workspace = if let Some(bundle) = transfer.workspace_bundle.clone() {
        let target_project_id = transfer
            .target_project_id
            .clone()
            .unwrap_or_else(|| transfer.thread.project_id.clone());
        let target_project = state
            .orchestrator
            .get_project_shell(&target_project_id)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| {
                ApiError::not_found(format!("Target project {target_project_id} not found."))
            })?;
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
        existing_workspace
    };

    let adopted_thread = state
        .orchestrator
        .adopt_handoff(transfer, adopted_workspace)
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;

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
