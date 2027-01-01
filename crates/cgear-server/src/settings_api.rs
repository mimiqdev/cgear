//! Phase 5 settings, MCP servers, scheduled tasks, sessions, and invite HTTP APIs.

use std::collections::BTreeMap;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, AuthorizedSessionInfo, CreateInviteResponse, IsoDateTime, McpServerConfig,
    McpServerProbeResult, McpTransport, ModelSelection, OrchestratorMode, ProjectId,
    ProviderInstanceDescriptor, ProviderInstanceId, RuntimeMode, ScheduledTaskRecord,
    ScheduledThreadStrategy, ServerSettings, SessionId, ThreadId, TopicId,
    TopicUsageSummaryResponse, UsageSummaryResponse, WorkerPreset, WorkspaceBackendKind,
    WorkspaceMode, narrow_runtime_mode,
};
use cgear_core::effect_worker::ProviderRefreshError;
use cgear_core::{ProjectionStore, SettingsStore};
use serde_json::{Value, json};

use crate::auth::{
    DEFAULT_INVITE_TTL_SECS, MAX_INVITE_TTL_SECS, create_invite, default_scopes, is_session_active,
    purge_revoked_sessions, require_scope, revoke_session, runtime_mode_from_str,
};
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_request, authenticate_with_scope};
use crate::provider_config;
use crate::scheduler::{self, SchedulerError};

fn storage_err(err: anyhow::Error) -> ApiError {
    ApiError::internal(err.to_string())
}

fn provider_refresh_err(err: ProviderRefreshError) -> ApiError {
    match err {
        ProviderRefreshError::NotFound(_) => ApiError::not_found(err.to_string()),
        ProviderRefreshError::InvalidConfig { .. } => {
            ApiError::new(StatusCode::BAD_REQUEST, "invalid_provider_config", err.to_string(), false)
        }
        ProviderRefreshError::ReconfigureUnavailable { .. } => ApiError::new(
            StatusCode::CONFLICT,
            "provider_reconfigure_unavailable",
            err.to_string(),
            false,
        ),
        ProviderRefreshError::ProbeFailed { .. } => ApiError::new(
            StatusCode::BAD_GATEWAY,
            "provider_probe_failed",
            err.to_string(),
            true,
        ),
        ProviderRefreshError::InstanceMismatch { .. }
        | ProviderRefreshError::DriverMismatch { .. } => ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "provider_config_mismatch",
            err.to_string(),
            false,
        ),
    }
}

fn optional_string_field(
    obj: &serde_json::Map<String, Value>,
    keys: &[&str],
) -> Result<Option<Option<String>>, ApiError> {
    let Some(value) = keys.iter().find_map(|key| obj.get(*key)) else {
        return Ok(None);
    };
    match value {
        Value::Null => Ok(Some(None)),
        Value::String(text) => Ok(Some(Some(text.clone()))),
        _ => Err(ApiError::bad_request(format!(
            "`{}` must be a string or null.",
            keys[0]
        ))),
    }
}

fn non_empty_string_field(
    obj: &serde_json::Map<String, Value>,
    keys: &[&str],
) -> Result<Option<String>, ApiError> {
    let Some(value) = keys.iter().find_map(|key| obj.get(*key)) else {
        return Ok(None);
    };
    match value {
        Value::String(text) if !text.trim().is_empty() => Ok(Some(text.trim().to_owned())),
        _ => Err(ApiError::bad_request(format!(
            "`{}` must be a non-empty string.",
            keys[0]
        ))),
    }
}

fn parse_cron_value(value: &str) -> Result<String, ApiError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || !scheduler::validate_cron(trimmed) {
        return Err(ApiError::bad_request(format!(
            "Invalid cron expression `{value}`; expected 5 fields (minute hour dom month dow)."
        )));
    }
    Ok(trimmed.to_owned())
}

fn parse_run_at_value(value: &str) -> Result<IsoDateTime, ApiError> {
    let trimmed = value.trim();
    chrono::DateTime::parse_from_rfc3339(trimmed).map_err(|_| {
        ApiError::bad_request(format!(
            "Invalid runAt `{value}`; expected an RFC 3339 date-time with an offset."
        ))
    })?;
    Ok(IsoDateTime::new(trimmed))
}

fn parse_thread_strategy_field(
    obj: &serde_json::Map<String, Value>,
) -> Result<Option<ScheduledThreadStrategy>, ApiError> {
    let Some(value) = ["threadStrategy", "thread_strategy"]
        .iter()
        .find_map(|key| obj.get(*key))
    else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(Some(ScheduledThreadStrategy::Reuse));
    }
    let parsed: ScheduledThreadStrategy = serde_json::from_value(value.clone()).map_err(|err| {
        ApiError::bad_request(format!(
            "Invalid threadStrategy; expected 'reuse' or 'new_thread': {err}"
        ))
    })?;
    Ok(Some(parsed))
}

fn parse_optional_model_selection_field(
    obj: &serde_json::Map<String, Value>,
) -> Result<Option<Option<ModelSelection>>, ApiError> {
    let Some(value) = ["modelSelection", "model_selection"]
        .iter()
        .find_map(|key| obj.get(*key))
    else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(Some(None));
    }
    let parsed: ModelSelection = serde_json::from_value(value.clone())
        .map_err(|err| ApiError::bad_request(format!("Invalid modelSelection: {err}")))?;
    Ok(Some(Some(parsed)))
}

fn parse_optional_runtime_mode_field(
    obj: &serde_json::Map<String, Value>,
) -> Result<Option<Option<RuntimeMode>>, ApiError> {
    let Some(value) = ["runtimeMode", "runtime_mode"]
        .iter()
        .find_map(|key| obj.get(*key))
    else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(Some(None));
    }
    let Some(raw) = value.as_str() else {
        return Err(ApiError::bad_request("`runtimeMode` must be a string or null."));
    };
    let mode = runtime_mode_from_str(raw).ok_or_else(|| {
        ApiError::bad_request(format!(
            "Invalid runtimeMode `{raw}`; expected approval-required, auto-accept-edits, auto, or full-access."
        ))
    })?;
    Ok(Some(Some(mode)))
}

fn parse_optional_workspace_mode_field(
    obj: &serde_json::Map<String, Value>,
) -> Result<Option<Option<WorkspaceMode>>, ApiError> {
    let Some(value) = ["workspaceMode", "workspace_mode"]
        .iter()
        .find_map(|key| obj.get(*key))
    else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(Some(None));
    }
    let parsed: WorkspaceMode = serde_json::from_value(value.clone()).map_err(|err| {
        ApiError::bad_request(format!(
            "Invalid workspaceMode; expected 'shared' or 'worktree': {err}"
        ))
    })?;
    Ok(Some(Some(parsed)))
}

