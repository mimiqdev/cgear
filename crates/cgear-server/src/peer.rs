//! Cross-machine peer links, outbound peer HTTP client helpers, and WebSocket thread relay.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use futures_util::{SinkExt, StreamExt};
use cgear_contracts::{
    AuthScope, CommandReceipt, EnvironmentDescriptor, EnvironmentId, IsoDateTime,
    OrchestrationCommand, PROTOCOL_VERSION, PairingExchangeRequest,
    PairingExchangeResponse, PeerClientPairingGrant, PeerClientPairingRequest, PeerLinkId,
    PeerLinkRecord, PeerLinkRemoveResult, ProjectShell,
    RpcError, RuntimeMode, ThreadDetail, ThreadId, WsClientFrame, WsServerFrame,
    narrow_runtime_mode,
};
use cgear_core::{Database, PeerStore, SettingsStore};
use rusqlite::OptionalExtension;
use serde_json::Value;
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as TungsteniteMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::auth::{create_invite, default_scopes, runtime_mode_to_str};
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_request, authenticate_with_scope};
use crate::peer_http::PeerHttpClient;

pub const HEADER_MODE_LIMIT: &str = "x-cgear-mode-limit";
pub const HEADER_SOURCE_ENV: &str = "x-cgear-source-env";
pub const HEADER_PEER_LINK_ID: &str = "x-cgear-peer-link-id";

const DEFAULT_PEER_HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const HANDOFF_HTTP_TIMEOUT: Duration = Duration::from_secs(120);
const PEER_PROBE_TIMEOUT_LOOPBACK: Duration = Duration::from_secs(3);
const PEER_PROBE_TIMEOUT_REMOTE: Duration = Duration::from_secs(10);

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

pub use cgear_contracts::PairPeerLinkRequest;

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

fn is_loopback_base_url(base_url: &str) -> bool {
    let trimmed = base_url.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or("");
    let authority = rest.split('/').next().unwrap_or("");
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.rsplit_once(':').map_or(authority, |(h, _)| h)
    };
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn peer_probe_timeout(base_url: &str) -> Duration {
    if is_loopback_base_url(base_url) {
        PEER_PROBE_TIMEOUT_LOOPBACK
    } else {
        PEER_PROBE_TIMEOUT_REMOTE
    }
}

fn is_valid_peer_host(host: &str) -> bool {
    !host.is_empty()
        && !host.chars().any(char::is_whitespace)
        && !host.contains(['/', '?', '#', '@'])
}

fn normalize_candidate_base_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return None;
    };
    if rest.is_empty()
        || rest.chars().any(char::is_whitespace)
        || rest.contains(['/', '?', '#', '@'])
    {
        return None;
    }
    Some(format!("{scheme}://{rest}"))
}

/// Builds a deduplicated candidate base URL list starting with `primary`,
/// followed by any valid `http://` or `https://` origin entries from `alternate_urls`.
pub fn build_candidate_base_urls(primary: &str, alternate_urls: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(1 + alternate_urls.len());
    let mut seen = std::collections::HashSet::new();
    let push_unique = |raw: &str, out: &mut Vec<String>, seen: &mut std::collections::HashSet<String>| {
        if let Some(normalized) = normalize_candidate_base_url(raw)
            && seen.insert(normalized.to_ascii_lowercase())
        {
            out.push(normalized);
        }
    };
    push_unique(primary, &mut out, &mut seen);
    for alt in alternate_urls {
        push_unique(alt, &mut out, &mut seen);
    }
    out
}

/// Persists reachability health for an active peer link without failing the caller.
pub fn record_peer_health(
    db: &std::sync::Mutex<Database>,
    link_id: &PeerLinkId,
    reachable: bool,
    error: Option<&str>,
) -> Option<PeerLinkRecord> {
    let now = IsoDateTime::now();
    let guard = db.lock().ok()?;
    match PeerStore::record_peer_link_health(guard.connection(), link_id, &now, reachable, error) {
        Ok(record) => record,
        Err(err) => {
            tracing::warn!(link_id = %link_id, ?err, "failed to persist peer link health");
            None
        }
    }
}

