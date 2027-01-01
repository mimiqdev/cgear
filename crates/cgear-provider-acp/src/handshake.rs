//! Shared ACP v1 (+ optional `_meta.lody` v1) initialization, capability negotiation,
//! MCP server gating, and subprocess lifecycle helpers.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use cgear_contracts::adapter::{ProviderAdapterError, SessionOpenDisposition};
use cgear_contracts::ids::ProviderInstanceId;
use cgear_contracts::provider::{ProviderCapabilities, ProviderModelInfo};
use cgear_contracts::settings::{McpServerConfig, McpTransport};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tracing::debug;

use crate::attachments::AcpPromptCapabilities;
use crate::capabilities::{LodyCapabilities, acp_capabilities_from_initialize};
use crate::protocol::{
    default_model_catalog, extract_model_catalog, extract_origin_project_path,
    find_mode_config_option_id, find_model_config_option_id, parse_available_modes,
    parse_lody_rate_limits_update, session_id_matches_params,
};
use cgear_acp_rpc::{AcpIncomingEvent, AcpRpcConnection, AcpRpcSpawnOptions, json_str};

pub(crate) const CLIENT_INFO_NAME: &str = "c-gear";
pub(crate) const CLIENT_INFO_VERSION: &str = "0.1.0";
pub(crate) const ACP_PROTOCOL_VERSION: u64 = 1;
pub(crate) const LIST_MODELS_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const CGEAR_MCP_URL_ENV: &str = "CGEAR_MCP_URL";
pub(crate) const CGEAR_MCP_BEARER_TOKEN_ENV: &str = "CGEAR_MCP_BEARER_TOKEN";

/// Negotiated MCP transport capabilities advertised by the ACP agent during `initialize`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AcpMcpCapabilities {
    pub http: bool,
    pub sse: bool,
}