pub(crate) const MAX_MCP_SERVER_NAME_LEN: usize = 120;
pub(crate) const MCP_REDACTED_SENTINEL: &str = "[REDACTED]";

pub(crate) fn is_sensitive_mcp_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const NEEDLES: &[&str] = &[
        "token",
        "secret",
        "key",
        "password",
        "passwd",
        "pwd",
        "authorization",
        "auth",
        "cookie",
        "credential",
        "cred",
        "private",
        "bearer",
        "signature",
        "dsn",
    ];
    NEEDLES.iter().any(|needle| lower.contains(needle))
}

fn is_sensitive_query_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "api_key"
            | "api-key"
            | "apikey"
            | "key"
            | "token"
            | "access_token"
            | "access-token"
            | "auth"
            | "authorization"
            | "secret"
            | "password"
            | "pwd"
            | "client_secret"
            | "signature"
            | "sig"
    )
}

pub(crate) fn collect_sensitive_mcp_values(transport: &McpTransport) -> Vec<String> {
    let map = match transport {
        McpTransport::Stdio { env, .. } => env,
        McpTransport::Http { headers, .. } => headers,
    };
    map.iter()
        .filter(|(k, v)| !v.is_empty() && is_sensitive_mcp_key(k))
        .map(|(_, v)| v.clone())
        .collect()
}

pub(crate) fn redact_sensitive_text(text: &str, sensitive_values: &[String]) -> String {
    let mut values: Vec<&str> = sensitive_values
        .iter()
        .map(String::as_str)
        .filter(|v| v.len() >= 4)
        .collect();
    values.sort_by_key(|v| std::cmp::Reverse(v.len()));
    values.dedup();
    let mut out = text.to_owned();
    for secret in values {
        if out.contains(secret) {
            out = out.replace(secret, MCP_REDACTED_SENTINEL);
        }
    }
    out
}

pub(crate) fn redact_mcp_url_secrets(raw_url: &str) -> (String, bool) {
    let Some(q_idx) = raw_url.find('?') else {
        return (raw_url.to_owned(), false);
    };
    let (base, rest) = raw_url.split_at(q_idx);
    let rest = &rest[1..];
    let (query, fragment) = match rest.find('#') {
        Some(h_idx) => (&rest[..h_idx], &rest[h_idx..]),
        None => (rest, ""),
    };
    if query.is_empty() {
        return (raw_url.to_owned(), false);
    }
    let mut redacted = false;
    let parts: Vec<String> = query
        .split('&')
        .map(|part| {
            let Some((k, v)) = part.split_once('=') else {
                return part.to_owned();
            };
            if !v.is_empty() && is_sensitive_query_key(k) {
                redacted = true;
                format!("{k}={MCP_REDACTED_SENTINEL}")
            } else {
                part.to_owned()
            }
        })
        .collect();
    (format!("{base}?{}{fragment}", parts.join("&")), redacted)
}

pub(crate) fn redact_mcp_server_json(server: &McpServerConfig) -> Value {
    let mut redacted = false;
    let transport = match &server.transport {
        McpTransport::Stdio { command, args, env } => {
            let mut safe_env = serde_json::Map::new();
            for (k, v) in env {
                if !v.is_empty() && is_sensitive_mcp_key(k) {
                    redacted = true;
                    safe_env.insert(k.clone(), Value::String(MCP_REDACTED_SENTINEL.to_owned()));
                } else {
                    safe_env.insert(k.clone(), Value::String(v.clone()));
                }
            }
            json!({
                "type": "stdio",
                "command": command,
                "args": args,
                "env": safe_env,
            })
        }
        McpTransport::Http { url, headers } => {
            let (safe_url, url_redacted) = redact_mcp_url_secrets(url);
            if url_redacted {
                redacted = true;
            }
            let mut safe_headers = serde_json::Map::new();
            for (k, v) in headers {
                if !v.is_empty() && is_sensitive_mcp_key(k) {
                    redacted = true;
                    safe_headers.insert(k.clone(), Value::String(MCP_REDACTED_SENTINEL.to_owned()));
                } else {
                    safe_headers.insert(k.clone(), Value::String(v.clone()));
                }
            }
            json!({
                "type": "http",
                "url": safe_url,
                "headers": safe_headers,
            })
        }
    };
    json!({
        "id": server.id,
        "name": server.name,
        "enabled": server.enabled,
        "redacted": redacted,
        "transport": transport,
        "createdAt": server.created_at,
        "updatedAt": server.updated_at,
    })
}