/// Records the outcome of an outbound peer HTTP call on `link_id`.
///
/// Transport failures leave `last_reachable_at` unchanged (`reachable = false`),
/// whereas HTTP rejections prove the peer answered (`reachable = true`) while still
/// recording `last_error` so the UI surfaces the failure reason.
pub fn record_peer_call_error(
    db: &std::sync::Mutex<Database>,
    link_id: &PeerLinkId,
    err: &anyhow::Error,
) {
    let msg = format!("{err:#}");
    let peer_answered = msg.contains(" rejected GET /")
        || msg.contains(" rejected POST /")
        || msg.contains(" rejected handoff receive");
    let _ = record_peer_health(db, link_id, peer_answered, Some(&msg));
}

async fn probe_candidate_environment(
    client: &PeerHttpClient,
    candidates: &[String],
) -> Result<(String, EnvironmentDescriptor)> {
    let mut errors = Vec::new();
    for candidate in candidates {
        match peer_get_environment(client, candidate).await {
            Ok(descriptor) => return Ok((candidate.clone(), descriptor)),
            Err(err) => errors.push(format!("{candidate}: {err}")),
        }
    }
    if errors.is_empty() {
        bail!("no valid peer candidate URLs provided");
    }
    bail!("could not reach peer at any candidate URL ({})", errors.join("; "))
}

fn is_safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id != "."
        && session_id != ".."
        && !session_id.contains("..")
        && session_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

fn extract_error_body(status: u16, text: &str) -> String {
    if let Ok(rpc) = serde_json::from_str::<RpcError>(text) {
        return rpc.message;
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        format!("HTTP {status}")
    } else if trimmed.chars().count() <= 500 {
        trimmed.to_owned()
    } else {
        let prefix: String = trimmed.chars().take(500).collect();
        format!("{prefix}...")
    }
}

