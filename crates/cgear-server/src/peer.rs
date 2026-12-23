//! Cross-machine peer links, outbound peer HTTP client helpers, and WebSocket thread relay.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use futures_util::{SinkExt, StreamExt};
use cgear_contracts::{
    AuthScope, CommandReceipt, IsoDateTime, OrchestrationCommand, PairingExchangeRequest,
    PairingExchangeResponse, PeerLinkId, PeerLinkRecord, ProjectShell, RpcError, RuntimeMode,
    ThreadDetail, ThreadId, WsClientFrame, WsServerFrame, narrow_runtime_mode,
};
use cgear_core::{Database, PeerStore};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as TungsteniteMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::auth::runtime_mode_to_str;
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};
use crate::peer_http::PeerHttpClient;

pub const HEADER_MODE_LIMIT: &str = "x-cgear-mode-limit";
pub const HEADER_SOURCE_ENV: &str = "x-cgear-source-env";
pub const HEADER_PEER_LINK_ID: &str = "x-cgear-peer-link-id";

const DEFAULT_PEER_HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const HANDOFF_HTTP_TIMEOUT: Duration = Duration::from_secs(120);

/// Builds a shared `PeerHttpClient` for server-to-server peer HTTP calls.
pub fn build_http_client() -> PeerHttpClient {
    PeerHttpClient::new(DEFAULT_PEER_HTTP_TIMEOUT)
}

/// Headers attached to forwarded RPC dispatches so the target peer enforces
/// mode narrowing and fenced `LinkOrigin` attribution.
#[derive(Debug, Clone)]
pub struct PeerForwardHeaders {
    pub mode_limit: RuntimeMode,
    pub source_env: String,
    pub peer_link_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairPeerLinkRequest {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub use_tls: bool,
    pub code: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub max_runtime_mode: Option<RuntimeMode>,
}

pub fn format_host_for_url(host: &str) -> String {
    let trimmed = host.trim();
    if trimmed.starts_with('[') || !trimmed.contains(':') {
        trimmed.to_owned()
    } else {
        format!("[{trimmed}]")
    }
}

pub fn build_base_url(host: &str, port: u16, use_tls: bool) -> String {
    let scheme = if use_tls { "https" } else { "http" };
    format!("{scheme}://{}:{port}", format_host_for_url(host))
}

pub fn peer_ws_url(base_url: &str) -> Result<String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        Ok(format!("wss://{rest}/api/ws"))
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        Ok(format!("ws://{rest}/api/ws"))
    } else {
        bail!("invalid peer base URL (expected http:// or https://): {base_url}")
    }
}

fn token_hint(token: &str) -> String {
    let len = token.len();
    if len <= 4 {
        "***".to_owned()
    } else {
        let suffix: String = token.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
        format!("...{suffix}")
    }
}

fn extract_error_body(status: u16, text: &str) -> String {
    if let Ok(rpc) = serde_json::from_str::<RpcError>(text) {
        return rpc.message;
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        format!("HTTP {status}")
    } else if trimmed.len() <= 500 {
        trimmed.to_owned()
    } else {
        format!("{}...", &trimmed[..500])
    }
}

/// Looks up an active (non-revoked) peer link and its bearer token by `PeerLinkId`.
pub(crate) fn get_active_peer_link_with_token(
    db: &Database,
    link_id: &PeerLinkId,
) -> Result<(PeerLinkRecord, String), ApiError> {
    let Some((record, token)) = PeerStore::get_peer_link_with_token(db.connection(), link_id)
        .map_err(|err| ApiError::internal(err.to_string()))?
    else {
        return Err(ApiError::not_found(format!("Peer link {link_id} not found.")));
    };
    if record.revoked_at.is_some() {
        return Err(ApiError::new(
            StatusCode::GONE,
            "peer_link_revoked",
            format!("Peer link {link_id} has been revoked."),
            false,
        ));
    }
    Ok((record, token))
}

