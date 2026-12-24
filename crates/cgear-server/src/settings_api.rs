//! Phase 5 settings, MCP servers, scheduled tasks, sessions, and invite HTTP APIs.

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, AuthorizedSessionInfo, CreateInviteResponse, IsoDateTime, McpServerConfig,
    McpTransport, ModelSelection, ProjectId, ProviderInstanceDescriptor, ProviderInstanceId,
    RuntimeMode, ScheduledTaskRecord, ScheduledThreadStrategy, ServerSettings, SessionId, ThreadId,
    UsageSummaryResponse, WorkspaceMode, narrow_runtime_mode,
};
use cgear_core::effect_worker::ProviderRefreshError;
use cgear_core::{ProjectionStore, SettingsStore};
use serde_json::{Value, json};

use crate::auth::{
    DEFAULT_INVITE_TTL_SECS, MAX_INVITE_TTL_SECS, create_invite, default_scopes, require_scope,
    revoke_session, runtime_mode_from_str,
};
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};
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

fn parse_transport(value: &Value) -> Result<McpTransport, ApiError> {
    serde_json::from_value(value.clone())
        .map_err(|err| ApiError::bad_request(format!("Invalid MCP transport: {err}")))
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

pub(crate) async fn get_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<ServerSettings> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let db = state.db();
    let settings = SettingsStore::get_server_settings(db.connection()).map_err(storage_err)?;
    Ok(Json(settings))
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
    let db = state.db();
    let current = SettingsStore::get_server_settings(db.connection()).map_err(storage_err)?;
    let mut merged = serde_json::to_value(&current).map_err(|err| storage_err(err.into()))?;
    if let Value::Object(map) = &mut merged {
        for (key, value) in obj {
            map.insert(key.clone(), value.clone());
        }
    }
    let mut next: ServerSettings = serde_json::from_value(merged)
        .map_err(|err| ApiError::bad_request(format!("Invalid settings: {err}")))?;
    if (1..1000).contains(&next.automatic_git_fetch_interval) {
        return Err(ApiError::bad_request("Git fetch interval must be zero or at least one second."));
    }
    provider_config::sanitize_server_settings_paths(&mut next).map_err(ApiError::bad_request)?;
    if provider_config::provider_settings_changed(&current, &next) {
        require_scope(&session, AuthScope::ProvidersManage).map_err(ApiError::from_auth)?;
        require_path_admin(&state, &headers, session.max_runtime_mode)?;
    }
    SettingsStore::save_server_settings(db.connection(), &next).map_err(storage_err)?;
    if current.keep_awake_while_agents_work != next.keep_awake_while_agents_work {
        state.keep_awake_notify.notify_one();
    }
    Ok(Json(next))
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
    let name = non_empty_string_field(obj, &["name"])?
        .ok_or_else(|| ApiError::bad_request("Missing required string `name`."))?;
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
        name,
        transport,
        enabled,
        created_at: now.clone(),
        updated_at: now,
    };
    let db = state.db();
    let exists = SettingsStore::list_mcp_servers(db.connection())
        .map_err(storage_err)?
        .iter()
        .any(|existing| existing.id == id);
    if exists {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "conflict",
            format!("MCP server {id} already exists."),
            false,
        ));
    }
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
    let mut config = SettingsStore::list_mcp_servers(db.connection())
        .map_err(storage_err)?
        .into_iter()
        .find(|server| server.id == id)
        .ok_or_else(|| ApiError::not_found(format!("MCP server {id} not found.")))?;
    if let Some(name) = non_empty_string_field(obj, &["name"])? {
        config.name = name;
    }
    if let Some(value) = obj.get("transport") {
        config.transport = parse_transport(value)?;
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
            match &project_id {
                Some(explicit) if explicit != &thread.project_id => {
                    return Err(ApiError::bad_request(format!(
                        "Thread {thread_id} does not belong to project {explicit}."
                    )));
                }
                None => project_id = Some(thread.project_id.clone()),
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
    let project_id =
        project_id.ok_or_else(|| ApiError::bad_request("Missing required `projectId`."))?;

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
        task.project_id = project_id;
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
                if thread.project_id != task.project_id {
                    return Err(ApiError::bad_request(format!(
                        "Thread {thread_id} does not belong to project {}.",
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

pub(crate) async fn get_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<AuthorizedSessionInfo>> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    let db = state.db();
    let conn = db.connection();
    let mut stmt = conn
        .prepare(
            "SELECT session_id, device_label, scopes_json, max_runtime_mode,
                    issued_at, last_connected_at, revoked_at
             FROM auth_sessions ORDER BY issued_at DESC",
        )
        .map_err(|err| ApiError::internal(err.to_string()))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|err| ApiError::internal(err.to_string()))?;
    let mut out = Vec::new();
    for row in rows {
        let (
            session_id,
            label,
            scopes_json,
            mode_str,
            issued_at,
            last_connected_at,
            revoked_at,
        ) = row.map_err(|err| ApiError::internal(err.to_string()))?;
        let scopes: Vec<AuthScope> = serde_json::from_str(&scopes_json)
            .map_err(|err| ApiError::internal(err.to_string()))?;
        let max_runtime_mode = runtime_mode_from_str(&mode_str)
            .ok_or_else(|| ApiError::internal(format!("invalid stored runtime mode: {mode_str}")))?;
        out.push(AuthorizedSessionInfo {
            session_id: SessionId::new(session_id),
            label,
            scopes,
            max_runtime_mode,
            created_at: IsoDateTime::new(issued_at),
            last_seen_at: last_connected_at.map(IsoDateTime::new),
            revoked_at: revoked_at.map(IsoDateTime::new),
        });
    }
    Ok(Json(out))
}

pub(crate) async fn delete_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let session_id = SessionId::new(session_id);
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
    if state.registry.get(&instance_id).is_none() {
        return Err(ApiError::not_found(format!(
            "Provider instance {id} not found."
        )));
    }
    let settings = {
        let db = state.db();
        SettingsStore::get_server_settings(db.connection()).map_err(storage_err)?
    };
    if let Some(rebuilder) = state.registry.instance_rebuilder()
        && rebuilder.manages_instance(&instance_id)
    {
        require_path_admin(&state, &headers, session.max_runtime_mode)?;
        let descriptor = state
            .registry
            .refresh_instance_with_settings(&instance_id, &settings)
            .await
            .map_err(provider_refresh_err)?;
        return Ok(Json(descriptor));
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
    let descriptor = state
        .registry
        .refresh_descriptor(&instance_id)
        .await
        .ok_or_else(|| ApiError::not_found(format!("Provider instance {id} not found.")))?;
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