fn read_local_environment_id(db: &Database) -> Result<Option<EnvironmentId>> {
    let raw: Option<String> = db
        .connection()
        .query_row(
            "SELECT value FROM environment_meta WHERE key = 'environment_id'",
            [],
            |row| row.get(0),
        )
        .optional()
        .context("failed to read local environment_id")?;
    Ok(raw
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(EnvironmentId::new))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RemoteRevocationOutcome {
    ended_there: bool,
    status: &'static str,
    error: Option<String>,
}

impl RemoteRevocationOutcome {
    fn revoked() -> Self {
        Self {
            ended_there: true,
            status: "revoked",
            error: None,
        }
    }

    fn unconfirmed(status: &'static str, error: impl Into<String>) -> Self {
        Self {
            ended_there: false,
            status,
            error: Some(error.into()),
        }
    }
}

/// Fetches the remote peer's unauthenticated `EnvironmentDescriptor`.
/// Never sends bearer tokens or pairing codes.
pub async fn peer_get_environment(
    client: &PeerHttpClient,
    base_url: &str,
) -> Result<EnvironmentDescriptor> {
    let base = base_url.trim().trim_end_matches('/');
    let url = format!("{base}/api/environment");
    let response = client
        .get(&url)
        .timeout(peer_probe_timeout(base))
        .send()
        .await
        .with_context(|| format!("failed to reach peer at {base}"))?;
    let status = response.status();
    let text = response.text();
    if !response.is_success() {
        bail!(
            "peer {base} rejected GET /api/environment: {}",
            extract_error_body(status, &text)
        );
    }
    let descriptor: EnvironmentDescriptor = serde_json::from_str(&text)
        .with_context(|| format!("invalid environment descriptor JSON from {base}"))?;
    if descriptor.environment_id.as_str().trim().is_empty() {
        bail!("peer {base} returned an empty environmentId");
    }
    Ok(descriptor)
}

/// Best-effort revocation of the exact session created for a peer link.
///
/// Always verifies the target address still answers as `expected_environment_id`
/// via unauthenticated `GET /api/environment` before sending the bearer token.
/// Never guesses a session ID from `GET /api/sessions`.
async fn revoke_remote_session(
    client: &PeerHttpClient,
    base_url: &str,
    expected_environment_id: &EnvironmentId,
    token: &str,
    remote_session_id: Option<&str>,
) -> RemoteRevocationOutcome {
    let Some(session_id) = remote_session_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return RemoteRevocationOutcome::unconfirmed(
            "no_remote_session_id",
            "No remote session ID was recorded for this link; remote revocation is unconfirmed.",
        );
    };
    if !is_safe_session_id(session_id) {
        return RemoteRevocationOutcome::unconfirmed(
            "invalid_remote_session_id",
            "Recorded remote session ID is invalid; refusing to call remote delete endpoint.",
        );
    }
    if token.trim().is_empty() {
        return RemoteRevocationOutcome::unconfirmed(
            "missing_token",
            "No bearer token was available for this link; remote revocation is unconfirmed.",
        );
    }

    let probed = match peer_get_environment(client, base_url).await {
        Ok(descriptor) => descriptor,
        Err(err) => {
            return RemoteRevocationOutcome::unconfirmed("unreachable", err.to_string());
        }
    };
    if probed.environment_id != *expected_environment_id {
        return RemoteRevocationOutcome::unconfirmed(
            "identity_mismatch",
            format!(
                "Peer address {base_url} answered as environment `{}` instead of expected `{expected_environment_id}`; bearer token was not sent and remote revocation is unconfirmed.",
                probed.environment_id
            ),
        );
    }

    let base = base_url.trim().trim_end_matches('/');
    let url = format!("{base}/api/sessions/{session_id}");
    let response = match client
        .delete(&url)
        .timeout(peer_probe_timeout(base))
        .bearer_auth(token)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return RemoteRevocationOutcome::unconfirmed(
                "unreachable",
                format!("Failed to reach peer {base} to revoke session {session_id}: {err}"),
            );
        }
    };
    let status = response.status();
    let text = response.text();
    if response.is_success() {
        let confirmed = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("ok").and_then(Value::as_bool))
            == Some(true);
        if confirmed {
            return RemoteRevocationOutcome::revoked();
        }
        return RemoteRevocationOutcome::unconfirmed(
            "remote_error",
            format!(
                "Peer {base} returned HTTP {status} without `{{\"ok\":true}}` when revoking session {session_id}."
            ),
        );
    }
    let detail = extract_error_body(status, &text);
    let kind = match status {
        401 => "unauthorized",
        403 => "forbidden",
        404 => "not_found",
        _ => "remote_error",
    };
    RemoteRevocationOutcome::unconfirmed(
        kind,
        format!("Peer {base} did not confirm revoking session {session_id} (HTTP {status}): {detail}"),
    )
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