impl AcpMcpCapabilities {
    pub fn from_initialize(response: &Value) -> Self {
        let caps = response.pointer("/agentCapabilities/mcpCapabilities");
        Self {
            http: caps
                .and_then(|c| c.get("http"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            sse: caps
                .and_then(|c| c.get("sse"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }
}

pub(crate) struct InitializedAgent {
    pub conn: Arc<AcpRpcConnection>,
    pub incoming_rx: mpsc::UnboundedReceiver<AcpIncomingEvent>,
    pub capabilities: ProviderCapabilities,
    pub prompt_capabilities: AcpPromptCapabilities,
    pub mcp_capabilities: AcpMcpCapabilities,
    pub lody: LodyCapabilities,
}

pub(crate) struct OpenedSession {
    pub agent: InitializedAgent,
    pub native_session_id: String,
    pub disposition: SessionOpenDisposition,
    pub available_modes: Vec<String>,
    pub current_mode: Option<String>,
    pub config_options: Vec<Value>,
    pub initial_model_id: Option<String>,
    pub replay_rate_limits: Option<Vec<cgear_contracts::adapter::ProviderRateLimitWindow>>,
}

pub(crate) fn initialize_params() -> Value {
    json!({
        "protocolVersion": ACP_PROTOCOL_VERSION,
        "clientCapabilities": {
            "fs": {
                "readTextFile": false,
                "writeTextFile": false,
            },
            "terminal": false,
            "_meta": {
                "lody": {
                    "subagentEvents": {
                        "version": 1,
                    },
                },
            },
        },
        "clientInfo": {
            "name": CLIENT_INFO_NAME,
            "version": CLIENT_INFO_VERSION,
        },
    })
}

fn mode_from_config_options(config_options: &[Value]) -> Option<String> {
    find_mode_config_option_id(config_options).and_then(|id| {
        config_options.iter().find_map(|opt| {
            if json_str(opt, "id") == Some(id.as_str()) {
                json_str(opt, "currentValue")
                    .filter(|s| !s.trim().is_empty())
                    .map(ToOwned::to_owned)
            } else {
                None
            }
        })
    })
}

pub(crate) fn extract_non_empty_session_id(resp: &Value) -> Option<String> {
    json_str(resp, "sessionId")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub(crate) fn validate_initialize_protocol_version(
    init_response: &Value,
) -> Result<(), ProviderAdapterError> {
    let valid = init_response
        .get("protocolVersion")
        .is_some_and(|v| v.is_u64() && v.as_u64() == Some(ACP_PROTOCOL_VERSION));
    if valid {
        Ok(())
    } else {
        Err(ProviderAdapterError::Protocol(format!(
            "unsupported ACP protocolVersion (expected integer {ACP_PROTOCOL_VERSION}, got {:?})",
            init_response.get("protocolVersion")
        )))
    }
}

/// Spawns an ACP subprocess, runs `initialize`, validates `protocolVersion == 1`,
/// parses capabilities, invokes `on_negotiated`, and terminates the subprocess on any error.
pub(crate) async fn initialize_agent<F>(
    options: AcpRpcSpawnOptions,
    timeout: Duration,
    on_negotiated: F,
) -> Result<InitializedAgent, ProviderAdapterError>
where
    F: FnOnce(&ProviderCapabilities, LodyCapabilities),
{
    let (conn, incoming_rx) = AcpRpcConnection::spawn(options)
        .await
        .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
    let conn = Arc::new(conn);

    let init_response = match conn
        .request_with_timeout("initialize", initialize_params(), timeout)
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            conn.terminate().await;
            return Err(ProviderAdapterError::SessionOpenFailed(format!(
                "initialize failed: {err}"
            )));
        }
    };

    if let Err(err) = validate_initialize_protocol_version(&init_response) {
        conn.terminate().await;
        return Err(err);
    }

    let prompt_capabilities = AcpPromptCapabilities::from_initialize(&init_response);
    let mcp_capabilities = AcpMcpCapabilities::from_initialize(&init_response);
    let (capabilities, lody) = acp_capabilities_from_initialize(&init_response);
    on_negotiated(&capabilities, lody);

    Ok(InitializedAgent {
        conn,
        incoming_rx,
        capabilities,
        prompt_capabilities,
        mcp_capabilities,
        lody,
    })
}

/// Runs the shared ACP handshake + probe `session/new` to discover models, always terminating
/// the subprocess before returning.
pub(crate) async fn discover_models<F>(
    options: AcpRpcSpawnOptions,
    probe_cwd: &str,
    default_model: Option<&str>,
    on_negotiated: F,
) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError>
where
    F: FnOnce(&ProviderCapabilities, LodyCapabilities),
{
    let agent = initialize_agent(options, LIST_MODELS_TIMEOUT, on_negotiated).await?;
    let result = agent
        .conn
        .request_with_timeout(
            "session/new",
            json!({
                "cwd": probe_cwd,
                "mcpServers": [],
            }),
            LIST_MODELS_TIMEOUT,
        )
        .await
        .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()));
    agent.conn.terminate().await;

    let session_resp = result?;
    if extract_non_empty_session_id(&session_resp).is_none() {
        return Err(ProviderAdapterError::SessionOpenFailed(
            "session/new response missing sessionId".into(),
        ));
    }
    let catalog = extract_model_catalog(&session_resp, default_model);
    if catalog.is_empty() {
        Ok(default_model_catalog(default_model))
    } else {
        Ok(catalog)
    }
}

pub(crate) struct OpenSessionParams<'a> {
    pub options: AcpRpcSpawnOptions,
    pub timeout: Duration,
    pub instance_id: &'a ProviderInstanceId,
    pub cwd: &'a str,
    pub origin_project_path: Option<&'a str>,
    pub merged_env: &'a BTreeMap<String, String>,
    pub requested_native_id: Option<&'a str>,
    pub is_lead: bool,
    pub extra_mcp_servers: &'a [McpServerConfig],
}

/// Runs the shared ACP handshake, performs `session/load` or `session/new`, drains replay frames
/// on resume, and terminates the subprocess if any step fails.
pub(crate) async fn open_or_load_session<F>(
    params: OpenSessionParams<'_>,
    on_negotiated: F,
) -> Result<OpenedSession, ProviderAdapterError>
where
    F: FnOnce(&ProviderCapabilities, LodyCapabilities),
{
    let mut agent = initialize_agent(params.options, params.timeout, on_negotiated).await?;
    let origin_project_path =
        extract_origin_project_path(params.origin_project_path, params.merged_env);
    let session_meta = if agent.lody.worktree_project {
        build_session_meta(origin_project_path.as_deref())
    } else {
        None
    };
    let mcp_servers = if params.is_lead {
        build_builtin_mcp_servers(params.merged_env, agent.mcp_capabilities)
    } else {
        build_mcp_servers(
            params.merged_env,
            params.extra_mcp_servers,
            agent.mcp_capabilities,
        )
    };

    let (native_session_id, session_response, disposition, load_response_seq) =
        if let Some(requested_id) = params.requested_native_id.filter(|s| !s.trim().is_empty()) {
            if !agent.capabilities.sessions.can_resume_after_restart {
                agent.conn.terminate().await;
                return Err(ProviderAdapterError::SessionOpenFailed(format!(
                    "cannot resume ACP session `{requested_id}`: agent does not support session/load"
                )));
            }
            let mut load_params = json!({
                "sessionId": requested_id,
                "cwd": params.cwd,
                "mcpServers": mcp_servers,
            });
            if let Some(meta) = &session_meta {
                load_params["_meta"] = meta.clone();
            }
            match agent
                .conn
                .request_with_timeout_and_seq("session/load", load_params, params.timeout)
                .await
            {
                Ok((resp, resp_seq)) => {
                    let sid = match resp.get("sessionId") {
                        None | Some(Value::Null) => requested_id.to_owned(),
                        Some(Value::String(s)) if !s.trim().is_empty() => s.trim().to_owned(),
                        Some(_) => {
                            agent.conn.terminate().await;
                            return Err(ProviderAdapterError::SessionOpenFailed(format!(
                                "session/load response returned empty or invalid sessionId for `{requested_id}`"
                            )));
                        }
                    };
                    (sid, resp, SessionOpenDisposition::Resumed, Some(resp_seq))
                }
                Err(err) => {
                    agent.conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "session/load failed for `{requested_id}`: {err}"
                    )));
                }
            }
        } else {
            let mut new_params = json!({
                "cwd": params.cwd,
                "mcpServers": mcp_servers,
            });
            if let Some(meta) = &session_meta {
                new_params["_meta"] = meta.clone();
            }
            match agent
                .conn
                .request_with_timeout("session/new", new_params, params.timeout)
                .await
            {
                Ok(resp) => match extract_non_empty_session_id(&resp) {
                    Some(sid) => (sid, resp, SessionOpenDisposition::Created, None),
                    None => {
                        agent.conn.terminate().await;
                        return Err(ProviderAdapterError::SessionOpenFailed(
                            "session/new response missing sessionId".into(),
                        ));
                    }
                },
                Err(err) => {
                    agent.conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "session/new failed: {err}"
                    )));
                }
            }
        };

    let available_modes = parse_available_modes(&session_response);
    let response_config_options = session_response
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned();
    let response_has_config_options = response_config_options.is_some();
    let mut config_options = response_config_options.unwrap_or_default();
    let mut current_mode = session_response
        .get("modes")
        .and_then(|m| json_str(m, "currentModeId"))
        .map(ToOwned::to_owned);
    let response_has_current_mode = current_mode.is_some()
        || (response_has_config_options && mode_from_config_options(&config_options).is_some());
    let mut replay_rate_limits = None;

    // Drain any replay frames emitted during `session/load` before starting the live event pump
    // so historical chunks never contaminate a subsequent turn. Frames with `seq > load_response_seq`
    // arrived AFTER the `session/load` response on stdout and are authoritative live updates.
    if disposition == SessionOpenDisposition::Resumed {
        let load_seq = load_response_seq.unwrap_or(u64::MAX);
        let mut cancel_replay_reqs = Vec::new();
        while let Ok(ev) = agent.incoming_rx.try_recv() {
            match ev {
                AcpIncomingEvent::Notification {
                    seq,
                    method,
                    params: ev_params,
                } => {
                    if !session_id_matches_params(&native_session_id, &ev_params) {
                        debug!(method, "ignoring replay notification with mismatched sessionId");
                        continue;
                    }
                    let is_live = seq > load_seq;
                    if method == "session/update"
                        && let Some(update) = ev_params.get("update")
                    {
                        match json_str(update, "sessionUpdate") {
                            Some("config_option_update") => {
                                if (is_live || !response_has_config_options)
                                    && let Some(opts) =
                                        update.get("configOptions").and_then(Value::as_array)
                                {
                                    config_options = opts.clone();
                                    if is_live
                                        && let Some(mode_id) =
                                            mode_from_config_options(&config_options)
                                    {
                                        current_mode = Some(mode_id);
                                    }
                                }
                            }
                            Some("current_mode_update") => {
                                if (is_live || !response_has_current_mode)
                                    && let Some(mode_id) = json_str(update, "currentModeId")
                                {
                                    current_mode = Some(mode_id.to_owned());
                                }
                            }
                            _ => {}
                        }
                    } else if method == "_lody/rate_limits/update"
                        && agent.lody.rate_limits
                        && let Some((windows, _)) =
                            parse_lody_rate_limits_update(params.instance_id.clone(), &ev_params)
                    {
                        replay_rate_limits = Some(windows);
                    }
                }
                AcpIncomingEvent::Request {
                    id,
                    method,
                    params: req_params,
                    ..
                } => {
                    if method == "session/request_permission" {
                        let _ = &req_params;
                        cancel_replay_reqs.push(id);
                    }
                }
            }
        }
        for id in cancel_replay_reqs {
            let _ = agent
                .conn
                .respond(id, json!({ "outcome": { "outcome": "cancelled" } }))
                .await;
        }
    }

    if current_mode.is_none() {
        current_mode = mode_from_config_options(&config_options);
    }

    let initial_model_id = find_model_config_option_id(&config_options)
        .and_then(|id| {
            config_options.iter().find_map(|opt| {
                if json_str(opt, "id") == Some(id.as_str()) {
                    json_str(opt, "currentValue").map(ToOwned::to_owned)
                } else {
                    None
                }
            })
        })
        .or_else(|| {
            session_response
                .get("models")
                .and_then(|m| json_str(m, "currentModelId"))
                .map(ToOwned::to_owned)
        });

    Ok(OpenedSession {
        agent,
        native_session_id,
        disposition,
        available_modes,
        current_mode,
        config_options,
        initial_model_id,
        replay_rate_limits,
    })
}