/// Finds an active peer link matching either a `PeerLinkId` or a remote `EnvironmentId`.
pub fn find_active_peer_by_id_or_env(
    db: &Database,
    target: &str,
) -> Result<(PeerLinkRecord, String)> {
    let conn = db.connection();
    let link_id = PeerLinkId::new(target);
    if let Some((record, token)) = PeerStore::get_peer_link_with_token(conn, &link_id)? {
        if record.revoked_at.is_none() {
            return Ok((record, token));
        }
        bail!("peer link {target} has been revoked");
    }

    let active_links = PeerStore::list_peer_links(conn, false)?;
    for link in active_links {
        if link.peer_environment_id.as_str() == target
            && let Some((record, token)) = PeerStore::get_peer_link_with_token(conn, &link.id)?
            && record.revoked_at.is_none()
        {
            return Ok((record, token));
        }
    }
    bail!("no active peer link found for environment or link `{target}`")
}

/// Exchanges a single-use pairing code with a remote `cgear-server` and stores the resulting
/// `PeerLinkRecord` + raw token in `peer_links`.
pub async fn pair_with_remote(
    client: &PeerHttpClient,
    db: &std::sync::Mutex<Database>,
    host: &str,
    port: u16,
    use_tls: bool,
    code: &str,
    label: Option<String>,
    max_runtime_mode: Option<RuntimeMode>,
    local_device_label: String,
) -> Result<PeerLinkRecord> {
    let host = host.trim();
    if host.is_empty() {
        bail!("peer host must not be empty");
    }
    let code = code.trim();
    if code.is_empty() {
        bail!("pairing invite code must not be empty");
    }
    let base_url = build_base_url(host, port, use_tls);
    let url = format!("{base_url}/api/pairing/exchange");
    let req_body = PairingExchangeRequest {
        code: code.to_owned(),
        device_label: local_device_label,
        device_os: Some(std::env::consts::OS.to_owned()),
        device_type: Some("peer-server".to_owned()),
    };

    let response = client
        .post(&url)
        .json(&req_body)
        .send()
        .await
        .with_context(|| format!("failed to reach peer at {base_url}"))?;
    let status = response.status();
    let text = response.text();
    if !response.is_success() {
        let message = extract_error_body(status, &text);
        bail!("peer pairing failed at {base_url}: {message}");
    }
    let exchange: PairingExchangeResponse = serde_json::from_str(&text)
        .with_context(|| format!("invalid pairing exchange response from {base_url}"))?;

    let effective_mode = match max_runtime_mode {
        Some(requested) => narrow_runtime_mode(exchange.max_runtime_mode, requested),
        None => exchange.max_runtime_mode,
    };
    let peer_name = label
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| exchange.environment.name.clone());

    let record = PeerLinkRecord {
        id: PeerLinkId::generate(),
        peer_environment_id: exchange.environment.environment_id,
        peer_name,
        peer_base_url: base_url,
        max_runtime_mode: effective_mode,
        access_token_hint: token_hint(&exchange.access_token),
        created_at: IsoDateTime::now(),
        revoked_at: None,
    };

    let guard = db.lock().expect("database mutex poisoned");
    PeerStore::insert_peer_link(guard.connection(), &record, &exchange.access_token)?;
    Ok(record)
}

pub async fn peer_get_projects(
    client: &PeerHttpClient,
    base_url: &str,
    token: &str,
) -> Result<Vec<ProjectShell>> {
    let url = format!("{}/api/projects", base_url.trim_end_matches('/'));
    let response = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .with_context(|| format!("failed to reach peer {base_url} for projects"))?;
    let status = response.status();
    let text = response.text();
    if !response.is_success() {
        bail!(
            "peer {base_url} rejected GET /api/projects: {}",
            extract_error_body(status, &text)
        );
    }
    serde_json::from_str(&text).with_context(|| format!("invalid projects JSON from {base_url}"))
}

pub async fn peer_get_thread_detail(
    client: &PeerHttpClient,
    base_url: &str,
    token: &str,
    thread_id: &ThreadId,
) -> Result<ThreadDetail> {
    let url = format!(
        "{}/api/threads/{}",
        base_url.trim_end_matches('/'),
        thread_id.as_str()
    );
    let response = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .with_context(|| format!("failed to reach peer {base_url} for thread {thread_id}"))?;
    let status = response.status();
    let text = response.text();
    if !response.is_success() {
        bail!(
            "peer {base_url} rejected GET /api/threads/{thread_id}: {}",
            extract_error_body(status, &text)
        );
    }
    serde_json::from_str(&text)
        .with_context(|| format!("invalid thread detail JSON from {base_url}"))
}