pub(crate) fn validate_mcp_server_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("MCP server `name` must be a non-empty string.".to_owned());
    }
    if trimmed.chars().count() > MAX_MCP_SERVER_NAME_LEN {
        return Err(format!(
            "MCP server `name` must be at most {MAX_MCP_SERVER_NAME_LEN} characters."
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err("MCP server `name` must not contain control characters.".to_owned());
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn ensure_unique_mcp_server_name(
    existing: &[McpServerConfig],
    name: &str,
    exclude_id: Option<&str>,
) -> Result<(), String> {
    let lower = name.trim().to_ascii_lowercase();
    if existing.iter().any(|server| {
        exclude_id != Some(server.id.as_str()) && server.name.trim().to_ascii_lowercase() == lower
    }) {
        return Err(format!(
            "An MCP server named `{}` already exists.",
            name.trim()
        ));
    }
    Ok(())
}

fn validate_mcp_var_key(key: &str, kind: &str) -> Result<String, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err(format!("{kind} name must not be empty."));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '=' || c == ':')
    {
        return Err(format!(
            "{kind} name `{trimmed}` must not contain control characters, whitespace, `=`, or `:`."
        ));
    }
    Ok(trimmed.to_owned())
}

fn validate_mcp_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("HTTP MCP server `url` must not be empty.".to_owned());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("HTTP MCP server `url` must not contain whitespace or control characters.".to_owned());
    }
    let rest = if let Some(prefix) = trimmed.get(..8).filter(|p| p.eq_ignore_ascii_case("https://")) {
        &trimmed[prefix.len()..]
    } else if let Some(prefix) = trimmed.get(..7).filter(|p| p.eq_ignore_ascii_case("http://")) {
        &trimmed[prefix.len()..]
    } else {
        return Err("HTTP MCP server `url` must start with http:// or https://.".to_owned());
    };
    let split = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..split];
    let host_part = if let Some(bracketed) = authority.strip_prefix('[') {
        let Some(end) = bracketed.find(']') else {
            return Err("Invalid IPv6 host in HTTP MCP server `url`.".to_owned());
        };
        let after = &bracketed[end + 1..];
        if !after.is_empty() {
            let Some(port_str) = after.strip_prefix(':') else {
                return Err("Invalid port in HTTP MCP server `url`.".to_owned());
            };
            if port_str.parse::<u16>().is_err() {
                return Err("Invalid port in HTTP MCP server `url`.".to_owned());
            }
        }
        &bracketed[..end]
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if p.parse::<u16>().is_err() {
            return Err("Invalid port in HTTP MCP server `url`.".to_owned());
        }
        h
    } else {
        authority
    };
    if host_part.trim().is_empty() {
        return Err("HTTP MCP server `url` must include a host.".to_owned());
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_mcp_transport(transport: McpTransport) -> Result<McpTransport, String> {
    match transport {
        McpTransport::Stdio { command, args, env } => {
            let command = command.trim().to_owned();
            if command.is_empty() {
                return Err("stdio MCP server `command` must not be empty.".to_owned());
            }
            if command.chars().any(char::is_control) {
                return Err("stdio MCP server `command` must not contain control characters.".to_owned());
            }
            for arg in &args {
                if arg.chars().any(char::is_control) {
                    return Err("stdio MCP server `args` must not contain control characters.".to_owned());
                }
            }
            let mut clean_env = BTreeMap::new();
            for (k, v) in env {
                let key = validate_mcp_var_key(&k, "env variable")?;
                if v.chars().any(char::is_control) {
                    return Err(format!(
                        "env variable `{key}` value must not contain control characters."
                    ));
                }
                if clean_env.insert(key.clone(), v).is_some() {
                    return Err(format!("Duplicate env variable `{key}`."));
                }
            }
            Ok(McpTransport::Stdio {
                command,
                args,
                env: clean_env,
            })
        }
        McpTransport::Http { url, headers } => {
            let url = validate_mcp_http_url(&url)?;
            let mut clean_headers = BTreeMap::new();
            let mut seen_lower = std::collections::HashSet::new();
            for (k, v) in headers {
                let key = validate_mcp_var_key(&k, "header")?;
                if !seen_lower.insert(key.to_ascii_lowercase()) {
                    return Err(format!("Duplicate HTTP header `{key}`."));
                }
                if v.chars().any(char::is_control) {
                    return Err(format!(
                        "header `{key}` value must not contain control characters."
                    ));
                }
                clean_headers.insert(key, v);
            }
            Ok(McpTransport::Http {
                url,
                headers: clean_headers,
            })
        }
    }
}

pub(crate) fn restore_redacted_secrets(
    next: McpTransport,
    existing: Option<&McpTransport>,
) -> Result<McpTransport, String> {
    match (next, existing) {
        (
            McpTransport::Stdio {
                command,
                args,
                mut env,
            },
            Some(McpTransport::Stdio { env: prev_env, .. }),
        ) => {
            for (k, v) in env.iter_mut() {
                if v == MCP_REDACTED_SENTINEL {
                    let Some(prev) = prev_env.get(k) else {
                        return Err(format!("No stored secret exists for env variable `{k}`."));
                    };
                    *v = prev.clone();
                }
            }
            Ok(McpTransport::Stdio { command, args, env })
        }
        (
            McpTransport::Http {
                url,
                mut headers,
            },
            Some(McpTransport::Http {
                headers: prev_headers,
                ..
            }),
        ) => {
            for (k, v) in headers.iter_mut() {
                if v == MCP_REDACTED_SENTINEL {
                    let prev = prev_headers
                        .iter()
                        .find(|(pk, _)| pk.eq_ignore_ascii_case(k))
                        .map(|(_, pv)| pv);
                    let Some(prev) = prev else {
                        return Err(format!("No stored secret exists for header `{k}`."));
                    };
                    *v = prev.clone();
                }
            }
            Ok(McpTransport::Http { url, headers })
        }
        (McpTransport::Stdio { env, .. }, _)
            if env.values().any(|v| v == MCP_REDACTED_SENTINEL) =>
        {
            Err("Cannot use `[REDACTED]` sentinel when creating or changing transport type.".to_owned())
        }
        (McpTransport::Http { headers, .. }, _)
            if headers.values().any(|v| v == MCP_REDACTED_SENTINEL) =>
        {
            Err("Cannot use `[REDACTED]` sentinel when creating or changing transport type.".to_owned())
        }
        (other, _) => Ok(other),
    }
}

fn parse_transport(value: &Value) -> Result<McpTransport, ApiError> {
    let parsed: McpTransport = serde_json::from_value(value.clone())
        .map_err(|err| ApiError::bad_request(format!("Invalid MCP transport: {err}")))?;
    validate_mcp_transport(parsed).map_err(ApiError::bad_request)
}

fn derive_task_name(prompt: &str) -> String {
    let first_line = prompt
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Scheduled task");
    let capped: String = first_line.chars().take(60).collect();
    let name = capped.trim();
    if name.is_empty() {
        "Scheduled task".to_owned()
    } else {
        name.to_owned()
    }
}

fn parse_json_body(body: String) -> Result<Value, ApiError> {
    if body.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&body).map_err(|err| ApiError::bad_request(format!("Invalid JSON: {err}")))
}

// --- Settings ---

/// Strips raw `env` maps from every provider entry before returning settings over HTTP.
fn redact_server_settings(mut settings: ServerSettings) -> ServerSettings {
    provider_config::redact_provider_env(&mut settings.providers);
    settings
}

pub(crate) async fn get_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<ServerSettings> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let db = state.db();
    let settings = SettingsStore::get_server_settings(db.connection()).map_err(storage_err)?;
    Ok(Json(redact_server_settings(settings)))
}

fn require_path_admin(
    state: &AppState,
    headers: &HeaderMap,
    ceiling: RuntimeMode,
) -> Result<(), ApiError> {
    if ceiling != RuntimeMode::FullAccess
        || state.orchestrator.config().host_max_runtime_mode != RuntimeMode::FullAccess
        || crate::handoff::parse_optional_mode_limit(headers)?
            .is_some_and(|mode| mode != RuntimeMode::FullAccess)
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "provider_path_denied",
            "Full access is required to configure provider paths.",
            false,
        ));
    }
    Ok(())
}