/// Runs the shared ACP handshake, verifies `_meta.lody.forkAtTurn` v1, attaches negotiated
/// `_meta.lody.worktreeProject` metadata, invokes `session/fork`, and always terminates the
/// subprocess before returning.
pub(crate) async fn fork_with_fresh_connection<F>(
    options: AcpRpcSpawnOptions,
    timeout: Duration,
    mut fork_params: Value,
    origin_project_path: Option<&str>,
    merged_env: &BTreeMap<String, String>,
    on_negotiated: F,
) -> Result<String, ProviderAdapterError>
where
    F: FnOnce(&ProviderCapabilities, LodyCapabilities),
{
    let agent = initialize_agent(options, timeout, on_negotiated).await?;
    let result = async {
        if !agent.lody.fork_at_turn {
            return Err(ProviderAdapterError::Unsupported(
                "ACP agent did not negotiate _meta.lody.forkAtTurn v1".into(),
            ));
        }
        if agent.lody.worktree_project {
            let origin = extract_origin_project_path(origin_project_path, merged_env);
            if let Some(wp_meta) = build_session_meta(origin.as_deref())
                && let Some(wp) = wp_meta.pointer("/lody/worktreeProject").cloned()
                && let Some(params_obj) = fork_params.as_object_mut()
            {
                let meta_entry = params_obj.entry("_meta").or_insert_with(|| json!({}));
                if let Some(meta_obj) = meta_entry.as_object_mut() {
                    let lody_entry = meta_obj.entry("lody").or_insert_with(|| json!({}));
                    if let Some(lody_obj) = lody_entry.as_object_mut() {
                        lody_obj.insert("worktreeProject".to_owned(), wp);
                    }
                }
            }
        }
        let resp = agent
            .conn
            .request_with_timeout("session/fork", fork_params, timeout)
            .await
            .map_err(|err| ProviderAdapterError::Protocol(format!("session/fork failed: {err}")))?;
        extract_non_empty_session_id(&resp).ok_or_else(|| {
            ProviderAdapterError::Protocol("session/fork response missing sessionId".into())
        })
    }
    .await;
    agent.conn.terminate().await;
    result
}

