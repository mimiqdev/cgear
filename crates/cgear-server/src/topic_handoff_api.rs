//! HTTP endpoints for same-environment cross-Topic Handoff authorization, approval, and inspection.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, TopicHandoffApprovalDecision, TopicHandoffGrant, TopicHandoffGrantId,
    TopicHandoffGrantScope, TopicHandoffId, TopicHandoffRecord, TopicId,
};
use serde::Deserialize;

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListHandoffsQuery {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateHandoffGrantRequest {
    pub target_topic_id: TopicId,
    pub scope: TopicHandoffGrantScope,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RespondHandoffApprovalRequest {
    pub decision: TopicHandoffApprovalDecision,
}

pub(crate) async fn get_topic_handoffs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
    Query(query): Query<ListHandoffsQuery>,
) -> ApiResult<Vec<TopicHandoffRecord>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = TopicId::new(topic_id);
    if state
        .orchestrator
        .get_topic_shell(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .is_none()
    {
        return Err(ApiError::not_found(format!("Topic `{tid}` not found.")));
    }
    let handoffs = state
        .orchestrator
        .list_topic_handoffs(&tid, query.limit.unwrap_or(50))
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(handoffs))
}

pub(crate) async fn post_respond_topic_handoff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((topic_id, handoff_id)): Path<(String, String)>,
    Json(body): Json<RespondHandoffApprovalRequest>,
) -> ApiResult<TopicHandoffRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = TopicId::new(topic_id);
    let hid = TopicHandoffId::new(handoff_id);
    let res = state
        .orchestrator
        .respond_topic_handoff_approval(&tid, &hid, body.decision)
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;
    match res {
        Ok(handoff) => Ok(Json(handoff)),
        Err((404, msg)) => Err(ApiError::not_found(msg)),
        Err((409, msg)) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "topic_handoff_conflict",
            msg,
            false,
        )),
        Err((_, msg)) => Err(ApiError::internal(msg)),
    }
}

pub(crate) async fn get_topic_handoff_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
) -> ApiResult<Vec<TopicHandoffGrant>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let tid = TopicId::new(topic_id);
    if state
        .orchestrator
        .get_topic_shell(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .is_none()
    {
        return Err(ApiError::not_found(format!("Topic `{tid}` not found.")));
    }
    let grants = state
        .orchestrator
        .list_topic_handoff_grants(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(grants))
}

pub(crate) async fn post_create_topic_handoff_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
    Json(body): Json<CreateHandoffGrantRequest>,
) -> ApiResult<TopicHandoffGrant> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = TopicId::new(topic_id);
    let grant = state
        .orchestrator
        .create_topic_handoff_grant(&tid, &body.target_topic_id, body.scope)
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
    Ok(Json(grant))
}

pub(crate) async fn post_revoke_topic_handoff_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((topic_id, grant_id)): Path<(String, String)>,
) -> ApiResult<TopicHandoffGrant> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = TopicId::new(topic_id);
    let gid = TopicHandoffGrantId::new(grant_id);
    let grant = state
        .orchestrator
        .revoke_topic_handoff_grant(&tid, &gid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| {
            ApiError::not_found(format!(
                "Topic handoff grant `{gid}` not found for Topic `{tid}`."
            ))
        })?;
    Ok(Json(grant))
}