fn merge_and_validate_settings_patch(
    current: &ServerSettings,
    obj: &serde_json::Map<String, Value>,
) -> Result<ServerSettings, ApiError> {
    let mut merged = serde_json::to_value(current).map_err(|err| storage_err(err.into()))?;
    if let Value::Object(map) = &mut merged {
        for (key, value) in obj {
            if key == "providers" {
                let Some(incoming_providers) = value.as_object() else {
                    return Err(ApiError::bad_request(
                        "`providers` must be a JSON object.",
                    ));
                };
                let patched = provider_config::preserve_omitted_provider_env(
                    incoming_providers,
                    &current.providers,
                )
                .map_err(ApiError::bad_request)?;
                map.insert(key.clone(), Value::Object(patched));
                continue;
            }
            map.insert(key.clone(), value.clone());
        }
    }
    let mut next: ServerSettings = serde_json::from_value(merged)
        .map_err(|err| ApiError::bad_request(format!("Invalid settings: {err}")))?;
    if (1..1000).contains(&next.automatic_git_fetch_interval) {
        return Err(ApiError::bad_request(
            "Git fetch interval must be zero or at least one second.",
        ));
    }
    provider_config::sanitize_server_settings_paths(&mut next).map_err(ApiError::bad_request)?;
    Ok(next)
}

async fn ensure_layerfs_ready_for_orchestrator_v2(
    state: &AppState,
    layerfs_bin: Option<String>,
) -> Result<(), ApiError> {
    if !state
        .workspace_router
        .has_backend(WorkspaceBackendKind::Layerfs)
    {
        return Err(ApiError::bad_request(
            "Orchestrator v2 requires LayerFS to be available on this host (LayerFS backend is not registered on this server).",
        ));
    }
    let cap = tokio::task::spawn_blocking(move || {
        cgear_workspace::probe_layerfs_capability(layerfs_bin.as_deref())
    })
    .await
    .map_err(|err| ApiError::internal(err.to_string()))?;
    if !cap.available {
        let reason = cap.reason.unwrap_or_else(|| {
            "LayerFS binary or mount prerequisites are unavailable".to_owned()
        });
        return Err(ApiError::bad_request(format!(
            "Orchestrator v2 requires LayerFS to be available on this host ({reason})."
        )));
    }
    Ok(())
}

pub(crate) async fn put_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<ServerSettings> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let Some(obj) = body.as_object() else {
        return Err(ApiError::bad_request(
            "Settings body must be a JSON object.",
        ));
    };
    let probe_bin = {
        let db = state.db();
        let current = SettingsStore::get_server_settings(db.connection()).map_err(storage_err)?;
        let next = merge_and_validate_settings_patch(&current, obj)?;
        if provider_config::provider_settings_changed(&current, &next) {
            require_scope(&session, AuthScope::ProvidersManage).map_err(ApiError::from_auth)?;
            require_path_admin(&state, &headers, session.max_runtime_mode)?;
        }
        (next.orchestrator_mode == OrchestratorMode::V2).then(|| next.layerfs_bin)
    };
    if let Some(layerfs_bin) = probe_bin {
        ensure_layerfs_ready_for_orchestrator_v2(&state, layerfs_bin).await?;
    }
    let (current, next, providers_changed, save_rev) = {
        let db = state.db();
        let current = SettingsStore::get_server_settings(db.connection()).map_err(storage_err)?;
        let next = merge_and_validate_settings_patch(&current, obj)?;
        if next.orchestrator_mode == OrchestratorMode::V2
            && !state
                .workspace_router
                .has_backend(WorkspaceBackendKind::Layerfs)
        {
            return Err(ApiError::bad_request(
                "Orchestrator v2 requires LayerFS to be available on this host (LayerFS backend is not registered on this server).",
            ));
        }
        let providers_changed = current.providers != next.providers;
        if provider_config::provider_settings_changed(&current, &next) {
            require_scope(&session, AuthScope::ProvidersManage).map_err(ApiError::from_auth)?;
            require_path_admin(&state, &headers, session.max_runtime_mode)?;
        }
        SettingsStore::save_server_settings(db.connection(), &next).map_err(storage_err)?;
        state
            .vcs_streams
            .set_fetch_interval(next.automatic_git_fetch_interval);
        let save_rev = providers_changed
            .then(|| {
                state
                    .registry
                    .instance_rebuilder()
                    .map(|r| r.next_settings_revision())
            })
            .flatten();
        (current, next, providers_changed, save_rev)
    };
    if providers_changed {
        if let Some(rebuilder) = state.registry.instance_rebuilder() {
            let rev = save_rev.unwrap_or_else(|| rebuilder.current_settings_revision());
            let _ = rebuilder
                .sync_providers_at_revision(&state.registry, &next, rev)
                .await
                .map_err(provider_refresh_err)?;
        } else {
            provider_config::sync_builtin_enabled_only(&state.registry, &next);
        }
    }
    if current.keep_awake_while_agents_work != next.keep_awake_while_agents_work {
        state.keep_awake_notify.notify_one();
    }
    Ok(Json(redact_server_settings(next)))
}

// --- MCP servers ---

pub(crate) async fn get_mcp_servers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<McpServerConfig>> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let db = state.db();
    let servers = SettingsStore::list_mcp_servers(db.connection()).map_err(storage_err)?;
    Ok(Json(servers))
}

pub(crate) async fn post_mcp_server(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<McpServerConfig> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let Some(obj) = body.as_object() else {
        return Err(ApiError::bad_request(
            "MCP server body must be a JSON object.",
        ));
    };
    let raw_name = non_empty_string_field(obj, &["name"])?
        .ok_or_else(|| ApiError::bad_request("Missing required string `name`."))?;
    let name = validate_mcp_server_name(&raw_name).map_err(ApiError::bad_request)?;
    let transport_value = obj
        .get("transport")
        .ok_or_else(|| ApiError::bad_request("Missing required object `transport`."))?;
    let transport = parse_transport(transport_value)?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("mcp_{}", uuid::Uuid::new_v4()));
    let enabled = match obj.get("enabled") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return Err(ApiError::bad_request("`enabled` must be a boolean."));
        }
    };
    let now = IsoDateTime::now();
    let config = McpServerConfig {
        id: id.clone(),
        name: name.clone(),
        transport,
        enabled,
        created_at: now.clone(),
        updated_at: now,
    };
    let db = state.db();
    let existing = SettingsStore::list_mcp_servers(db.connection()).map_err(storage_err)?;
    if existing.iter().any(|server| server.id == id) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "conflict",
            format!("MCP server {id} already exists."),
            false,
        ));
    }
    ensure_unique_mcp_server_name(&existing, &name, None).map_err(|msg| {
        ApiError::new(StatusCode::CONFLICT, "conflict", msg, false)
    })?;
    SettingsStore::upsert_mcp_server(db.connection(), &config).map_err(storage_err)?;
    Ok(Json(config))
}