/// Probes the remote peer's identity across `host:port` and any valid `alternate_urls`,
/// validates `expected_environment_id` before consuming the single-use pairing code,
/// exchanges the code against the winning URL, and atomically stores the resulting
/// `PeerLinkRecord`, raw token, remote session ID, and initial reachability health.
#[allow(clippy::too_many_arguments)]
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
    alternate_urls: &[String],
    expected_environment_id: Option<&EnvironmentId>,
) -> Result<PeerLinkRecord> {
    let host = host.trim();
    if !is_valid_peer_host(host) {
        bail!("peer host must be a non-empty hostname or IP address without path or query characters");
    }
    let code = code.trim();
    if code.is_empty() {
        bail!("pairing invite code must not be empty");
    }
    let primary_base_url = build_base_url(host, port, use_tls);
    let candidates = build_candidate_base_urls(&primary_base_url, alternate_urls);

    // Probe peer identity without sending any credentials or consuming the single-use invite code.
    let (base_url, probed) = probe_candidate_environment(client, &candidates).await?;
    if let Some(expected_id) = expected_environment_id.filter(|id| !id.as_str().trim().is_empty())
        && probed.environment_id != *expected_id
    {
        bail!(
            "peer {base_url} answered as environment `{}` instead of expected `{expected_id}`; pairing code was not exchanged",
            probed.environment_id
        );
    }
    if probed.protocol_version != PROTOCOL_VERSION {
        bail!(
            "peer {base_url} uses protocol version {}, expected {PROTOCOL_VERSION}",
            probed.protocol_version
        );
    }

    let local_env_id = {
        let guard = db.lock().expect("database mutex poisoned");
        let local_env_id = read_local_environment_id(&guard)?;
        if local_env_id.as_ref() == Some(&probed.environment_id) {
            bail!(
                "cannot pair this environment with itself ({})",
                probed.environment_id
            );
        }
        if let Some(existing) =
            PeerStore::get_active_peer_link_by_environment(guard.connection(), &probed.environment_id)?
        {
            if existing.peer_base_url == base_url {
                bail!(
                    "peer environment `{}` is already linked (link `{}`); unlink it first to re-pair",
                    probed.environment_id,
                    existing.id
                );
            }
            bail!(
                "peer environment `{}` is already linked at `{}` (link `{}`); unlink it first before pairing at `{base_url}`",
                probed.environment_id,
                existing.peer_base_url,
                existing.id
            );
        }
        local_env_id
    };

    let url = format!("{base_url}/api/pairing/exchange");
    let req_body = PairingExchangeRequest {
        code: code.to_owned(),
        device_label: local_device_label,
        device_os: Some(std::env::consts::OS.to_owned()),
        device_type: Some(crate::auth::PEER_SERVER_DEVICE_TYPE.to_owned()),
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

    if exchange.session_id.as_str().trim().is_empty()
        || !is_safe_session_id(exchange.session_id.as_str().trim())
    {
        bail!("peer {base_url} returned an invalid sessionId during pairing exchange");
    }
    if exchange.access_token.trim().is_empty() {
        bail!("peer {base_url} returned an empty accessToken during pairing exchange");
    }
    if exchange.environment.environment_id.as_str().trim().is_empty() {
        bail!("peer {base_url} returned an empty environmentId during pairing exchange");
    }
    if exchange.environment.protocol_version != PROTOCOL_VERSION {
        bail!(
            "peer {base_url} returned incompatible protocol version {} during pairing exchange (expected {PROTOCOL_VERSION})",
            exchange.environment.protocol_version
        );
    }
    if exchange.environment.environment_id != probed.environment_id {
        bail!(
            "peer {base_url} changed identity during pairing (probed `{}`, exchange returned `{}`); link was not saved and the issued remote session could not be confirmed revoked",
            probed.environment_id,
            exchange.environment.environment_id
        );
    }
    if local_env_id.as_ref() == Some(&exchange.environment.environment_id) {
        bail!(
            "cannot pair this environment with itself ({}); link was not saved and the issued remote session could not be confirmed revoked",
            exchange.environment.environment_id
        );
    }

    let effective_mode = match max_runtime_mode {
        Some(requested) => narrow_runtime_mode(exchange.max_runtime_mode, requested),
        None => exchange.max_runtime_mode,
    };
    let peer_name = label
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| exchange.environment.name.clone());

    let now = IsoDateTime::now();
    let record = PeerLinkRecord {
        id: PeerLinkId::generate(),
        peer_environment_id: exchange.environment.environment_id,
        peer_name,
        peer_base_url: base_url.clone(),
        max_runtime_mode: effective_mode,
        access_token_hint: token_hint(&exchange.access_token),
        created_at: now.clone(),
        revoked_at: None,
        last_checked_at: Some(now.clone()),
        last_reachable_at: Some(now),
        last_error: None,
    };

    let insert_result = {
        let mut guard = db.lock().expect("database mutex poisoned");
        guard.transaction(|tx| -> Result<()> {
            PeerStore::insert_peer_link_with_remote_session(
                tx,
                &record,
                &exchange.access_token,
                exchange.session_id.as_str().trim(),
            )
        })
    };
    if let Err(err) = insert_result {
        // Only clean up the session minted by this failed attempt; never touch any existing link.
        let cleanup = revoke_remote_session(
            client,
            &base_url,
            &probed.environment_id,
            &exchange.access_token,
            Some(exchange.session_id.as_str().trim()),
        )
        .await;
        if cleanup.ended_there {
            bail!(
                "failed to save peer link ({err}); the newly issued remote session was revoked"
            );
        }
        let reason = cleanup.error.unwrap_or_else(|| cleanup.status.to_owned());
        bail!(
            "failed to save peer link ({err}); remote session cleanup was unconfirmed ({}: {reason})",
            cleanup.status
        );
    }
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
    let receipt: cgear_contracts::ThreadHandoffRecord = serde_json::from_str(&text)
        .with_context(|| format!("invalid handoff record JSON from {base_url}"))?;
    let sent = payload.thread.handoff.as_ref().context("missing outgoing handoff")?;
    anyhow::ensure!(
        receipt.id == payload.handoff_id
            && receipt.thread_id == payload.thread.id
            && receipt.mode == sent.mode
            && receipt.status == cgear_contracts::ThreadHandoffStatus::Adopted
            && receipt.source_environment_id == sent.source_environment_id
            && receipt.target_environment_id == sent.target_environment_id
            && receipt.target_project_id == sent.target_project_id,
        "peer returned a mismatched handoff receipt"
    );
    Ok(receipt)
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
        &req.alternate_urls,
        req.expected_environment_id.as_ref(),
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

pub(crate) async fn post_peer_link_probe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(link_id): Path<String>,
) -> ApiResult<PeerLinkRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let id = PeerLinkId::new(link_id);
    let record = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        let Some(record) = PeerStore::get_peer_link(db.connection(), &id)
            .map_err(|err| ApiError::internal(err.to_string()))?
        else {
            return Err(ApiError::not_found(format!("Peer link {id} not found.")));
        };
        if record.revoked_at.is_some() {
            return Err(ApiError::new(
                StatusCode::GONE,
                "peer_link_revoked",
                format!("Peer link {id} has been revoked."),
                false,
            ));
        }
        record
    };

    let (reachable, err_msg) = match peer_get_environment(&state.http_client, &record.peer_base_url).await {
        Ok(probed) if probed.environment_id == record.peer_environment_id => (true, None),
        Ok(probed) => (
            false,
            Some(format!(
                "Environment ID mismatch: expected `{}`, got `{}`.",
                record.peer_environment_id, probed.environment_id
            )),
        ),
        Err(err) => (false, Some(err.to_string())),
    };

    let updated = record_peer_health(
        state.orchestrator.db(),
        &id,
        reachable,
        err_msg.as_deref(),
    )
    .ok_or_else(|| ApiError::not_found(format!("Peer link {id} not found.")))?;
    Ok(Json(updated))
}