pub async fn peer_dispatch_command(
    client: &PeerHttpClient,
    base_url: &str,
    token: &str,
    command: &OrchestrationCommand,
    forward_headers: Option<&PeerForwardHeaders>,
) -> Result<CommandReceipt> {
    let url = format!("{}/api/rpc/dispatch", base_url.trim_end_matches('/'));
    let mut request = client.post(&url).bearer_auth(token).json(command);
    if let Some(headers) = forward_headers {
        request = request
            .header(HEADER_MODE_LIMIT, runtime_mode_to_str(headers.mode_limit))
            .header(HEADER_SOURCE_ENV, &headers.source_env)
            .header(HEADER_PEER_LINK_ID, &headers.peer_link_id);
    }
    let response = request
        .send()
        .await
        .with_context(|| format!("failed to reach peer {base_url} for dispatch"))?;
    let status = response.status();
    let text = response.text();
    if !response.is_success() {
        bail!(
            "peer {base_url} rejected POST /api/rpc/dispatch: {}",
            extract_error_body(status, &text)
        );
    }
    serde_json::from_str(&text)
        .with_context(|| format!("invalid command receipt JSON from {base_url}"))
}

pub async fn peer_post_handoff_receive(
    client: &PeerHttpClient,
    base_url: &str,
    token: &str,
    payload: &cgear_contracts::HandoffTransferPayload,
    mode_limit: RuntimeMode,
) -> Result<cgear_contracts::ThreadHandoffRecord> {
    let url = format!(
        "{}/api/peer/handoff/receive",
        base_url.trim_end_matches('/')
    );
    let response = client
        .post(&url)
        .timeout(HANDOFF_HTTP_TIMEOUT)
        .bearer_auth(token)
        .header(HEADER_MODE_LIMIT, runtime_mode_to_str(mode_limit))
        .json(payload)
        .send()
        .await
        .with_context(|| format!("failed to reach peer {base_url} for handoff receive"))?;
    let status = response.status();
    let text = response.text();
    if !response.is_success() {
        let status_code = StatusCode::from_u16(status)?;
        return Err(anyhow::anyhow!(
            "peer {base_url} rejected handoff receive (HTTP {status}): {}",
            extract_error_body(status, &text)
        ).context(status_code));
    }
    serde_json::from_str(&text)
        .with_context(|| format!("invalid handoff record JSON from {base_url}"))
}

// --- HTTP Handlers ---

pub(crate) async fn get_peer_links(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<PeerLinkRecord>> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let db = state
        .orchestrator
        .db()
        .lock()
        .expect("database mutex poisoned");
    let links = PeerStore::list_peer_links(db.connection(), false)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(links))
}

pub(crate) async fn post_peer_link_pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<PairPeerLinkRequest>, JsonRejection>,
) -> ApiResult<PeerLinkRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let local_label = state
        .orchestrator
        .get_or_init_environment_meta()
        .map(|meta| meta.display_name)
        .unwrap_or_else(|_| "cgear-server".to_owned());

    let record = pair_with_remote(
        &state.http_client,
        state.orchestrator.db(),
        &req.host,
        req.port,
        req.use_tls,
        &req.code,
        req.label,
        req.max_runtime_mode,
        local_label,
    )
    .await
    .map_err(|err| {
        ApiError::new(
            StatusCode::BAD_GATEWAY,
            "peer_pair_failed",
            err.to_string(),
            false,
        )
    })?;
    Ok(Json(record))
}

pub(crate) async fn delete_peer_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(link_id): Path<String>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let id = PeerLinkId::new(link_id);
    let db = state
        .orchestrator
        .db()
        .lock()
        .expect("database mutex poisoned");
    let exists = PeerStore::get_peer_link(db.connection(), &id)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .is_some();
    if !exists {
        return Err(ApiError::not_found(format!("Peer link {id} not found.")));
    }
    PeerStore::revoke_peer_link(db.connection(), &id, &IsoDateTime::now())
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(Json(json!({ "ok": true })))
}

// --- WebSocket PeerThreadRelay ---

fn send_ws_frame(out_tx: &mpsc::UnboundedSender<axum::extract::ws::Message>, frame: &WsServerFrame) -> bool {
    match serde_json::to_string(frame) {
        Ok(text) => out_tx.send(axum::extract::ws::Message::Text(text.into())).is_ok(),
        Err(_) => true,
    }
}

