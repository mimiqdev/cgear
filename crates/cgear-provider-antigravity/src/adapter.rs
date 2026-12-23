use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::adapter::{
    ProviderAdapter, ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderStartTurnInput,
    ProviderSteerTurnInput,
};
use cgear_contracts::ids::{
    IsoDateTime, ProviderInstanceId, RequestId, RunId, SessionId, ThreadId, TurnItemId,
};
use cgear_contracts::orchestration::{
    ApprovalDecision, ChatAttachment, RuntimeRequestKind, TokenUsage, ToolCallStatus,
};
use cgear_contracts::settings::{McpServerConfig, McpTransport};
use cgear_contracts::permissions::RuntimeMode;
use cgear_contracts::provider::{
    ModelSelection, ProviderCapabilities, ProviderDriverKind, ProviderModelInfo,
    ProviderOptionValue, ProviderStatus,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, oneshot};
use tracing::debug;

use crate::models::{
    ANTIGRAVITY_DEFAULT_MODEL, CGEAR_MCP_BEARER_TOKEN_ENV, CGEAR_MCP_URL_ENV,
    PermissionDisposition, antigravity_capabilities, antigravity_permission_disposition,
    antigravity_permission_mode, antigravity_session_mode, default_model_catalog,
    extract_model_catalog, extract_user_input_question, find_mode_config_option_id,
    find_model_config_option_id, find_thinking_config_option, is_antigravity_user_input_request,
    option_id_for_kind, parse_available_modes, permission_response_for_decision,
    user_input_response_for_answers,
};
use crate::rpc::{
    AcpIncomingEvent, AcpRpcConnection, AcpRpcError, DEFAULT_REQUEST_TIMEOUT,
    build_antigravity_acp_spawn_options, json_i32, json_str,
};
use crate::status::probe_status;

const CLIENT_INFO_NAME: &str = "c-gear";
const CLIENT_INFO_VERSION: &str = "0.1.0";
const ACP_PROTOCOL_VERSION: u64 = 1;
const LIST_MODELS_TIMEOUT: Duration = Duration::from_secs(15);

fn clean_base64_payload(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("data:")
        && let Some((_, payload)) = rest.split_once(";base64,")
    {
        return payload.trim();
    }
    trimmed
}

fn append_attachment_note(text: &mut String, name: &str, path: &str) {
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str("[Attached file: ");
    text.push_str(name);
    text.push_str(" (");
    text.push_str(path);
    text.push_str(")]");
}

fn build_antigravity_prompt_blocks(text: &str, attachments: &[ChatAttachment]) -> Vec<Value> {
    let mut prompt_text = text.to_owned();
    let mut images = Vec::new();
    for attachment in attachments {
        if attachment.mime_type.starts_with("image/") {
            if let Some(raw) = attachment.data_base64.as_deref() {
                images.push(json!({
                    "type": "image",
                    "data": clean_base64_payload(raw),
                    "mimeType": attachment.mime_type,
                }));
            }
        } else if let Some(path) = attachment.file_path.as_deref() {
            append_attachment_note(&mut prompt_text, &attachment.name, path);
        }
    }
    let mut prompt = vec![json!({
        "type": "text",
        "text": prompt_text,
    })];
    prompt.extend(images);
    prompt
}

#[derive(Debug, Clone)]
pub struct AntigravityAdapterConfig {
    pub instance_id: ProviderInstanceId,
    pub binary_path: String,
    pub gemini_dir: Option<PathBuf>,
    pub log_file: Option<PathBuf>,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub request_timeout: Duration,
}

impl AntigravityAdapterConfig {
    pub fn new(instance_id: ProviderInstanceId) -> Self {
        Self {
            instance_id,
            binary_path: "agy".to_owned(),
            gemini_dir: None,
            log_file: None,
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
        }
    }

    pub fn with_binary_path(mut self, binary_path: impl Into<String>) -> Self {
        self.binary_path = binary_path.into();
        self
    }

    pub fn with_gemini_dir(mut self, gemini_dir: impl Into<PathBuf>) -> Self {
        self.gemini_dir = Some(gemini_dir.into());
        self
    }

    pub fn with_log_file(mut self, log_file: impl Into<PathBuf>) -> Self {
        self.log_file = Some(log_file.into());
        self
    }

    pub fn with_extra_args(mut self, args: Vec<String>) -> Self {
        self.extra_args = args;
        self
    }

    pub fn with_env(mut self, env: BTreeMap<String, String>) -> Self {
        self.env = env;
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }
}

struct OpenToolCall {
    item_id: TurnItemId,
    kind: String,
    tool_name: String,
    input: Value,
    output: Option<Value>,
    exit_code: Option<i32>,
}

struct PendingPermissionRequest {
    native_id: Value,
    tool_call_id: String,
    is_user_input: bool,
    options: Vec<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamKind {
    Message,
    Reasoning,
}

struct ActiveTurnState {
    thread_id: ThreadId,
    run_id: RunId,
    interrupted: bool,
    current_stream: Option<(StreamKind, TurnItemId)>,
    plan_item_id: Option<TurnItemId>,
    open_tools: HashMap<String, OpenToolCall>,
    usage: Option<TokenUsage>,
}

impl ActiveTurnState {
    fn new(thread_id: ThreadId, run_id: RunId) -> Self {
        Self {
            thread_id,
            run_id,
            interrupted: false,
            current_stream: None,
            plan_item_id: None,
            open_tools: HashMap::new(),
            usage: None,
        }
    }