enum UnlinkClaim {
    AlreadyRevoked,
    Revoked {
        record: PeerLinkRecord,
        token: String,
        remote_session_id: Option<String>,
    },
}

/// One-time client pairing codes minted through a peer link expire quickly: the person's
/// client exchanges them right away and never shows them.
pub const PEER_CLIENT_PAIRING_TTL_SECS: u64 = 60;

fn forbidden(code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, code, message.into(), false)
}

/// Linked-host side: mints a one-time client pairing code for the person who asked the
/// linking host. Only a full-access peer link may ask, and only while this host's
/// `allowPeerClientPairing` policy is on. The grant never exceeds the scopes and mode the
/// linking host reports for that person, nor this host's own ceiling. When the person's
/// client is a browser, the link vouches for its web origin, which this host then answers
/// CORS for while the link stays active.
pub(crate) async fn post_peer_client_pairing(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<PeerClientPairingRequest>, JsonRejection>,
) -> ApiResult<PeerClientPairingGrant> {
    let session = authenticate_request(&state, &headers)?;
    if !session.is_peer_link {
        return Err(forbidden(
            "peer_link_required",
            "Only a peer link can request client pairing through this route.",
        ));
    }
    if session.max_runtime_mode != RuntimeMode::FullAccess {
        return Err(forbidden(
            "peer_link_not_full_access",
            "This peer link does not have Full access, so it cannot get client pairing codes.",
        ));
    }
    let Json(req) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let settings = {
        let db = state.db();
        SettingsStore::get_server_settings(db.connection())
            .map_err(|err| ApiError::internal(err.to_string()))?
    };
    if !settings.allow_peer_client_pairing {
        return Err(forbidden(
            "peer_client_pairing_disabled",
            "This host does not let peer links get client pairing codes.",
        ));
    }
    let scopes: Vec<AuthScope> = default_scopes()
        .into_iter()
        .filter(|scope| req.scopes.contains(scope))
        .collect();
    if scopes.is_empty() {
        return Err(ApiError::bad_request("`scopes` must name at least one scope."));
    }
    let max_runtime_mode = narrow_runtime_mode(
        state.orchestrator.config().host_max_runtime_mode,
        req.max_runtime_mode,
    );
    let environment_id = state
        .orchestrator
        .get_or_init_environment_meta()
        .map_err(|err| ApiError::internal(err.to_string()))?
        .environment_id;
    let label = req
        .label
        .map(|label| label.trim().to_owned())
        .filter(|label| !label.is_empty())
        .or_else(|| Some(format!("Client via {}", session.device_label)));
    let web_origin = match req.web_origin.as_deref() {
        None => None,
        Some(raw) => Some(
            crate::cors::normalize_web_origin(raw)
                .ok_or_else(|| ApiError::bad_request("`webOrigin` must be an http(s) origin."))?,
        ),
    };
    let invite = {
        let mut db = state.db();
        let invite =
            create_invite(&mut db, label, scopes, max_runtime_mode, PEER_CLIENT_PAIRING_TTL_SECS)
                .map_err(ApiError::from_auth)?;
        if let Some(origin) = web_origin.as_deref() {
            crate::cors::record_trusted_web_origin(&db, &session.session_id, origin)
                .map_err(|err| ApiError::internal(err.to_string()))?;
        }
        invite
    };
    Ok(Json(PeerClientPairingGrant {
        environment_id,
        code: invite.code,
        expires_at: invite.expires_at,
        scopes: invite.scopes,
        max_runtime_mode: invite.max_runtime_mode,
        server_public_key: invite.server_public_key,
        base_url: None,
    }))
}