pub(crate) async fn put_mcp_server(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<McpServerConfig> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let Some(obj) = body.as_object() else {
        return Err(ApiError::bad_request(
            "MCP server body must be a JSON object.",
        ));
    };
    let db = state.db();
    let existing = SettingsStore::list_mcp_servers(db.connection()).map_err(storage_err)?;
    let mut config = existing
        .iter()
        .find(|server| server.id == id)
        .cloned()
        .ok_or_else(|| ApiError::not_found(format!("MCP server {id} not found.")))?;
    if let Some(raw_name) = non_empty_string_field(obj, &["name"])? {
        let name = validate_mcp_server_name(&raw_name).map_err(ApiError::bad_request)?;
        ensure_unique_mcp_server_name(&existing, &name, Some(&config.id)).map_err(|msg| {
            ApiError::new(StatusCode::CONFLICT, "conflict", msg, false)
        })?;
        config.name = name;
    }
    if let Some(value) = obj.get("transport") {
        let parsed = parse_transport(value)?;
        config.transport = restore_redacted_secrets(parsed, Some(&config.transport))
            .map_err(ApiError::bad_request)?;
    }
    if let Some(value) = obj.get("enabled") {
        config.enabled = value
            .as_bool()
            .ok_or_else(|| ApiError::bad_request("`enabled` must be a boolean."))?;
    }
    config.updated_at = IsoDateTime::now();
    SettingsStore::upsert_mcp_server(db.connection(), &config).map_err(storage_err)?;
    Ok(Json(config))
}

pub(crate) async fn post_probe_mcp_server(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<McpServerProbeResult> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let config = {
        let db = state.db();
        SettingsStore::list_mcp_servers(db.connection())
            .map_err(storage_err)?
            .into_iter()
            .find(|server| server.id == id)
            .ok_or_else(|| ApiError::not_found(format!("MCP server {id} not found.")))?
    };
    let result =
        crate::mcp_probe::probe_mcp_server(&config, crate::mcp_probe::DEFAULT_MCP_PROBE_TIMEOUT)
            .await;
    Ok(Json(result))
}

pub(crate) async fn delete_mcp_server(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let db = state.db();
    let deleted = SettingsStore::delete_mcp_server(db.connection(), &id).map_err(storage_err)?;
    if !deleted {
        return Err(ApiError::not_found(format!("MCP server {id} not found.")));
    }
    Ok(Json(json!({ "ok": true })))
}

// --- Worker presets ---

const WORKER_PRESET_NAME_MAX_CHARS: usize = 60;
const WORKER_PRESET_RESPONSIBILITY_MAX_CHARS: usize = 4000;

/// Editable preset fields. PUT replaces all of them, so clearing a field means omitting it.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkerPresetInput {
    name: String,
    #[serde(default)]
    responsibility: String,
    #[serde(default)]
    model_selection: Option<ModelSelection>,
    #[serde(default)]
    runtime_ceiling: Option<RuntimeMode>,
    #[serde(default)]
    interaction_mode: Option<cgear_contracts::InteractionMode>,
    #[serde(default)]
    isolation: Option<WorkspaceMode>,
    #[serde(default)]
    blind: bool,
}

fn parse_worker_preset_input(
    payload: Result<Json<Value>, JsonRejection>,
    existing: &[WorkerPreset],
    self_id: Option<&str>,
) -> Result<WorkerPresetInput, ApiError> {
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let mut input: WorkerPresetInput = serde_json::from_value(body)
        .map_err(|err| ApiError::bad_request(format!("Invalid Worker preset: {err}")))?;
    input.name = input.name.trim().to_owned();
    input.responsibility = input.responsibility.trim().to_owned();
    if input.name.is_empty() {
        return Err(ApiError::bad_request("Preset name is required."));
    }
    if input.name.chars().count() > WORKER_PRESET_NAME_MAX_CHARS {
        return Err(ApiError::bad_request(format!(
            "Preset name must be at most {WORKER_PRESET_NAME_MAX_CHARS} characters."
        )));
    }
    if input.responsibility.chars().count() > WORKER_PRESET_RESPONSIBILITY_MAX_CHARS {
        return Err(ApiError::bad_request(format!(
            "Responsibility must be at most {WORKER_PRESET_RESPONSIBILITY_MAX_CHARS} characters."
        )));
    }
    if existing
        .iter()
        .any(|p| Some(p.id.as_str()) != self_id && p.name.eq_ignore_ascii_case(&input.name))
    {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "conflict",
            format!("A Worker preset named `{}` already exists.", input.name),
            false,
        ));
    }
    Ok(input)
}

pub(crate) async fn get_worker_presets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<WorkerPreset>> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let db = state.db();
    let presets = SettingsStore::list_worker_presets(db.connection()).map_err(storage_err)?;
    Ok(Json(presets))
}

pub(crate) async fn post_worker_preset(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<WorkerPreset> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let db = state.db();
    let existing = SettingsStore::list_worker_presets(db.connection()).map_err(storage_err)?;
    let input = parse_worker_preset_input(payload, &existing, None)?;
    let now = IsoDateTime::now();
    let preset = WorkerPreset {
        id: format!("wp_{}", uuid::Uuid::new_v4()),
        name: input.name,
        responsibility: input.responsibility,
        model_selection: input.model_selection,
        runtime_ceiling: input.runtime_ceiling,
        interaction_mode: input.interaction_mode,
        isolation: input.isolation,
        blind: input.blind,
        revision: 1,
        created_at: now.clone(),
        updated_at: now,
    };
    SettingsStore::upsert_worker_preset(db.connection(), &preset).map_err(storage_err)?;
    Ok(Json(preset))
}

pub(crate) async fn put_worker_preset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<WorkerPreset> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let db = state.db();
    let existing = SettingsStore::list_worker_presets(db.connection()).map_err(storage_err)?;
    let current = existing
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| ApiError::not_found(format!("Worker preset {id} not found.")))?;
    let input = parse_worker_preset_input(payload, &existing, Some(&id))?;
    let next = WorkerPreset {
        name: input.name,
        responsibility: input.responsibility,
        model_selection: input.model_selection,
        runtime_ceiling: input.runtime_ceiling,
        interaction_mode: input.interaction_mode,
        isolation: input.isolation,
        blind: input.blind,
        ..current.clone()
    };
    if next == current {
        return Ok(Json(current));
    }
    let next = WorkerPreset {
        revision: current.revision.saturating_add(1),
        updated_at: IsoDateTime::now(),
        ..next
    };
    SettingsStore::upsert_worker_preset(db.connection(), &next).map_err(storage_err)?;
    Ok(Json(next))
}