    fn stream_item_id(&mut self, kind: StreamKind) -> TurnItemId {
        if let Some((current, id)) = &self.current_stream
            && *current == kind
        {
            return id.clone();
        }
        let id = TurnItemId::generate();
        self.current_stream = Some((kind, id.clone()));
        id
    }

    fn break_stream(&mut self) {
        self.current_stream = None;
    }
}

struct SessionState {
    session_id: SessionId,
    thread_id: ThreadId,
    native_session_id: String,
    runtime_mode: RuntimeMode,
    available_modes: Vec<String>,
    current_mode: Option<String>,
    config_options: Vec<Value>,
    applied_model: Option<String>,
    applied_thought_level: Option<String>,
    pending_developer_instructions: Option<String>,
    active_turn: Option<ActiveTurnState>,
    pending_requests: HashMap<RequestId, PendingPermissionRequest>,
    closed_emitted: bool,
}

struct AcpSessionHandle {
    conn: Arc<AcpRpcConnection>,
    state: Arc<Mutex<SessionState>>,
    events: mpsc::UnboundedSender<ProviderEvent>,
    flush_tx: mpsc::UnboundedSender<oneshot::Sender<()>>,
}

impl AcpSessionHandle {
    /// Ensures all ACP notifications received before a prompt response have been processed
    /// by the event pump task before settling the turn.
    async fn flush_event_pump(&self) {
        let (tx, rx) = oneshot::channel();
        if self.flush_tx.send(tx).is_ok() {
            let _ = rx.await;
        }
    }

    async fn settle_active_turn(
        &self,
        expected_run_id: Option<&RunId>,
        failure: Option<String>,
        code: Option<String>,
        cancel_pending_on_wire: bool,
    ) {
        let (to_emit, cancel_ids) = {
            let mut st = self.state.lock().await;
            let matches = match (&st.active_turn, expected_run_id) {
                (Some(turn), Some(run_id)) => &turn.run_id == run_id,
                (Some(_), None) => true,
                (None, _) => false,
            };
            if !matches {
                return;
            }
            let Some(mut turn) = st.active_turn.take() else {
                return;
            };
            let now = IsoDateTime::now();
            let interrupted = turn.interrupted;
            let tool_status = if interrupted {
                ToolCallStatus::Cancelled
            } else if failure.is_some() {
                ToolCallStatus::Failed
            } else {
                ToolCallStatus::Completed
            };

            let mut out = Vec::new();
            for (_, open) in turn.open_tools.drain() {
                out.push(ProviderEvent::ToolCallCompleted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id: open.item_id,
                    output: open.output,
                    exit_code: open.exit_code,
                    status: tool_status,
                    completed_at: now.clone(),
                });
            }

            if let Some(plan_id) = turn.plan_item_id.take() {
                out.push(ProviderEvent::ToolCallCompleted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id: plan_id,
                    output: None,
                    exit_code: None,
                    status: tool_status,
                    completed_at: now.clone(),
                });
            }

            let cancel_ids: Vec<Value> = st
                .pending_requests
                .drain()
                .map(|(_, req)| req.native_id)
                .collect();

            if let Some(message) = failure
                && !interrupted
            {
                out.push(ProviderEvent::TurnFailed {
                    thread_id: turn.thread_id,
                    run_id: turn.run_id,
                    native_turn_id: None,
                    message,
                    code,
                    retryable: false,
                    failed_at: now,
                });
            } else {
                out.push(ProviderEvent::TurnSettled {
                    thread_id: turn.thread_id,
                    run_id: turn.run_id,
                    native_turn_id: None,
                    summary: if interrupted {
                        Some("Interrupted".to_owned())
                    } else {
                        None
                    },
                    usage: turn.usage.take(),
                    completed_at: now,
                });
            }

            (out, cancel_ids)
        };

        if cancel_pending_on_wire {
            for native_id in cancel_ids {
                let _ = self
                    .conn
                    .respond(native_id, json!({ "outcome": { "outcome": "cancelled" } }))
                    .await;
            }
        }

        for event in to_emit {
            let _ = self.events.send(event);
        }
    }

    async fn emit_session_closed_once(&self, reason: Option<String>) {
        let event = {
            let mut st = self.state.lock().await;
            if st.closed_emitted {
                return;
            }
            st.closed_emitted = true;
            ProviderEvent::SessionClosed {
                session_id: st.session_id.clone(),
                thread_id: st.thread_id.clone(),
                reason,
                closed_at: IsoDateTime::now(),
            }
        };
        let _ = self.events.send(event);
    }
}

pub struct AntigravityProviderAdapter {
    config: AntigravityAdapterConfig,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>,
}