/// Linking-host side: asks the linked host for a one-time client pairing code on behalf of
/// the person calling. Needs a client session that manages access here (peer link sessions
/// and MCP tokens are refused) and a Full-access link. The returned code is for this caller's
/// client to exchange directly with the linked host; this host never pairs itself.
pub(crate) async fn post_peer_link_client_pairing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(link_id): Path<String>,
) -> ApiResult<PeerClientPairingGrant> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    if session.is_peer_link {
        return Err(forbidden(
            "peer_link_required",
            "A peer link cannot request client pairing on behalf of a person.",
        ));
    }
    let id = PeerLinkId::new(link_id);
    let (record, token) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        get_active_peer_link_with_token(&db, &id)?
    };
    if record.max_runtime_mode != RuntimeMode::FullAccess {
        return Err(forbidden(
            "peer_link_not_full_access",
            format!(
                "The link to {} does not have Full access. Pair with a code from that host instead.",
                record.peer_name
            ),
        ));
    }
    let local_name = state
        .orchestrator
        .get_or_init_environment_meta()
        .map(|meta| meta.display_name)
        .unwrap_or_else(|_| "linked host".to_owned());
    let body = PeerClientPairingRequest {
        scopes: session.scopes.clone(),
        max_runtime_mode: narrow_runtime_mode(
            state.orchestrator.config().host_max_runtime_mode,
            session.max_runtime_mode,
        ),
        label: Some(format!("{} via {local_name}", session.device_label)),
        // A browser can only send this request from this host's own page or from an origin
        // this host already answers CORS for, so the linked host trusts no origin this host
        // does not already trust.
        web_origin: crate::cors::request_web_origin(&headers),
    };
    let base = record.peer_base_url.trim_end_matches('/').to_owned();
    let url = format!("{base}/api/peer/client-pairing");
    let response = match state
        .http_client
        .post(&url)
        .timeout(peer_probe_timeout(&base))
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => {
            let message = format!("Could not reach {} from this host: {err:#}", record.peer_name);
            let _ = record_peer_health(state.orchestrator.db(), &id, false, Some(&message));
            return Err(ApiError::new(StatusCode::BAD_GATEWAY, "peer_unreachable", message, true));
        }
    };
    let status = response.status();
    let text = response.text();
    if !response.is_success() {
        let remote = serde_json::from_str::<RpcError>(&text).ok();
        let message = extract_error_body(status, &text);
        let _ = record_peer_health(state.orchestrator.db(), &id, true, Some(&message));
        return Err(match (status, remote.as_ref().map(|err| err.code.as_str())) {
            (401, _) => ApiError::new(
                StatusCode::GONE,
                "peer_link_revoked",
                format!("{} no longer accepts this link: {message}", record.peer_name),
                false,
            ),
            (403, Some(code @ ("peer_link_not_full_access" | "peer_client_pairing_disabled"))) => {
                forbidden(code, message)
            }
            _ => ApiError::new(StatusCode::BAD_GATEWAY, "peer_client_pairing_failed", message, true),
        });
    }
    let mut grant: PeerClientPairingGrant = serde_json::from_str(&text).map_err(|err| {
        ApiError::new(
            StatusCode::BAD_GATEWAY,
            "peer_client_pairing_failed",
            format!("Invalid client pairing response from {}: {err}", record.peer_name),
            false,
        )
    })?;
    if grant.environment_id != record.peer_environment_id {
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "environment_mismatch",
            format!(
                "{base} answered as environment `{}` instead of `{}`; the code was discarded.",
                grant.environment_id, record.peer_environment_id
            ),
            false,
        ));
    }
    let _ = record_peer_health(state.orchestrator.db(), &id, true, None);
    grant.base_url = Some(base);
    Ok(Json(grant))
}