pub(crate) fn build_builtin_mcp_servers(
    env: &BTreeMap<String, String>,
    mcp_caps: AcpMcpCapabilities,
) -> Vec<Value> {
    if !mcp_caps.http {
        return Vec::new();
    }
    let url = env
        .get(CGEAR_MCP_URL_ENV)
        .map(String::as_str)
        .filter(|s| !s.is_empty());
    let token = env
        .get(CGEAR_MCP_BEARER_TOKEN_ENV)
        .map(String::as_str)
        .filter(|s| !s.is_empty());

    match (url, token) {
        (Some(url), Some(token)) => vec![json!({
            "type": "http",
            "name": "cgear",
            "url": url,
            "headers": [
                {
                    "name": "Authorization",
                    "value": format!("Bearer {token}"),
                }
            ],
        })],
        _ => Vec::new(),
    }
}

pub(crate) fn build_mcp_servers(
    env: &BTreeMap<String, String>,
    extra_servers: &[McpServerConfig],
    mcp_caps: AcpMcpCapabilities,
) -> Vec<Value> {
    let mut servers = build_builtin_mcp_servers(env, mcp_caps);
    for server in extra_servers {
        if !server.enabled {
            continue;
        }
        let name = server.name.trim();
        if name.is_empty() {
            continue;
        }
        let entry = match &server.transport {
            McpTransport::Http { url, headers } => {
                if !mcp_caps.http {
                    debug!(
                        server = name,
                        "omitting HTTP MCP server because agent did not negotiate mcpCapabilities.http"
                    );
                    continue;
                }
                let header_entries: Vec<Value> = headers
                    .iter()
                    .map(|(key, value)| json!({ "name": key, "value": value }))
                    .collect();
                json!({
                    "type": "http",
                    "name": name,
                    "url": url,
                    "headers": header_entries,
                })
            }
            McpTransport::Stdio { command, args, env } => {
                let env_entries: Vec<Value> = env
                    .iter()
                    .map(|(key, value)| json!({ "name": key, "value": value }))
                    .collect();
                json!({
                    "name": name,
                    "command": command,
                    "args": args,
                    "env": env_entries,
                })
            }
        };
        servers.push(entry);
    }
    servers
}

pub(crate) fn build_session_meta(origin_project_path: Option<&str>) -> Option<Value> {
    let path = origin_project_path
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains('\0') && std::path::Path::new(s).is_absolute())?;
    Some(json!({
        "lody": {
            "worktreeProject": {
                "version": 1,
                "originProjectPath": path,
            }
        }
    }))
}