impl AntigravityProviderAdapter {
    pub fn new(config: AntigravityAdapterConfig) -> Self {
        Self {
            config,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn config(&self) -> &AntigravityAdapterConfig {
        &self.config
    }

    pub async fn probe_status(&self) -> ProviderStatus {
        probe_status(&self.config.binary_path, &self.config.env).await
    }

    async fn get_session(&self, session_id: &SessionId) -> Result<Arc<AcpSessionHandle>, ProviderAdapterError> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                ProviderAdapterError::SessionClosed(format!(
                    "Antigravity session `{session_id}` is not open"
                ))
            })
    }

    fn merged_env(&self, extra: &BTreeMap<String, String>) -> BTreeMap<String, String> {
        let mut env = self.config.env.clone();
        for (k, v) in extra {
            env.insert(k.clone(), v.clone());
        }
        env
    }

    async fn apply_mode(
        &self,
        handle: &Arc<AcpSessionHandle>,
        runtime_mode: RuntimeMode,
    ) -> Result<(), ProviderAdapterError> {
        let (native_session_id, available_modes, current_mode, mode_config_id) = {
            let st = handle.state.lock().await;
            (
                st.native_session_id.clone(),
                st.available_modes.clone(),
                st.current_mode.clone(),
                find_mode_config_option_id(&st.config_options),
            )
        };

        let logical = antigravity_permission_mode(runtime_mode);
        let target = antigravity_session_mode(logical, &available_modes);

        if current_mode.as_deref() == Some(target.as_str()) {
            handle.state.lock().await.runtime_mode = runtime_mode;
            return Ok(());
        }

        // Only call set_mode / set_config_option if the server advertised modes (or if using default).
        let response = if let Some(config_id) = mode_config_id {
            handle
                .conn
                .request_with_timeout(
                    "session/set_config_option",
                    json!({
                        "sessionId": native_session_id,
                        "configId": config_id,
                        "value": target,
                    }),
                    self.config.request_timeout,
                )
                .await
        } else if !available_modes.is_empty() || target != "default" {
            handle
                .conn
                .request_with_timeout(
                    "session/set_mode",
                    json!({
                        "sessionId": native_session_id,
                        "modeId": target,
                    }),
                    self.config.request_timeout,
                )
                .await
        } else {
            handle.state.lock().await.runtime_mode = runtime_mode;
            return Ok(());
        };

        match response {
            Ok(resp) => {
                let mut st = handle.state.lock().await;
                st.runtime_mode = runtime_mode;
                st.current_mode = Some(target);
                if let Some(opts) = resp.get("configOptions").and_then(Value::as_array) {
                    st.config_options = opts.clone();
                }
                Ok(())
            }
            Err(err) => Err(ProviderAdapterError::SessionOpenFailed(format!(
                "failed to set session mode `{target}`: {err}"
            ))),
        }
    }

    async fn apply_model_selection(
        &self,
        handle: &Arc<AcpSessionHandle>,
        selection: &ModelSelection,
    ) -> Result<(), ProviderAdapterError> {
        let (native_session_id, model_config_id, thinking_config_id, applied_model, applied_thought) = {
            let st = handle.state.lock().await;
            (
                st.native_session_id.clone(),
                find_model_config_option_id(&st.config_options),
                find_thinking_config_option(&st.config_options).map(|(id, _)| id),
                st.applied_model.clone(),
                st.applied_thought_level.clone(),
            )
        };

        let raw_model = selection.model.trim();
        let explicit_model = !raw_model.is_empty()
            && raw_model != ANTIGRAVITY_DEFAULT_MODEL
            && raw_model != "default";

        if explicit_model && applied_model.as_deref() != Some(raw_model) {
            let result = if let Some(config_id) = model_config_id {
                handle
                    .conn
                    .request_with_timeout(
                        "session/set_config_option",
                        json!({
                            "sessionId": native_session_id,
                            "configId": config_id,
                            "value": raw_model,
                        }),
                        self.config.request_timeout,
                    )
                    .await
            } else {
                handle
                    .conn
                    .request_with_timeout(
                        "session/set_model",
                        json!({
                            "sessionId": native_session_id,
                            "modelId": raw_model,
                        }),
                        self.config.request_timeout,
                    )
                    .await
            };

            match result {
                Ok(resp) => {
                    let mut st = handle.state.lock().await;
                    st.applied_model = Some(raw_model.to_owned());
                    if let Some(opts) = resp.get("configOptions").and_then(Value::as_array) {
                        st.config_options = opts.clone();
                    }
                }
                Err(err) => {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "failed to select Antigravity model `{raw_model}`: {err}"
                    )));
                }
            }
        }

        let requested_thought = selection.options.iter().find_map(|opt| {
            if opt.id == "thought_level" || opt.id == "thinking" {
                match &opt.value {
                    ProviderOptionValue::String(s) if !s.trim().is_empty() => {
                        Some(s.trim().to_owned())
                    }
                    _ => None,
                }
            } else {
                None
            }
        });

        if let Some(level) = requested_thought
            && applied_thought.as_deref() != Some(level.as_str())
        {
            let config_id = thinking_config_id.unwrap_or_else(|| "thought_level".to_owned());
            let resp = handle
                .conn
                .request_with_timeout(
                    "session/set_config_option",
                    json!({
                        "sessionId": native_session_id,
                        "configId": config_id,
                        "value": level,
                    }),
                    self.config.request_timeout,
                )
                .await;

            match resp {
                Ok(value) => {
                    let mut st = handle.state.lock().await;
                    st.applied_thought_level = Some(level);
                    if let Some(opts) = value.get("configOptions").and_then(Value::as_array) {
                        st.config_options = opts.clone();
                    }
                }
                Err(err) => {
                    debug!(error = %err, "ignoring unsupported thought_level config option");
                }
            }
        }

        Ok(())
    }
}