pub(crate) async fn delete_peer_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(link_id): Path<String>,
) -> ApiResult<PeerLinkRemoveResult> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let id = PeerLinkId::new(link_id);
    let claim = {
        let mut db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        db.transaction(|tx| -> anyhow::Result<Option<UnlinkClaim>> {
            let Some((record, token)) = PeerStore::get_peer_link_with_token(tx, &id)? else {
                return Ok(None);
            };
            if record.revoked_at.is_some() {
                return Ok(Some(UnlinkClaim::AlreadyRevoked));
            }
            let remote_session_id = PeerStore::get_peer_link_remote_session(tx, &id)?;
            let revoked = PeerStore::revoke_peer_link(tx, &id, &IsoDateTime::now())?;
            if !revoked {
                return Ok(Some(UnlinkClaim::AlreadyRevoked));
            }
            Ok(Some(UnlinkClaim::Revoked {
                record,
                token,
                remote_session_id,
            }))
        })
        .map_err(|err| ApiError::internal(err.to_string()))?
    };

    // Local access ends at commit, independently of remote session cleanup.
    state.peer_attention.cancel(&id);
    let Some(claim) = claim else {
        return Err(ApiError::not_found(format!("Peer link {id} not found.")));
    };
    let UnlinkClaim::Revoked {
        record,
        token,
        remote_session_id,
    } = claim
    else {
        return Ok(Json(PeerLinkRemoveResult {
            ok: true,
            removed: false,
            ended_there: false,
            remote_status: "already_revoked".to_owned(),
            remote_error: None,
        }));
    };

    let outcome = revoke_remote_session(
        &state.http_client,
        &record.peer_base_url,
        &record.peer_environment_id,
        &token,
        remote_session_id.as_deref(),
    )
    .await;

    Ok(Json(PeerLinkRemoveResult {
        ok: true,
        removed: true,
        ended_there: outcome.ended_there,
        remote_status: outcome.status.to_owned(),
        remote_error: outcome.error,
    }))
}

// --- WebSocket PeerThreadRelay ---

fn send_ws_frame(out_tx: &crate::http_ws::WsOutTx, frame: WsServerFrame) -> bool {
    crate::http_ws::queue_frame(out_tx, frame)
}