pub(crate) async fn delete_worker_preset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let db = state.db();
    let deleted = SettingsStore::delete_worker_preset(db.connection(), &id).map_err(storage_err)?;
    if !deleted {
        return Err(ApiError::not_found(format!("Worker preset {id} not found.")));
    }
    Ok(Json(json!({ "ok": true })))
}

// --- Scheduled tasks ---

pub(crate) async fn get_scheduled_tasks(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<ScheduledTaskRecord>> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let db = state.db();
    let tasks = SettingsStore::list_scheduled_tasks(db.connection()).map_err(storage_err)?;
    Ok(Json(tasks))
}

pub(crate) async fn post_scheduled_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<ScheduledTaskRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let Some(obj) = body.as_object() else {
        return Err(ApiError::bad_request(
            "Scheduled task body must be a JSON object.",
        ));
    };
    let prompt = non_empty_string_field(obj, &["prompt"])?
        .ok_or_else(|| ApiError::bad_request("Missing required string `prompt`."))?;
    let name = non_empty_string_field(obj, &["name", "title"])?
        .unwrap_or_else(|| derive_task_name(&prompt));
    let thread_id = non_empty_string_field(obj, &["threadId", "thread_id"])?.map(ThreadId::new);
    let mut project_id = non_empty_string_field(obj, &["projectId", "project_id"])?
        .map(ProjectId::new);
    let cron_expression = match optional_string_field(obj, &["cronExpression", "cronExpr", "cron"])? {
        None | Some(None) => None,
        Some(Some(expr)) => Some(parse_cron_value(&expr)?),
    };
    let run_at = match optional_string_field(obj, &["runAt", "run_at"])? {
        None | Some(None) => None,
        Some(Some(raw)) => Some(parse_run_at_value(&raw)?),
    };
    let enabled = match obj.get("enabled") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return Err(ApiError::bad_request("`enabled` must be a boolean."));
        }
    };
    let thread_strategy = parse_thread_strategy_field(obj)?.unwrap_or_default();
    let model_selection = parse_optional_model_selection_field(obj)?.flatten();
    let runtime_mode = parse_optional_runtime_mode_field(obj)?.flatten();
    let workspace_mode = parse_optional_workspace_mode_field(obj)?.flatten();

    {
        let db = state.db();
        let conn = db.connection();
        if let Some(thread_id) = &thread_id {
            let thread = ProjectionStore::get_thread_shell(conn, thread_id)
                .map_err(storage_err)?
                .ok_or_else(|| ApiError::not_found(format!("Thread {thread_id} not found.")))?;
            let effective_pid = ProjectionStore::resolve_effective_project_id(conn, &thread)
                .map_err(storage_err)?;
            match (&project_id, effective_pid) {
                (Some(explicit), Some(actual)) if explicit != &actual => {
                    return Err(ApiError::bad_request(format!(
                        "Thread {thread_id} does not belong to project {explicit}."
                    )));
                }
                (None, Some(actual)) => project_id = Some(actual),
                _ => {}
            }
        }
        if let Some(project_id) = &project_id {
            let exists = ProjectionStore::get_project_shell(conn, project_id)
                .map_err(storage_err)?
                .is_some();
            if !exists {
                return Err(ApiError::not_found(format!(
                    "Project {project_id} not found."
                )));
            }
        }
    }
    if project_id.is_none() && thread_id.is_none() {
        return Err(ApiError::bad_request(
            "Missing required `projectId` (or `threadId` for a Topic Lead).",
        ));
    }
    if thread_strategy == cgear_contracts::ScheduledThreadStrategy::NewThread
        && project_id.is_none()
    {
        return Err(ApiError::new(
            axum::http::StatusCode::CONFLICT,
            "topic_no_bound_project",
            "Cannot create a `new_thread` scheduled task on a Topic with no bound project. Bind a project first or use `reuse`.",
            false,
        ));
    }

    let now = IsoDateTime::now();
    let next_run_at = run_at.clone().or_else(|| {
        cron_expression
            .as_deref()
            .and_then(|expr| scheduler::next_cron_time(expr, &now))
    });
    let task = ScheduledTaskRecord {
        id: obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("sched_{}", uuid::Uuid::new_v4())),
        project_id,
        thread_id,
        name,
        cron_expression,
        run_at,
        prompt,
        enabled,
        thread_strategy,
        model_selection,
        runtime_mode,
        workspace_mode,
        last_run_at: None,
        next_run_at,
        last_error: None,
        created_at: now.clone(),
        updated_at: now,
    };
    {
        let db = state.db();
        SettingsStore::upsert_scheduled_task(db.connection(), &task).map_err(storage_err)?;
    }
    Ok(Json(task))
}

