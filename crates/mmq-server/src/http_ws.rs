//! Axum HTTP + WebSocket RPC surface for direct-IP clients.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use mmq_contracts::{
    AuthScope, EnvironmentDescriptor, OrchestrationCommand, PairingExchangeRequest,
    PairingExchangeResponse, ProviderInstanceId, RpcError, SessionId, WsClientFrame, WsServerFrame,
};
use mmq_core::{Orchestrator, ProviderRegistry};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::auth::{
    AuthError, AuthenticatedSession, WsTicketStore, authenticate_bearer, exchange_invite,
    is_session_active, require_scope,
};
use crate::mcp::{self, McpSessionRegistry};

#[derive(Clone)]
pub struct AppState {
    pub orchestrator: Orchestrator,
    pub registry: ProviderRegistry,
    pub mcp_registry: Arc<McpSessionRegistry>,
    pub tickets: Arc<WsTicketStore>,
    pub listen_addr: String,
    pub version: String,
}

impl AppState {
    pub fn new(
        orchestrator: Orchestrator,
        registry: ProviderRegistry,
        listen_addr: SocketAddr,
    ) -> Self {
        let endpoint = mcp::mcp_endpoint(listen_addr);
        let mcp_registry = Arc::new(McpSessionRegistry::new(orchestrator.clone(), endpoint));
        registry.set_mcp_session_factory(mcp_registry.clone());
        Self {
            orchestrator,
            registry,
            mcp_registry,
            tickets: Arc::new(WsTicketStore::new()),
            listen_addr: listen_addr.to_string(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
        }
    }

    fn db(&self) -> std::sync::MutexGuard<'_, mmq_core::Database> {
        self.orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned")
    }
}

/// Extracts a case-insensitive `Authorization: Bearer <token>` header value.
pub fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, rest) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_owned())
    }
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    code: String,
    message: String,
    retryable: bool,
}

impl ApiError {
    fn new(
        status: StatusCode,
        code: impl Into<String>,
        message: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            retryable,
        }
    }

    fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", message, false)
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", message, false)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message, false)
    }

    fn internal(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            message,
            true,
        )
    }

    fn from_auth(err: AuthError) -> Self {
        let code = err.code().to_owned();
        let retryable = matches!(err, AuthError::Internal(_));
        let status = match err {
            AuthError::Forbidden => StatusCode::FORBIDDEN,
            AuthError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
            _ => StatusCode::UNAUTHORIZED,
        };
        Self {
            status,
            code,
            message: err.to_string(),
            retryable,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let payload = RpcError {
            code: self.code,
            message: self.message,
            retryable: self.retryable,
            details: None,
        };
        let body = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
        (
            self.status,
            [(header::CONTENT_TYPE, "application/json")],
            body,
        )
            .into_response()
    }
}

type ApiResult<T> = Result<Json<T>, ApiError>;

fn authenticate_request(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthenticatedSession, ApiError> {
    let token = extract_bearer_token(headers)
        .ok_or_else(|| ApiError::from_auth(AuthError::InvalidToken))?;
    let db = state.db();
    authenticate_bearer(&db, &token).map_err(ApiError::from_auth)
}

fn authenticate_with_scope(
    state: &AppState,
    headers: &HeaderMap,
    scope: AuthScope,
) -> Result<AuthenticatedSession, ApiError> {
    let session = authenticate_request(state, headers)?;
    require_scope(&session, scope).map_err(ApiError::from_auth)?;
    Ok(session)
}

async fn environment_descriptor(state: &AppState) -> Result<EnvironmentDescriptor, ApiError> {
    let meta = state
        .orchestrator
        .get_or_init_environment_meta()
        .map_err(|e| ApiError::internal(e.to_string()))?;
    let providers = state.registry.list_descriptors().await;
    Ok(EnvironmentDescriptor {
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: state.version.clone(),
        protocol_version: 1,
        listen_addr: state.listen_addr.clone(),
        requires_pairing: true,
        providers,
    })
}

async fn get_environment(State(state): State<AppState>) -> ApiResult<EnvironmentDescriptor> {
    Ok(Json(environment_descriptor(&state).await?))
}

async fn post_pairing_exchange(
    State(state): State<AppState>,
    payload: Result<Json<PairingExchangeRequest>, JsonRejection>,
) -> ApiResult<PairingExchangeResponse> {
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let environment = environment_descriptor(&state).await?;
    let mut db = state.db();
    let response = exchange_invite(&mut db, &request, environment).map_err(ApiError::from_auth)?;
    Ok(Json(response))
}

async fn post_rpc_dispatch(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<OrchestrationCommand>, JsonRejection>,
) -> ApiResult<mmq_contracts::CommandReceipt> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(command) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let receipt = state
        .orchestrator
        .dispatch_with_ceiling(command, session.max_runtime_mode)
        .await
        .map_err(|err| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "dispatch_failed",
                err.to_string(),
                true,
            )
        })?;
    Ok(Json(receipt))
}