fn send_relay_error(
    out_tx: &mpsc::UnboundedSender<axum::extract::ws::Message>,
    code: &str,
    message: String,
    retryable: bool,
) {
    let _ = send_ws_frame(
        out_tx,
        &WsServerFrame::Error {
            request_id: None,
            error: RpcError {
                code: code.to_owned(),
                message,
                retryable,
                details: None,
            },
        },
    );
}

/// Spawns an outbound WebSocket relay subscribing to `remote_thread_id` on a linked peer
/// and forwarding every `ThreadEvent` back to the client as `PeerThreadEvent`.
pub fn spawn_peer_thread_relay(
    peer_base_url: String,
    peer_access_token: String,
    link_id: PeerLinkId,
    remote_thread_id: ThreadId,
    after_seq: Option<u64>,
    out_tx: mpsc::UnboundedSender<axum::extract::ws::Message>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let ws_url = match peer_ws_url(&peer_base_url) {
            Ok(url) => url,
            Err(err) => {
                send_relay_error(&out_tx, "peer_relay_error", err.to_string(), false);
                return;
            }
        };
        let mut request = match ws_url.into_client_request() {
            Ok(req) => req,
            Err(err) => {
                send_relay_error(
                    &out_tx,
                    "peer_relay_error",
                    format!("invalid peer WebSocket URL: {err}"),
                    false,
                );
                return;
            }
        };
        let auth_value = match format!("Bearer {peer_access_token}").parse() {
            Ok(val) => val,
            Err(err) => {
                send_relay_error(
                    &out_tx,
                    "peer_relay_error",
                    format!("invalid peer authorization header: {err}"),
                    false,
                );
                return;
            }
        };
        request.headers_mut().insert("Authorization", auth_value);

        let (ws_stream, _) = match connect_async(request).await {
            Ok(pair) => pair,
            Err(err) => {
                send_relay_error(
                    &out_tx,
                    "peer_unreachable",
                    format!("failed to connect to peer WebSocket {peer_base_url}: {err}"),
                    true,
                );
                return;
            }
        };

        let (mut write, mut read) = ws_stream.split();
        let subscribe = WsClientFrame::SubscribeThread {
            thread_id: remote_thread_id.clone(),
            after_seq,
        };
        let subscribe_text = match serde_json::to_string(&subscribe) {
            Ok(text) => text,
            Err(err) => {
                send_relay_error(&out_tx, "peer_relay_error", err.to_string(), false);
                return;
            }
        };
        if let Err(err) = write.send(TungsteniteMessage::Text(subscribe_text.into())).await {
            send_relay_error(
                &out_tx,
                "peer_unreachable",
                format!("failed to subscribe to peer thread {remote_thread_id}: {err}"),
                true,
            );
            return;
        }

        while let Some(incoming) = read.next().await {
            match incoming {
                Ok(TungsteniteMessage::Text(text)) => {
                    let parsed: Result<WsServerFrame, _> = serde_json::from_str(text.as_str());
                    match parsed {
                        Ok(WsServerFrame::ThreadEvent { message, .. }) => {
                            let frame = WsServerFrame::PeerThreadEvent {
                                link_id: link_id.clone(),
                                remote_thread_id: remote_thread_id.clone(),
                                message,
                            };
                            if !send_ws_frame(&out_tx, &frame) {
                                break;
                            }
                        }
                        Ok(WsServerFrame::Error { error, .. }) => {
                            let frame = WsServerFrame::Error {
                                request_id: None,
                                error,
                            };
                            if !send_ws_frame(&out_tx, &frame) {
                                break;
                            }
                        }
                        Ok(WsServerFrame::Pong { .. }) | Ok(_) => {}
                        Err(err) => {
                            tracing::debug!(?err, "ignoring unrecognized frame from peer relay");
                        }
                    }
                }
                Ok(TungsteniteMessage::Ping(payload)) => {
                    let _ = write.send(TungsteniteMessage::Pong(payload)).await;
                }
                Ok(TungsteniteMessage::Close(_)) => break,
                Ok(_) => {}
                Err(err) => {
                    send_relay_error(
                        &out_tx,
                        "peer_disconnected",
                        format!("peer thread relay disconnected: {err}"),
                        true,
                    );
                    break;
                }
            }
        }
        let _ = write.close().await;
    })
}