pub(crate) async fn put_scheduled_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<ScheduledTaskRecord> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(body) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    let Some(obj) = body.as_object() else {
        return Err(ApiError::bad_request(
            "Scheduled task body must be a JSON object.",
        ));
    };
    let mut task = {
        let db = state.db();
        SettingsStore::get_scheduled_task(db.connection(), &id)
            .map_err(storage_err)?
            .ok_or_else(|| ApiError::not_found(format!("Scheduled task {id} not found.")))?
    };
    let now = IsoDateTime::now();
    let mut recompute_next = false;
    if let Some(name) = non_empty_string_field(obj, &["name", "title"])? {
        task.name = name;
    }
    if let Some(prompt) = non_empty_string_field(obj, &["prompt"])? {
        task.prompt = prompt;
    }
    if let Some(project_id) = non_empty_string_field(obj, &["projectId", "project_id"])? {
        let project_id = ProjectId::new(project_id);
        let db = state.db();
        let exists = ProjectionStore::get_project_shell(db.connection(), &project_id)
            .map_err(storage_err)?
            .is_some();
        if !exists {
            return Err(ApiError::not_found(format!(
                "Project {project_id} not found."
            )));
        }
        task.project_id = Some(project_id);
    }
    if let Some(thread_value) = optional_string_field(obj, &["threadId", "thread_id"])? {
        match thread_value {
            None => task.thread_id = None,
            Some(raw) => {
                let thread_id = ThreadId::new(raw);
                let db = state.db();
                let thread = ProjectionStore::get_thread_shell(db.connection(), &thread_id)
                    .map_err(storage_err)?
                    .ok_or_else(|| {
                        ApiError::not_found(format!("Thread {thread_id} not found."))
                    })?;
                let effective_pid =
                    ProjectionStore::resolve_effective_project_id(db.connection(), &thread)
                        .map_err(storage_err)?;
                if task.project_id.is_some() && effective_pid != task.project_id {
                    return Err(ApiError::bad_request(format!(
                        "Thread {thread_id} does not belong to project {:?}.",
                        task.project_id
                    )));
                }
                task.thread_id = Some(thread_id);
            }
        }
    }
    if let Some(cron_value) = optional_string_field(obj, &["cronExpression", "cronExpr", "cron"])? {
        task.cron_expression = match cron_value {
            None => None,
            Some(expr) => Some(parse_cron_value(&expr)?),
        };
        recompute_next = true;
    }
    if let Some(run_at_value) = optional_string_field(obj, &["runAt", "run_at"])? {
        task.run_at = match run_at_value {
            None => None,
            Some(raw) => Some(parse_run_at_value(&raw)?),
        };
        recompute_next = true;
    }
    if let Some(enabled) = obj.get("enabled") {
        task.enabled = enabled
            .as_bool()
            .ok_or_else(|| ApiError::bad_request("`enabled` must be a boolean."))?;
        if task.enabled && task.next_run_at.is_none() {
            recompute_next = true;
        }
    }
    if let Some(strategy) = parse_thread_strategy_field(obj)? {
        task.thread_strategy = strategy;
    }
    if let Some(model_sel) = parse_optional_model_selection_field(obj)? {
        task.model_selection = model_sel;
    }
    if let Some(rt_mode) = parse_optional_runtime_mode_field(obj)? {
        task.runtime_mode = rt_mode;
    }
    if let Some(ws_mode) = parse_optional_workspace_mode_field(obj)? {
        task.workspace_mode = ws_mode;
    }
    if task.thread_strategy == cgear_contracts::ScheduledThreadStrategy::NewThread
        && task.project_id.is_none()
    {
        return Err(ApiError::new(
            axum::http::StatusCode::CONFLICT,
            "topic_no_bound_project",
            "Cannot use `new_thread` strategy on a scheduled task with no bound project. Bind a project first or use `reuse`.",
            false,
        ));
    }
    if recompute_next {
        task.next_run_at = task.run_at.clone().or_else(|| {
            task.cron_expression
                .as_deref()
                .and_then(|expr| scheduler::next_cron_time(expr, &now))
        });
    }
    task.updated_at = now;
    {
        let db = state.db();
        SettingsStore::upsert_scheduled_task(db.connection(), &task).map_err(storage_err)?;
    }
    Ok(Json(task))
}

pub(crate) async fn delete_scheduled_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let db = state.db();
    let deleted =
        SettingsStore::delete_scheduled_task(db.connection(), &id).map_err(storage_err)?;
    if !deleted {
        return Err(ApiError::not_found(format!(
            "Scheduled task {id} not found."
        )));
    }
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn post_run_scheduled_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let outcome = scheduler::run_scheduled_task_now(&state.orchestrator, &id)
        .await
        .map_err(|err| match err {
            SchedulerError::TaskNotFound(message) => {
                ApiError::not_found(format!("Scheduled task {message} not found."))
            }
            SchedulerError::ProjectNotFound(project_id) => {
                ApiError::not_found(format!("Project {project_id} not found."))
            }
            SchedulerError::DispatchRejected(message) => {
                ApiError::bad_request(message)
            }
            SchedulerError::Storage(message) => ApiError::internal(message),
        })?;
    Ok(Json(json!({
        "task": outcome.task,
        "threadId": outcome.thread_id,
        "runId": outcome.run_id,
    })))
}

// --- Sessions & invites ---

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionsQuery {
    #[serde(default)]
    pub include_revoked: bool,
}

pub(crate) async fn get_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<SessionsQuery>,
) -> ApiResult<Vec<AuthorizedSessionInfo>> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    state
        .auth_cache
        .flush_dirty_last_connected(state.orchestrator.db());
    let now = IsoDateTime::now();
    let db = state.db();
    let conn = db.connection();
    let mut stmt = conn
        .prepare(
            "SELECT session_id, device_label, device_os, device_type, scopes_json,
                    max_runtime_mode, issued_at, expires_at, last_connected_at, revoked_at
             FROM auth_sessions ORDER BY issued_at DESC",
        )
        .map_err(|err| ApiError::internal(err.to_string()))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, Option<String>>(9)?,
            ))
        })
        .map_err(|err| ApiError::internal(err.to_string()))?;
    let mut out = Vec::new();
    for row in rows {
        let (
            session_id,
            label,
            device_os,
            device_type,
            scopes_json,
            mode_str,
            issued_at,
            expires_at,
            last_connected_at,
            revoked_at,
        ) = row.map_err(|err| ApiError::internal(err.to_string()))?;
        if !query.include_revoked
            && !is_session_active(revoked_at.as_deref(), expires_at.as_deref(), now.as_str())
        {
            continue;
        }
        let scopes: Vec<AuthScope> = serde_json::from_str(&scopes_json)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let max_runtime_mode = runtime_mode_from_str(&mode_str)
            .ok_or_else(|| ApiError::internal(format!("invalid stored runtime mode: {mode_str}")))?;
        out.push(AuthorizedSessionInfo {
            session_id: SessionId::new(session_id),
            label,
            device_os,
            device_type,
            scopes,
            max_runtime_mode,
            created_at: IsoDateTime::new(issued_at),
            expires_at: expires_at.map(IsoDateTime::new),
            last_seen_at: last_connected_at.map(IsoDateTime::new),
            revoked_at: revoked_at.map(IsoDateTime::new),
        });
    }
    Ok(Json(out))
}

pub(crate) async fn delete_revoked_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let deleted_count = {
        let mut db = state.db();
        purge_revoked_sessions(&mut db).map_err(ApiError::from_auth)?
    };
    if deleted_count > 0 {
        state.auth_cache.clear();
        state.cors_cache.clear();
    }
    Ok(Json(json!({ "deletedCount": deleted_count })))
}