async fn get_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<mmq_contracts::ProviderInstanceDescriptor>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    Ok(Json(state.registry.list_descriptors().await))
}

async fn get_provider_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Vec<mmq_contracts::ProviderModelInfo>> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let instance_id = ProviderInstanceId::new(id.clone());
    let Some(registered) = state.registry.get(&instance_id) else {
        return Err(ApiError::not_found(format!(
            "Provider instance {id} not found."
        )));
    };
    let models = registered.adapter.list_models().await.map_err(|err| {
        ApiError::new(
            StatusCode::BAD_GATEWAY,
            "provider_error",
            err.to_string(),
            true,
        )
    })?;
    Ok(Json(models))
}

async fn post_ws_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<serde_json::Value> {
    let session = authenticate_request(&state, &headers)?;
    let (ticket, expires_at) = state.tickets.mint_ws_ticket(&session);
    Ok(Json(json!({ "ticket": ticket, "expiresAt": expires_at })))
}

#[derive(Debug, Deserialize)]
struct WsQuery {
    ticket: Option<String>,
}

fn resolve_ws_session(
    state: &AppState,
    headers: &HeaderMap,
    ticket: Option<&str>,
) -> Result<AuthenticatedSession, ApiError> {
    if let Some(token) = extract_bearer_token(headers) {
        let db = state.db();
        return authenticate_bearer(&db, &token).map_err(ApiError::from_auth);
    }
    if let Some(ticket) = ticket.filter(|value| !value.trim().is_empty()) {
        let session = state.tickets.consume_ws_ticket(ticket).ok_or_else(|| {
            ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_ticket",
                "WebSocket ticket is invalid or expired.",
                false,
            )
        })?;
        let db = state.db();
        if !is_session_active(&db, &session.session_id).map_err(ApiError::from_auth)? {
            return Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "session_revoked",
                "Session has been revoked or expired.",
                false,
            ));
        }
        return Ok(session);
    }
    Err(ApiError::unauthorized(
        "Missing bearer token or WebSocket ticket.",
    ))
}

async fn ws_upgrade(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let session = resolve_ws_session(&state, &headers, query.ticket.as_deref())?;
    Ok(ws
        .on_upgrade(move |socket| ws_loop(socket, state, session))
        .into_response())
}

fn session_is_active(state: &AppState, session_id: &SessionId) -> bool {
    let db = state.db();
    is_session_active(&db, session_id).unwrap_or(false)
}

fn encode_frame(frame: &WsServerFrame) -> Option<Message> {
    serde_json::to_string(frame)
        .ok()
        .map(|text| Message::Text(text.into()))
}

fn queue_frame(out_tx: &mpsc::UnboundedSender<Message>, frame: &WsServerFrame) -> bool {
    match encode_frame(frame) {
        Some(message) => out_tx.send(message).is_ok(),
        None => true,
    }
}

fn queue_error(
    out_tx: &mpsc::UnboundedSender<Message>,
    request_id: Option<String>,
    code: impl Into<String>,
    message: impl Into<String>,
    retryable: bool,
) {
    let _ = queue_frame(
        out_tx,
        &WsServerFrame::Error {
            request_id,
            error: RpcError {
                code: code.into(),
                message: message.into(),
                retryable,
                details: None,
            },
        },
    );
}

