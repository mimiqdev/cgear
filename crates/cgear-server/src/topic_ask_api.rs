//! HTTP endpoints for same-environment cross-Topic Ask authorization, approval, and inspection.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, TopicAskApprovalDecision, TopicAskGrant, TopicAskGrantId, TopicAskGrantScope,
    TopicAskId, TopicAskRecord, TopicId,
};
use serde::Deserialize;

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListAsksQuery {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateAskGrantRequest {
    pub target_topic_id: TopicId,
    pub scope: TopicAskGrantScope,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RespondAskApprovalRequest {
    pub decision: TopicAskApprovalDecision,
}

pub(crate) async fn get_topic_asks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
    Query(query): Query<ListAsksQuery>,
) -> ApiResult<Vec<TopicAskRecord>> {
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
    let asks = state
        .orchestrator
        .list_topic_asks(&tid, query.limit.unwrap_or(50))
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(asks))
}

pub(crate) async fn post_respond_topic_ask(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((topic_id, ask_id)): Path<(String, String)>,
    Json(body): Json<RespondAskApprovalRequest>,
) -> ApiResult<TopicAskRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = TopicId::new(topic_id);
    let aid = TopicAskId::new(ask_id);
    let res = state
        .orchestrator
        .respond_topic_ask_approval(&tid, &aid, body.decision)
        .await
        .map_err(|err| ApiError::internal(err.to_string()))?;
    match res {
        Ok(ask) => Ok(Json(ask)),
        Err((404, msg)) => Err(ApiError::not_found(msg)),
        Err((409, msg)) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "topic_ask_conflict",
            msg,
            false,
        )),
        Err((_, msg)) => Err(ApiError::internal(msg)),
    }
}

pub(crate) async fn get_topic_ask_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
) -> ApiResult<Vec<TopicAskGrant>> {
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
        .list_topic_ask_grants(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(grants))
}

pub(crate) async fn post_create_topic_ask_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
    Json(body): Json<CreateAskGrantRequest>,
) -> ApiResult<TopicAskGrant> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = TopicId::new(topic_id);
    let grant = state
        .orchestrator
        .create_topic_ask_grant(&tid, &body.target_topic_id, body.scope)
        .map_err(|err| ApiError::bad_request(err.to_string()))?;
    Ok(Json(grant))
}

pub(crate) async fn post_revoke_topic_ask_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((topic_id, grant_id)): Path<(String, String)>,
) -> ApiResult<TopicAskGrant> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let tid = TopicId::new(topic_id);
    let gid = TopicAskGrantId::new(grant_id);
    let grant = state
        .orchestrator
        .revoke_topic_ask_grant(&tid, &gid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| {
            ApiError::not_found(format!("Topic ask grant `{gid}` not found for Topic `{tid}`."))
        })?;
    Ok(Json(grant))
}