pub(crate) async fn delete_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> ApiResult<Value> {
    let session_id = SessionId::new(session_id);
    // Any session may end itself, so a peer link can be removed without access management.
    let caller = authenticate_request(&state, &headers)?;
    if caller.session_id != session_id {
        require_scope(&caller, AuthScope::AccessWrite).map_err(ApiError::from_auth)?;
    }
    let existed = {
        let db = state.db();
        revoke_session(&db, &session_id).map_err(ApiError::from_auth)?
    };
    if !existed {
        return Err(ApiError::not_found(format!(
            "Session {session_id} not found."
        )));
    }
    state.notify_session_revoked(&session_id);
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn post_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: String,
) -> ApiResult<CreateInviteResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let mode_limit = crate::handoff::parse_optional_mode_limit(&headers)?;
    let ceiling = narrow_runtime_mode(
        state.orchestrator.config().host_max_runtime_mode,
        session.max_runtime_mode,
    );
    let caller_ceiling = mode_limit.map_or(ceiling, |limit| narrow_runtime_mode(ceiling, limit));
    let parsed = parse_json_body(body)?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| ApiError::bad_request("Invite body must be a JSON object."))?;
    let label = match obj.get("label") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => {
            return Err(ApiError::bad_request("`label` must be a string."));
        }
    };
    let ttl_secs = match obj.get("ttlSecs") {
        None | Some(Value::Null) => DEFAULT_INVITE_TTL_SECS,
        Some(value) => value
            .as_u64()
            .ok_or_else(|| ApiError::bad_request("`ttlSecs` must be a non-negative integer."))?,
    };
    if ttl_secs == 0 || ttl_secs > MAX_INVITE_TTL_SECS {
        return Err(ApiError::bad_request(format!(
            "`ttlSecs` must be between 1 and {MAX_INVITE_TTL_SECS} seconds."
        )));
    }
    let requested_mode = match obj.get("maxRuntimeMode") {
        None | Some(Value::Null) => caller_ceiling,
        Some(Value::String(raw)) => runtime_mode_from_str(raw).ok_or_else(|| {
            ApiError::bad_request(format!(
                "Invalid maxRuntimeMode `{raw}`; expected approval-required, auto-accept-edits, auto, or full-access."
            ))
        })?,
        Some(_) => {
            return Err(ApiError::bad_request(
                "`maxRuntimeMode` must be a string.",
            ));
        }
    };
    let max_runtime_mode: RuntimeMode = narrow_runtime_mode(caller_ceiling, requested_mode);
    // Grant only scopes the issuing session holds to prevent privilege escalation.
    let granted_scopes: Vec<AuthScope> = default_scopes()
        .into_iter()
        .filter(|scope| session.has_scope(*scope))
        .collect();
    let invite = {
        let mut db = state.db();
        create_invite(
            &mut db,
            label,
            granted_scopes,
            max_runtime_mode,
            ttl_secs,
        )
        .map_err(ApiError::from_auth)?
    };
    Ok(Json(CreateInviteResponse {
        code: invite.code,
        expires_at: invite.expires_at,
        label: invite.label,
        max_runtime_mode: invite.max_runtime_mode,
        server_public_key: invite.server_public_key,
    }))
}

// --- Provider refresh ---

pub(crate) async fn post_provider_refresh(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<ProviderInstanceDescriptor> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::ProvidersManage)?;
    let instance_id = ProviderInstanceId::new(id.clone());
    let (settings, snapshot_rev) = {
        let db = state.db();
        let settings = SettingsStore::get_server_settings(db.connection()).map_err(storage_err)?;
        let rev = state
            .registry
            .instance_rebuilder()
            .map(|r| r.current_settings_revision())
            .unwrap_or(0);
        (settings, rev)
    };
    let persisted_provider_match = settings.providers.contains_key(instance_id.as_str());
    if let Some(rebuilder) = state.registry.instance_rebuilder()
        && (rebuilder.manages_instance(&instance_id) || persisted_provider_match)
    {
        require_path_admin(&state, &headers, session.max_runtime_mode)?;
        let _ = rebuilder
            .sync_providers_at_revision(&state.registry, &settings, snapshot_rev)
            .await
            .map_err(provider_refresh_err)?;
        if state.registry.get(&instance_id).is_none() {
            return Err(ApiError::not_found(format!(
                "Provider instance {id} not found."
            )));
        }
        let mut descriptor = state
            .registry
            .refresh_instance_with_settings(&instance_id, &settings)
            .await
            .map_err(provider_refresh_err)?;
        provider_config::apply_configured_default_model(&mut descriptor, &settings);
        return Ok(Json(descriptor));
    }
    if state.registry.get(&instance_id).is_none() {
        return Err(ApiError::not_found(format!(
            "Provider instance {id} not found."
        )));
    }
    if provider_config::has_builtin_settings_override(&instance_id, &settings) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "provider_reconfigure_unavailable",
            format!(
                "Provider instance `{id}` has saved path settings, but no launch-config rebuilder is registered on this server; existing instance preserved."
            ),
            false,
        ));
    }
    let mut descriptor = state
        .registry
        .refresh_descriptor(&instance_id)
        .await
        .ok_or_else(|| ApiError::not_found(format!("Provider instance {id} not found.")))?;
    provider_config::apply_configured_default_model(&mut descriptor, &settings);
    Ok(Json(descriptor))
}

// --- Usage summary ---

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageSummaryQuery {
    pub days: Option<u32>,
    pub project_id: Option<String>,
    pub provider_instance_id: Option<String>,
}

pub(crate) async fn get_usage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageSummaryQuery>,
) -> ApiResult<UsageSummaryResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    if query.days == Some(0) {
        return Err(ApiError::bad_request(
            "`days` must be a positive integer.",
        ));
    }
    let project_id = query
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ProjectId::new);
    let provider_instance_id = query
        .provider_instance_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ProviderInstanceId::new);
    let db = state.db();
    let summary = ProjectionStore::query_usage_summary(
        db.connection(),
        query.days,
        project_id.as_ref(),
        provider_instance_id.as_ref(),
    )
    .map_err(storage_err)?;
    Ok(Json(summary))
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TopicUsageSummaryQuery {
    pub days: Option<u32>,
}

pub(crate) async fn get_topic_usage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(topic_id): Path<String>,
    Query(query): Query<TopicUsageSummaryQuery>,
) -> ApiResult<TopicUsageSummaryResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    if query.days == Some(0) {
        return Err(ApiError::bad_request(
            "`days` must be a positive integer.",
        ));
    }
    let tid = TopicId::new(topic_id);
    let db = state.db();
    let summary = ProjectionStore::query_topic_usage_summary(db.connection(), &tid, query.days)
        .map_err(storage_err)?
        .ok_or_else(|| ApiError::not_found(format!("Topic {tid} not found.")))?;
    Ok(Json(summary))
}