fn revocation_frame() -> WsServerFrame {
    WsServerFrame::Error {
        request_id: None,
        error: RpcError {
            code: "session_revoked".to_owned(),
            message: "Session has been revoked or expired.".to_owned(),
            retryable: false,
            details: None,
        },
    }
}

async fn close_revoked(socket: &mut WebSocket, frame: Option<&WsServerFrame>) {
    if let Some(frame) = frame
        && let Some(message) = encode_frame(frame)
    {
        let _ = socket.send(message).await;
    }
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: 4001,
            reason: "session_revoked".into(),
        })))
        .await;
}

async fn ws_loop(mut socket: WebSocket, state: AppState, session: AuthenticatedSession) {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
    let mut shell_task: Option<JoinHandle<()>> = None;
    let mut thread_tasks: HashMap<mmq_contracts::ThreadId, JoinHandle<()>> = HashMap::new();
    let mut revoke_check = tokio::time::interval(Duration::from_millis(500));
    revoke_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    'connection: loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    None => break 'connection,
                    Some(Err(_)) => break 'connection,
                    Some(Ok(Message::Close(_))) => break 'connection,
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = out_tx.send(Message::Pong(payload));
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Binary(_))) => {}
                    Some(Ok(Message::Text(text))) => {
                        let parsed: Result<WsClientFrame, _> = serde_json::from_str(text.as_str());
                        let frame = match parsed {
                            Ok(frame) => Some(frame),
                            Err(err) => {
                                queue_error(
                                    &out_tx,
                                    None,
                                    "invalid_frame",
                                    format!("Invalid client frame: {err}"),
                                    false,
                                );
                                None
                            }
                        };
                        if let Some(frame) = frame {
                            match frame {
                                WsClientFrame::Ping { ts } => {
                                    queue_frame(&out_tx, &WsServerFrame::Pong { ts });
                                }
                                WsClientFrame::SubscribeShell { after_seq } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        let after = after_seq.and_then(|v| i64::try_from(v).ok());
                                        match state.orchestrator.subscribe_shell(after) {
                                            Ok(mut sub) => {
                                                if let Some(handle) = shell_task.take() {
                                                    handle.abort();
                                                }
                                                let tx = out_tx.clone();
                                                shell_task = Some(tokio::spawn(async move {
                                                    while let Some(message) = sub.recv().await {
                                                        if !queue_frame(&tx, &WsServerFrame::ShellEvent { message }) {
                                                            break;
                                                        }
                                                    }
                                                }));
                                            }
                                            Err(err) => queue_error(&out_tx, None, "subscribe_failed", err.to_string(), true),
                                        }
                                    }
                                }
                                WsClientFrame::UnsubscribeShell => {
                                    if let Some(handle) = shell_task.take() {
                                        handle.abort();
                                    }
                                }
                                WsClientFrame::SubscribeThread { thread_id, after_seq } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        let after = after_seq.and_then(|v| i64::try_from(v).ok());
                                        match state.orchestrator.subscribe_thread(&thread_id, after) {
                                            Ok(Some(mut sub)) => {
                                                if let Some(handle) = thread_tasks.remove(&thread_id) {
                                                    handle.abort();
                                                }
                                                let tx = out_tx.clone();
                                                let tid = thread_id.clone();
                                                let handle = tokio::spawn(async move {
                                                    while let Some(message) = sub.recv().await {
                                                        if !queue_frame(&tx, &WsServerFrame::ThreadEvent { thread_id: tid.clone(), message }) {
                                                            break;
                                                        }
                                                    }
                                                });
                                                thread_tasks.insert(thread_id, handle);
                                            }
                                            Ok(None) => queue_error(
                                                &out_tx,
                                                None,
                                                "thread_not_found",
                                                format!("Thread {thread_id} not found."),
                                                false,
                                            ),
                                            Err(err) => queue_error(&out_tx, None, "subscribe_failed", err.to_string(), true),
                                        }
                                    }
                                }
                                WsClientFrame::UnsubscribeThread { thread_id } => {
                                    if let Some(handle) = thread_tasks.remove(&thread_id) {
                                        handle.abort();
                                    }
                                }
                                WsClientFrame::DispatchCommand { request_id, command } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationOperate) {
                                        queue_error(&out_tx, Some(request_id), err.code(), err.to_string(), false);
                                    } else if !session_is_active(&state, &session.session_id) {
                                        let frame = WsServerFrame::Error {
                                            request_id: Some(request_id),
                                            error: RpcError {
                                                code: "session_revoked".to_owned(),
                                                message: "Session has been revoked or expired.".to_owned(),
                                                retryable: false,
                                                details: None,
                                            },
                                        };
                                        close_revoked(&mut socket, Some(&frame)).await;
                                        break 'connection;
                                    } else {
                                        match state
                                            .orchestrator
                                            .dispatch_with_ceiling(command, session.max_runtime_mode)
                                            .await
                                        {
                                            Ok(receipt) => {
                                                queue_frame(&out_tx, &WsServerFrame::CommandResult { request_id, receipt });
                                            }
                                            Err(err) => queue_error(&out_tx, Some(request_id), "dispatch_failed", err.to_string(), true),
                                        }
                                    }
                                }
                                WsClientFrame::TerminalAttach { thread_id, terminal_id } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationOperate) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        queue_error(
                                            &out_tx,
                                            None,
                                            "not_implemented",
                                            format!("Terminal attach for thread {thread_id} terminal {terminal_id} is not available yet."),
                                            false,
                                        );
                                    }
                                }
                                WsClientFrame::TerminalInput { terminal_id, data } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationOperate) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        queue_error(
                                            &out_tx,
                                            None,
                                            "not_implemented",
                                            format!("Terminal input for {terminal_id} ({} bytes) is not available yet.", data.len()),
                                            false,
                                        );
                                    }
                                }
                                WsClientFrame::TerminalResize { terminal_id, cols, rows } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationOperate) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        queue_error(
                                            &out_tx,
                                            None,
                                            "not_implemented",
                                            format!("Terminal resize for {terminal_id} to {cols}x{rows} is not available yet."),
                                            false,
                                        );
                                    }
                                }
                                WsClientFrame::TerminalDetach { terminal_id } => {
                                    let _ = terminal_id;
                                }
                                WsClientFrame::SubscribePeerThread { link_id, remote_thread_id, after_seq } => {
                                    if let Err(err) = require_scope(&session, AuthScope::OrchestrationRead) {
                                        queue_error(&out_tx, None, err.code(), err.to_string(), false);
                                    } else {
                                        let _ = after_seq;
                                        queue_error(
                                            &out_tx,
                                            None,
                                            "not_implemented",
                                            format!("Peer thread subscription for link {link_id} thread {remote_thread_id} is not available yet."),
                                            false,
                                        );
                                    }
                                }
                                WsClientFrame::UnsubscribePeerThread { link_id, remote_thread_id } => {
                                    let _ = (link_id, remote_thread_id);
                                }
                            }
                        }
                    }
                }
            }
            maybe_out = out_rx.recv() => {
                match maybe_out {
                    Some(message) => {
                        if socket.send(message).await.is_err() {
                            break 'connection;
                        }
                    }
                    None => break 'connection,
                }
            }
            _ = revoke_check.tick() => {
                if !session_is_active(&state, &session.session_id) {
                    let frame = revocation_frame();
                    close_revoked(&mut socket, Some(&frame)).await;
                    break 'connection;
                }
            }
        }
    }

    if let Some(handle) = shell_task.take() {
        handle.abort();
    }
    for (_, handle) in thread_tasks.drain() {
        handle.abort();
    }
}

async fn post_mcp(State(state): State<AppState>, headers: HeaderMap, body: String) -> Response {
    mcp::handle_mcp(&state, &headers, &body).await
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/environment", get(get_environment))
        .route("/api/pairing/exchange", post(post_pairing_exchange))
        .route("/api/rpc/dispatch", post(post_rpc_dispatch))
        .route("/api/providers", get(get_providers))
        .route("/api/providers/{id}/models", get(get_provider_models))
        .route("/api/ws-ticket", post(post_ws_ticket))
        .route("/ws", get(ws_upgrade))
        .route("/api/ws", get(ws_upgrade))
        .route("/mcp", post(post_mcp))
        .with_state(state)
}