fn build_mcp_servers(
    env: &BTreeMap<String, String>,
    extra_servers: &[McpServerConfig],
) -> Vec<Value> {
    let mut servers = build_builtin_mcp_servers(env);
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

fn build_builtin_mcp_servers(env: &BTreeMap<String, String>) -> Vec<Value> {
    let url = env.get(CGEAR_MCP_URL_ENV).map(String::as_str).filter(|s| !s.is_empty());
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

fn initialize_params() -> Value {
    json!({
        "protocolVersion": ACP_PROTOCOL_VERSION,
        "clientCapabilities": {
            "fs": {
                "readTextFile": false,
                "writeTextFile": false,
            },
            "terminal": false,
        },
        "clientInfo": {
            "name": CLIENT_INFO_NAME,
            "version": CLIENT_INFO_VERSION,
        },
    })
}

#[async_trait]
impl ProviderAdapter for AntigravityProviderAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.config.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Antigravity
    }

    fn capabilities(&self) -> ProviderCapabilities {
        antigravity_capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        let probe_cwd = std::env::temp_dir();
        let options = build_antigravity_acp_spawn_options(
            &self.config.binary_path,
            self.config.gemini_dir.as_ref(),
            self.config.log_file.as_ref(),
            &self.config.extra_args,
            Some(probe_cwd.clone()),
            &self.config.env,
        );

        let Ok((conn, _incoming_rx)) = AcpRpcConnection::spawn(options).await else {
            return Ok(default_model_catalog());
        };

        let result = async {
            conn.request_with_timeout("initialize", initialize_params(), LIST_MODELS_TIMEOUT)
                .await?;
            let session_resp = conn
                .request_with_timeout(
                    "session/new",
                    json!({
                        "cwd": probe_cwd.to_string_lossy(),
                        "mcpServers": [],
                    }),
                    LIST_MODELS_TIMEOUT,
                )
                .await?;
            Ok::<Value, AcpRpcError>(session_resp)
        }
        .await;

        conn.terminate().await;

        match result {
            Ok(session_resp) => {
                let catalog = extract_model_catalog(&session_resp);
                if catalog.is_empty() {
                    Ok(default_model_catalog())
                } else {
                    Ok(catalog)
                }
            }
            Err(err) => {
                debug!(error = %err, "falling back to default Antigravity model catalog");
                Ok(default_model_catalog())
            }
        }
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        let merged_env = self.merged_env(&input.runtime_policy.env);
        let cwd_str = input
            .runtime_policy
            .cwd
            .clone()
            .unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| ".".to_owned())
            });

        let options = build_antigravity_acp_spawn_options(
            &self.config.binary_path,
            self.config.gemini_dir.as_ref(),
            self.config.log_file.as_ref(),
            &self.config.extra_args,
            Some(PathBuf::from(&cwd_str)),
            &merged_env,
        );

        let (conn, incoming_rx) = AcpRpcConnection::spawn(options)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
        let conn = Arc::new(conn);

        if let Err(err) = conn
            .request_with_timeout("initialize", initialize_params(), self.config.request_timeout)
            .await
        {
            conn.terminate().await;
            return Err(ProviderAdapterError::SessionOpenFailed(format!(
                "initialize failed: {err}"
            )));
        }

        let mcp_servers = build_mcp_servers(&merged_env, &input.extra_mcp_servers);

        let (native_session_id, session_response, is_fresh_session) = if let Some(requested_id) =
            input.native_thread_id.as_deref().filter(|s| !s.trim().is_empty())
        {
            match conn
                .request_with_timeout(
                    "session/load",
                    json!({
                        "sessionId": requested_id,
                        "cwd": cwd_str,
                        "mcpServers": mcp_servers,
                    }),
                    self.config.request_timeout,
                )
                .await
            {
                Ok(resp) => {
                    let sid = json_str(&resp, "sessionId")
                        .unwrap_or(requested_id)
                        .to_owned();
                    (sid, resp, false)
                }
                Err(err) => {
                    debug!(
                        session_id = requested_id,
                        error = %err,
                        "session/load failed; falling back to session/new"
                    );
                    match conn
                        .request_with_timeout(
                            "session/new",
                            json!({
                                "cwd": cwd_str,
                                "mcpServers": mcp_servers,
                            }),
                            self.config.request_timeout,
                        )
                        .await
                    {
                        Ok(resp) => {
                            let sid = json_str(&resp, "sessionId").map(ToOwned::to_owned).ok_or_else(
                                || {
                                    ProviderAdapterError::SessionOpenFailed(
                                        "session/new response missing sessionId".into(),
                                    )
                                },
                            );
                            match sid {
                                Ok(sid) => (sid, resp, true),
                                Err(e) => {
                                    conn.terminate().await;
                                    return Err(e);
                                }
                            }
                        }
                        Err(new_err) => {
                            conn.terminate().await;
                            return Err(ProviderAdapterError::SessionOpenFailed(format!(
                                "session/new failed: {new_err}"
                            )));
                        }
                    }
                }
            }
        } else {
            match conn
                .request_with_timeout(
                    "session/new",
                    json!({
                        "cwd": cwd_str,
                        "mcpServers": mcp_servers,
                    }),
                    self.config.request_timeout,
                )
                .await
            {
                Ok(resp) => {
                    let sid = json_str(&resp, "sessionId")
                        .map(ToOwned::to_owned)
                        .ok_or_else(|| {
                            ProviderAdapterError::SessionOpenFailed(
                                "session/new response missing sessionId".into(),
                            )
                        });
                    match sid {
                        Ok(sid) => (sid, resp, true),
                        Err(e) => {
                            conn.terminate().await;
                            return Err(e);
                        }
                    }
                }
                Err(err) => {
                    conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "session/new failed: {err}"
                    )));
                }
            }
        };

        let available_modes = parse_available_modes(&session_response);
        let current_mode = session_response
            .get("modes")
            .and_then(|m| json_str(m, "currentModeId"))
            .map(ToOwned::to_owned);
        let config_options = session_response
            .get("configOptions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let pending_developer_instructions = if is_fresh_session {
            input
                .developer_instructions
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        } else {
            None
        };

        let (flush_tx, flush_rx) = mpsc::unbounded_channel();
        let state = Arc::new(Mutex::new(SessionState {
            session_id: input.session_id.clone(),
            thread_id: input.thread_id.clone(),
            native_session_id: native_session_id.clone(),
            runtime_mode: input.runtime_policy.runtime_mode,
            available_modes,
            current_mode,
            config_options,
            applied_model: None,
            applied_thought_level: None,
            pending_developer_instructions,
            active_turn: None,
            pending_requests: HashMap::new(),
            closed_emitted: false,
        }));

        let handle = Arc::new(AcpSessionHandle {
            conn: Arc::clone(&conn),
            state,
            events,
            flush_tx,
        });

        let pump_handle = Arc::clone(&handle);
        tokio::spawn(async move {
            run_event_pump(pump_handle, incoming_rx, flush_rx).await;
        });

        if let Err(err) = self
            .apply_mode(&handle, input.runtime_policy.runtime_mode)
            .await
        {
            conn.terminate().await;
            return Err(err);
        }

        let previous = self
            .sessions
            .lock()
            .await
            .insert(input.session_id, Arc::clone(&handle));
        if let Some(prev) = previous {
            prev.conn.terminate().await;
        }

        Ok(native_session_id)
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;

        {
            let st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a turn is already active on this Antigravity session".into(),
                ));
            }
        }

        self.apply_mode(&handle, input.runtime_policy.runtime_mode)
            .await
            .map_err(|err| ProviderAdapterError::TurnStartFailed(err.to_string()))?;

        self.apply_model_selection(&handle, &input.model_selection)
            .await?;

        let (native_session_id, pending_instructions) = {
            let mut st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a turn is already active on this Antigravity session".into(),
                ));
            }
            st.active_turn = Some(ActiveTurnState::new(
                input.thread_id.clone(),
                input.run_id.clone(),
            ));
            (
                st.native_session_id.clone(),
                st.pending_developer_instructions.take(),
            )
        };

        let _ = handle.events.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        });

        let effective_text = match pending_instructions {
            Some(instructions) if instructions.starts_with("<cgear_instructions>") => {
                format!("{instructions}\n\n{}", input.message.text)
            }
            Some(instructions) => {
                format!("<cgear_instructions>\n{instructions}\n</cgear_instructions>\n\n{}", input.message.text)
            }
            None => input.message.text.clone(),
        };
        let prompt_blocks =
            build_antigravity_prompt_blocks(&effective_text, &input.attachments);
        let prompt_params = json!({
            "sessionId": native_session_id,
            "prompt": prompt_blocks,
        });

        let run_id = input.run_id;
        let prompt_handle = Arc::clone(&handle);
        tokio::spawn(async move {
            let result = prompt_handle
                .conn
                .request_unbounded("session/prompt", prompt_params)
                .await;

            // Drain all notifications that arrived before the prompt response.
            prompt_handle.flush_event_pump().await;

            match result {
                Ok(resp) => {
                    let stop_reason = json_str(&resp, "stopReason").unwrap_or("end_turn");
                    {
                        let mut st = prompt_handle.state.lock().await;
                        if let Some(turn) = st.active_turn.as_mut() {
                            if stop_reason == "cancelled" {
                                turn.interrupted = true;
                            }
                            if let Some(usage) = parse_antigravity_usage(&resp) {
                                turn.usage = Some(usage);
                            }
                        }
                    }
                    prompt_handle
                        .settle_active_turn(Some(&run_id), None, None, true)
                        .await;
                }
                Err(err) => {
                    let code = match &err {
                        AcpRpcError::Remote { code, .. } => code.map(|c| c.to_string()),
                        _ => None,
                    };
                    prompt_handle
                        .settle_active_turn(Some(&run_id), Some(err.to_string()), code, true)
                        .await;
                }
            }
        });

        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Err(ProviderAdapterError::SteerUnsupported(
            "Antigravity ACP adapter does not support active-run steering".into(),
        ))
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let (native_session_id, cancel_ids) = {
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut()
                && turn.run_id == input.run_id
            {
                turn.interrupted = true;
            }
            let cancel_ids: Vec<Value> = st
                .pending_requests
                .drain()
                .map(|(_, req)| req.native_id)
                .collect();
            (st.native_session_id.clone(), cancel_ids)
        };

        for native_id in cancel_ids {
            let _ = handle
                .conn
                .respond(native_id, json!({ "outcome": { "outcome": "cancelled" } }))
                .await;
        }

        handle
            .conn
            .notify(
                "session/cancel",
                json!({
                    "sessionId": native_session_id,
                }),
            )
            .await
            .map_err(|err| ProviderAdapterError::InterruptFailed(err.to_string()))
    }

    async fn respond_to_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let pending = handle
            .state
            .lock()
            .await
            .pending_requests
            .remove(&input.request_id)
            .ok_or_else(|| {
                ProviderAdapterError::RequestResponseFailed(format!(
                    "no pending request `{}` found for session `{}`",
                    input.request_id, input.session_id
                ))
            })?;

        let response_body = if pending.is_user_input {
            user_input_response_for_answers(
                &pending.tool_call_id,
                &pending.options,
                input.answers.as_ref(),
            )
        } else {
            let decision = input.decision.unwrap_or(ApprovalDecision::Cancel);
            permission_response_for_decision(&pending.options, decision)
        };

        handle
            .conn
            .respond(pending.native_id, response_body)
            .await
            .map_err(|err| ProviderAdapterError::RequestResponseFailed(err.to_string()))
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        let handle = self.sessions.lock().await.remove(session_id);
        let Some(handle) = handle else {
            return Ok(());
        };

        handle
            .settle_active_turn(None, Some("Session closed".into()), None, true)
            .await;
        handle.conn.terminate().await;
        handle
            .emit_session_closed_once(Some("closed by client".into()))
            .await;
        Ok(())
    }
}