/// Spawns an outbound WebSocket relay subscribing to `remote_thread_id` on a linked peer
/// and forwarding every `ThreadEvent` back to the client as `PeerThreadEvent`.
pub fn spawn_peer_thread_relay(
    peer_base_url: String,
    peer_access_token: String,
    link_id: PeerLinkId,
    remote_thread_id: ThreadId,
    after_seq: Option<u64>,
    out_tx: crate::http_ws::WsOutTx,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        // Remote errors must never use the local connection's authentication codes.
        let send_relay_error = |code: &str, message: String, retryable: bool, remote_code: Option<&str>| {
            send_ws_frame(&out_tx, WsServerFrame::Error {
                request_id: None,
                error: RpcError {
                    code: code.to_owned(),
                    message,
                    retryable,
                    details: Some(serde_json::json!({
                        "linkId": link_id,
                        "remoteThreadId": remote_thread_id,
                        "remoteCode": remote_code,
                    })),
                },
            })
        };
        let ws_url = match peer_ws_url(&peer_base_url) {
            Ok(url) => url,
            Err(err) => {
                send_relay_error("peer_relay_error", err.to_string(), false, None);
                return;
            }
        };
        let mut request = match ws_url.into_client_request() {
            Ok(req) => req,
            Err(err) => {
                send_relay_error("peer_relay_error",
                    format!("invalid peer WebSocket URL: {err}"),
                    false, None);
                return;
            }
        };
        let auth_value = match format!("Bearer {peer_access_token}").parse() {
            Ok(val) => val,
            Err(err) => {
                send_relay_error("peer_relay_error",
                    format!("invalid peer authorization header: {err}"),
                    false, None);
                return;
            }
        };
        request.headers_mut().insert("Authorization", auth_value);

        let (ws_stream, _) = match connect_async(request).await {
            Ok(pair) => pair,
            Err(err) => {
                let retryable = match &err {
                    tokio_tungstenite::tungstenite::Error::Http(response) => {
                        response.status().is_server_error() || matches!(response.status().as_u16(), 408 | 429)
                    }
                    _ => true,
                };
                send_relay_error("peer_unreachable",
                    format!("failed to connect to peer WebSocket {peer_base_url}: {err}"),
                    retryable, None);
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
                send_relay_error("peer_relay_error", err.to_string(), false, None);
                return;
            }
        };
        if let Err(err) = write.send(TungsteniteMessage::Text(subscribe_text.into())).await {
            send_relay_error("peer_unreachable",
                format!("failed to subscribe to peer thread {remote_thread_id}: {err}"),
                true, None);
            return;
        }

        let disconnect = loop {
            let Some(incoming) = read.next().await else {
                break Some("Peer thread stream ended.".to_owned());
            };
            match incoming {
                Ok(TungsteniteMessage::Text(text)) => {
                    let parsed: Result<WsServerFrame, _> = serde_json::from_str(text.as_str());
                    match parsed {
                        Ok(WsServerFrame::ThreadEvent { thread_id, message }) if thread_id == remote_thread_id => {
                            let frame = WsServerFrame::PeerThreadEvent {
                                link_id: link_id.clone(),
                                remote_thread_id: remote_thread_id.clone(),
                                message,
                            };
                            if !send_ws_frame(&out_tx, frame) {
                                break None;
                            }
                        }
                        Ok(WsServerFrame::Error { error, .. }) => {
                            send_relay_error(
                                "peer_relay_error",
                                format!("Remote thread {remote_thread_id}: {}", error.message),
                                error.retryable,
                                Some(&error.code),
                            );
                            break None;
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
                Ok(TungsteniteMessage::Close(_)) => break Some("Peer closed the thread stream.".to_owned()),
                Ok(_) => {}
                Err(err) => {
                    break Some(format!("peer thread relay disconnected: {err}"));
                }
            }
        };
        if let Some(message) = disconnect {
            send_relay_error("peer_disconnected", message, true, None);
        }
        let _ = write.close().await;
    })
}