async fn run_event_pump(
    handle: Arc<AcpSessionHandle>,
    mut incoming_rx: mpsc::UnboundedReceiver<AcpIncomingEvent>,
    mut flush_rx: mpsc::UnboundedReceiver<oneshot::Sender<()>>,
) {
    loop {
        tokio::select! {
            biased;
            maybe_event = incoming_rx.recv() => {
                match maybe_event {
                    Some(event) => handle_incoming_event(&handle, event).await,
                    None => break,
                }
            }
            maybe_flush = flush_rx.recv() => {
                if let Some(ack) = maybe_flush {
                    while let Ok(event) = incoming_rx.try_recv() {
                        handle_incoming_event(&handle, event).await;
                    }
                    let _ = ack.send(());
                } else {
                    break;
                }
            }
        }
    }

    handle
        .settle_active_turn(None, Some("Antigravity ACP process exited".into()), None, false)
        .await;
    handle
        .emit_session_closed_once(Some("process exited".into()))
        .await;
}

async fn handle_incoming_event(handle: &Arc<AcpSessionHandle>, event: AcpIncomingEvent) {
    match event {
        AcpIncomingEvent::Notification { method, params } => {
            if method == "session/update" {
                handle_session_update(handle, &params).await;
            } else if method == "usage_update" {
                let update = params.get("update").unwrap_or(&params);
                if let Some(usage) = parse_antigravity_usage(update) {
                    let mut st = handle.state.lock().await;
                    if let Some(turn) = st.active_turn.as_mut() {
                        turn.usage = Some(usage);
                    }
                }
            } else {
                debug!(method, "ignoring unhandled ACP notification");
            }
        }
        AcpIncomingEvent::Request { id, method, params } => {
            if method == "session/request_permission" {
                handle_permission_request(handle, id, &params).await;
            } else {
                let _ = handle
                    .conn
                    .respond_error(id, -32601, &format!("Method not implemented: {method}"))
                    .await;
            }
        }
    }
}

async fn handle_permission_request(
    handle: &Arc<AcpSessionHandle>,
    native_id: Value,
    params: &Value,
) {
    let options = params
        .get("options")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let tool_call = params.get("toolCall").unwrap_or(&Value::Null);
    let tool_call_id = json_str(tool_call, "toolCallId")
        .unwrap_or_default()
        .to_owned();
    let is_user_input = is_antigravity_user_input_request(&tool_call_id);

    let (runtime_mode, active_ids) = {
        let st = handle.state.lock().await;
        let ids = st
            .active_turn
            .as_ref()
            .map(|t| (t.thread_id.clone(), t.run_id.clone()));
        (st.runtime_mode, ids)
    };

    if !is_user_input {
        match antigravity_permission_disposition(runtime_mode, params) {
            PermissionDisposition::Allow => {
                if let Some(opt_id) = option_id_for_kind(&options, "allow_once")
                    .or_else(|| option_id_for_kind(&options, "allow_always"))
                {
                    let _ = handle
                        .conn
                        .respond(
                            native_id,
                            json!({ "outcome": { "outcome": "selected", "optionId": opt_id } }),
                        )
                        .await;
                    return;
                }
            }
            PermissionDisposition::Deny => {
                let body = permission_response_for_decision(&options, ApprovalDecision::Decline);
                let _ = handle.conn.respond(native_id, body).await;
                return;
            }
            PermissionDisposition::Ask => {}
        }
    }

    let Some((thread_id, run_id)) = active_ids else {
        let _ = handle
            .conn
            .respond(native_id, json!({ "outcome": { "outcome": "cancelled" } }))
            .await;
        return;
    };

    let request_id = RequestId::generate();
    let native_request_id = match &native_id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };

    let (kind, questions) = if is_user_input {
        let q = extract_user_input_question(params).into_iter().collect();
        (RuntimeRequestKind::UserInput, q)
    } else {
        let tc_kind = params
            .get("subject")
            .and_then(|s| json_str(s, "type"))
            .and_then(|t| if t == "command" { Some("execute") } else { None })
            .or_else(|| json_str(tool_call, "kind"))
            .unwrap_or("other");
        let kind = match tc_kind {
            "execute" => RuntimeRequestKind::Command,
            "read" | "search" => RuntimeRequestKind::FileRead,
            "edit" | "delete" | "move" => RuntimeRequestKind::FileChange,
            _ => RuntimeRequestKind::Permission,
        };
        (kind, Vec::new())
    };

    let prompt = params
        .get("subject")
        .and_then(|s| json_str(s, "command"))
        .or_else(|| json_str(tool_call, "title"))
        .map(ToOwned::to_owned);
    let tool_name = json_str(tool_call, "title")
        .or_else(|| json_str(tool_call, "kind"))
        .map(ToOwned::to_owned);
    let input = tool_call.get("rawInput").cloned();

    {
        let mut st = handle.state.lock().await;
        st.pending_requests.insert(
            request_id.clone(),
            PendingPermissionRequest {
                native_id,
                tool_call_id,
                is_user_input,
                options,
            },
        );
    }

    let _ = handle.events.send(ProviderEvent::RuntimeRequestOpened {
        thread_id,
        run_id,
        request_id,
        native_request_id: Some(native_request_id),
        kind,
        prompt,
        reason: None,
        tool_name,
        input,
        questions,
        created_at: IsoDateTime::now(),
    });
}

fn extract_chunk_text(update: &Value) -> Option<String> {
    let content = update.get("content")?;
    if let Some(text) = json_str(content, "text") {
        return Some(text.to_owned());
    }
    if let Some(s) = content.as_str() {
        return Some(s.to_owned());
    }
    None
}

fn antigravity_usage_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_f64().filter(|v| *v >= 0.0).map(|v| v as u64))
}

fn parse_antigravity_usage_object(value: &Value) -> Option<TokenUsage> {
    let obj = value.as_object()?;
    let read = |keys: &[&str]| -> Option<u64> {
        keys.iter()
            .find_map(|key| obj.get(*key).and_then(antigravity_usage_u64))
    };
    let input = read(&["inputTokens", "input_tokens", "input"]);
    let output = read(&["outputTokens", "output_tokens", "output"]);
    let cache_read = read(&[
        "cachedReadTokens",
        "cached_read_tokens",
        "cachedInputTokens",
        "cached_input_tokens",
        "cacheReadTokens",
        "cacheReadInputTokens",
        "cache_read_tokens",
        "cache_read",
    ]);
    let cache_write = read(&[
        "cacheWriteTokens",
        "cacheCreationInputTokens",
        "cache_write_tokens",
        "cache_write",
    ]);
    let total = read(&["totalTokens", "total_tokens", "total"]);
    if input.is_none()
        && output.is_none()
        && cache_read.is_none()
        && cache_write.is_none()
        && total.is_none()
    {
        return None;
    }
    let input_tokens = input.unwrap_or(0);
    let output_tokens = output.unwrap_or(0);
    let cache_read_tokens = cache_read.unwrap_or(0);
    let cache_write_tokens = cache_write.unwrap_or(0);
    let total_tokens = total
        .unwrap_or(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens);
    Some(TokenUsage {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
    })
}

fn parse_antigravity_usage(value: &Value) -> Option<TokenUsage> {
    if let Some(usage) = value.get("usage").and_then(parse_antigravity_usage_object) {
        return Some(usage);
    }
    parse_antigravity_usage_object(value)
}

fn parse_tool_status(status: Option<&str>, kind: &str, exit_code: Option<i32>) -> ToolCallStatus {
    match status {
        Some("pending") => ToolCallStatus::Pending,
        Some("in_progress") => ToolCallStatus::InProgress,
        Some("completed") => {
            // agy reports run_command as completed even when exitCode is non-zero.
            if kind == "execute" && matches!(exit_code, Some(code) if code != 0) {
                ToolCallStatus::Failed
            } else {
                ToolCallStatus::Completed
            }
        }
        Some("failed") => ToolCallStatus::Failed,
        Some("cancelled") | Some("canceled") => ToolCallStatus::Cancelled,
        Some("declined") => ToolCallStatus::Declined,
        _ => ToolCallStatus::InProgress,
    }
}

fn is_terminal_tool_status(status: ToolCallStatus) -> bool {
    matches!(
        status,
        ToolCallStatus::Completed
            | ToolCallStatus::Failed
            | ToolCallStatus::Cancelled
            | ToolCallStatus::Declined
    )
}

fn extract_exit_code(update: &Value) -> Option<i32> {
    let raw_output = update.get("rawOutput")?;
    json_i32(raw_output, "exitCode").or_else(|| json_i32(raw_output, "exit_code"))
}

fn extract_tool_output(update: &Value) -> Option<Value> {
    if let Some(raw) = update.get("rawOutput")
        && !raw.is_null()
    {
        return Some(raw.clone());
    }
    if let Some(content) = update.get("content")
        && !content.is_null()
    {
        return Some(content.clone());
    }
    None
}

async fn handle_session_update(handle: &Arc<AcpSessionHandle>, params: &Value) {
    let Some(update) = params.get("update") else {
        return;
    };
    let Some(kind) = json_str(update, "sessionUpdate") else {
        return;
    };

    match kind {
        "usage_update" => {
            if let Some(usage) = parse_antigravity_usage(update) {
                let mut st = handle.state.lock().await;
                if let Some(turn) = st.active_turn.as_mut() {
                    turn.usage = Some(usage);
                }
            }
        }
        "config_option_update" => {
            if let Some(opts) = update.get("configOptions").and_then(Value::as_array) {
                handle.state.lock().await.config_options = opts.clone();
            }
        }
        "current_mode_update" => {
            if let Some(mode_id) = json_str(update, "currentModeId") {
                handle.state.lock().await.current_mode = Some(mode_id.to_owned());
            }
        }
        "agent_message_chunk" => {
            let Some(delta) = extract_chunk_text(update) else {
                return;
            };
            if delta.is_empty() {
                return;
            }
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                let item_id = turn.stream_item_id(StreamKind::Message);
                ProviderEvent::TextDelta {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    delta,
                }
            };
            let _ = handle.events.send(event);
        }
        "agent_thought_chunk" => {
            let Some(delta) = extract_chunk_text(update) else {
                return;
            };
            if delta.is_empty() {
                return;
            }
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                let item_id = turn.stream_item_id(StreamKind::Reasoning);
                ProviderEvent::ReasoningDelta {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    delta,
                }
            };
            let _ = handle.events.send(event);
        }
        "tool_call" | "tool_call_update" => {
            let Some(native_id) = json_str(update, "toolCallId") else {
                return;
            };
            let events = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                turn.break_stream();
                let now = IsoDateTime::now();
                let mut out = Vec::new();

                let raw_status = json_str(update, "status");
                let exit_code = extract_exit_code(update);
                let output = extract_tool_output(update);
                let input = update.get("rawInput").cloned();
                let update_kind = json_str(update, "kind");
                let update_title = json_str(update, "title");

                let exists = turn.open_tools.contains_key(native_id);
                if !exists {
                    let tool_kind = update_kind.unwrap_or("other").to_owned();
                    let tool_name = update_title
                        .or(update_kind)
                        .unwrap_or("tool")
                        .to_owned();
                    let item_id = TurnItemId::generate();
                    let init_input = input.clone().unwrap_or_else(|| json!({}));
                    out.push(ProviderEvent::ToolCallStarted {
                        thread_id: turn.thread_id.clone(),
                        run_id: turn.run_id.clone(),
                        item_id: item_id.clone(),
                        native_item_id: Some(native_id.to_owned()),
                        tool_name: tool_name.clone(),
                        input: init_input.clone(),
                        started_at: now.clone(),
                    });
                    let status = parse_tool_status(raw_status, &tool_kind, exit_code);
                    if is_terminal_tool_status(status) {
                        out.push(ProviderEvent::ToolCallCompleted {
                            thread_id: turn.thread_id.clone(),
                            run_id: turn.run_id.clone(),
                            item_id,
                            output,
                            exit_code,
                            status,
                            completed_at: now,
                        });
                    } else {
                        turn.open_tools.insert(
                            native_id.to_owned(),
                            OpenToolCall {
                                item_id,
                                kind: tool_kind,
                                tool_name,
                                input: init_input,
                                output,
                                exit_code,
                            },
                        );
                    }
                } else {
                    let entry = turn.open_tools.get_mut(native_id).expect("checked exists");
                    if let Some(k) = update_kind {
                        entry.kind = k.to_owned();
                    }
                    if let Some(t) = update_title {
                        entry.tool_name = t.to_owned();
                    }
                    if let Some(inp) = input {
                        entry.input = inp;
                    }
                    if let Some(out_val) = output.clone() {
                        entry.output = Some(out_val);
                    }
                    if exit_code.is_some() {
                        entry.exit_code = exit_code;
                    }
                    let status = parse_tool_status(raw_status, &entry.kind, entry.exit_code);
                    if is_terminal_tool_status(status) {
                        let closed = turn.open_tools.remove(native_id).expect("checked exists");
                        out.push(ProviderEvent::ToolCallCompleted {
                            thread_id: turn.thread_id.clone(),
                            run_id: turn.run_id.clone(),
                            item_id: closed.item_id,
                            output: closed.output,
                            exit_code: closed.exit_code,
                            status,
                            completed_at: now,
                        });
                    } else {
                        out.push(ProviderEvent::ToolCallUpdated {
                            thread_id: turn.thread_id.clone(),
                            run_id: turn.run_id.clone(),
                            item_id: entry.item_id.clone(),
                            output: entry.output.clone(),
                            status,
                            updated_at: now,
                        });
                    }
                }

                out
            };

            for event in events {
                let _ = handle.events.send(event);
            }
        }
        "plan" => {
            let entries = update.get("entries").cloned().unwrap_or_else(|| json!([]));
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                turn.break_stream();
                let now = IsoDateTime::now();
                let payload = json!({ "entries": entries });
                match turn.plan_item_id.clone() {
                    None => {
                        let item_id = TurnItemId::generate();
                        turn.plan_item_id = Some(item_id.clone());
                        ProviderEvent::ToolCallStarted {
                            thread_id: turn.thread_id.clone(),
                            run_id: turn.run_id.clone(),
                            item_id,
                            native_item_id: None,
                            tool_name: "plan".to_owned(),
                            input: payload,
                            started_at: now,
                        }
                    }
                    Some(item_id) => ProviderEvent::ToolCallUpdated {
                        thread_id: turn.thread_id.clone(),
                        run_id: turn.run_id.clone(),
                        item_id,
                        output: Some(payload),
                        status: ToolCallStatus::InProgress,
                        updated_at: now,
                    },
                }
            };
            let _ = handle.events.send(event);
        }
        _ => {
            debug!(session_update = kind, "ignoring unhandled ACP session update");
        }
    }
}
