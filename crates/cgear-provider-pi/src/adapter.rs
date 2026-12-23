use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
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
    UserInputOption, UserInputQuestion,
};
use cgear_contracts::provider::{
    ProviderCapabilities, ProviderDriverKind, ProviderModelInfo, ProviderOptionValue,
    ProviderStatus,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};
use tracing::debug;

use crate::mcp_extension::{
    CGEAR_DEVELOPER_INSTRUCTIONS_ENV, CGEAR_EXTRA_MCP_SERVERS_ENV, PI_FILE_CHANGE_TOOLS, PiMcpConfig,
    build_pi_rpc_launch, default_extension_cache_dir, extra_http_mcp_servers_json,
    materialize_mcp_extension,
};
use crate::models::{
    PI_INHERIT_MODEL_SLUG, PiReportedModel, build_catalog, find_reported_pi_model,
    is_pi_thinking_level, parse_available_models, pi_capabilities, resolve_pi_model_slug,
};
use crate::rpc::{
    DEFAULT_REQUEST_TIMEOUT, PiRpcConnection, PiRpcError, PiRpcSpawnOptions, pi_record_bool,
    pi_record_i64, pi_record_str,
};
use crate::status::probe_status;

const CONTROL_RPC_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_PI_IMAGE_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;

fn clean_base64_payload(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("data:")
        && let Some((_, payload)) = rest.split_once(";base64,")
    {
        return payload.trim();
    }
    trimmed
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    let mut index = 0;
    while index + 3 <= bytes.len() {
        let n = ((bytes[index] as u32) << 16)
            | ((bytes[index + 1] as u32) << 8)
            | bytes[index + 2] as u32;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        index += 3;
    }
    match bytes.len() - index {
        1 => {
            let n = (bytes[index] as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((bytes[index] as u32) << 16) | ((bytes[index + 1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn normalize_mime_type(mime_type: &str) -> String {
    mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn is_supported_native_image_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

fn sanitize_attachment_name(name: &str) -> String {
    name.chars()
        .map(|ch| match ch {
            '\r' | '\n' | '\0' => ' ',
            other => other,
        })
        .collect()
}

fn estimated_decoded_base64_bytes(payload: &str) -> u64 {
    let len = payload.bytes().filter(|b| !b.is_ascii_whitespace()).count() as u64;
    if len == 0 {
        return 0;
    }
    let padding = payload
        .bytes()
        .rev()
        .filter(|b| !b.is_ascii_whitespace())
        .take_while(|&b| b == b'=')
        .count() as u64;
    ((len / 4) * 3).saturating_sub(padding)
}

fn resolve_verified_attachment_path(
    raw_path: &str,
    cwd: Option<&str>,
    name: &str,
) -> Result<String, ProviderAdapterError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` has an invalid file path"
        )));
    }
    let raw = Path::new(raw_path);
    let (candidate, root_guard) = if raw.is_absolute() {
        (raw.to_path_buf(), None)
    } else {
        let Some(cwd_str) = cwd.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "attachment `{name}` uses relative path `{trimmed}` without a working directory"
            )));
        };
        let cwd_path = Path::new(cwd_str);
        let canonical_cwd = std::fs::canonicalize(cwd_path).map_err(|err| {
            ProviderAdapterError::TurnStartFailed(format!(
                "attachment `{name}` could not resolve working directory `{cwd_str}`: {err}"
            ))
        })?;
        (cwd_path.join(raw), Some(canonical_cwd))
    };
    let canonical = std::fs::canonicalize(&candidate).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` is unavailable at `{trimmed}`: {err}"
        ))
    })?;
    if let Some(root) = root_guard
        && !canonical.starts_with(&root)
    {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` path `{trimmed}` escapes the workspace directory"
        )));
    }
    let meta = std::fs::metadata(&canonical).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` could not be inspected at `{trimmed}`: {err}"
        ))
    })?;
    if !meta.is_file() {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` path `{trimmed}` is not a regular file"
        )));
    }
    canonical
        .to_str()
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            ProviderAdapterError::TurnStartFailed(format!(
                "attachment `{name}` path is not valid UTF-8"
            ))
        })
}

fn append_attachment_note(text: &mut String, name: &str, path: &str) {
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str("[Attached file: ");
    text.push_str(&sanitize_attachment_name(name));
    text.push_str(" (");
    text.push_str(path);
    text.push_str(")]");
}

fn read_image_file_base64(path: &str, name: &str) -> Result<String, ProviderAdapterError> {
    let file = std::fs::File::open(path).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "image attachment `{name}` could not be opened at `{path}`: {err}"
        ))
    })?;
    let size = file
        .metadata()
        .map_err(|err| {
            ProviderAdapterError::TurnStartFailed(format!(
                "image attachment `{name}` could not be inspected at `{path}`: {err}"
            ))
        })?
        .len();
    if size > MAX_PI_IMAGE_ATTACHMENT_BYTES {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "image attachment `{name}` exceeds Pi's {} byte limit",
            MAX_PI_IMAGE_ATTACHMENT_BYTES
        )));
    }
    let mut bytes = Vec::with_capacity(size as usize);
    let mut limited = file.take(MAX_PI_IMAGE_ATTACHMENT_BYTES + 1);
    limited.read_to_end(&mut bytes).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "image attachment `{name}` could not be read at `{path}`: {err}"
        ))
    })?;
    if bytes.len() as u64 > MAX_PI_IMAGE_ATTACHMENT_BYTES {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "image attachment `{name}` exceeds Pi's {} byte limit",
            MAX_PI_IMAGE_ATTACHMENT_BYTES
        )));
    }
    Ok(base64_encode(&bytes))
}

fn build_pi_prompt_payload(
    text: &str,
    attachments: &[ChatAttachment],
    cwd: Option<&str>,
) -> Result<(String, Vec<Value>), ProviderAdapterError> {
    let mut message = text.to_owned();
    let mut images = Vec::new();
    for attachment in attachments {
        let mime = normalize_mime_type(&attachment.mime_type);
        let inline_b64 = attachment
            .data_base64
            .as_deref()
            .map(clean_base64_payload)
            .filter(|s| !s.is_empty());
        if is_supported_native_image_mime(&mime) {
            let data = if let Some(payload) = inline_b64 {
                if estimated_decoded_base64_bytes(payload) > MAX_PI_IMAGE_ATTACHMENT_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds Pi's {} byte limit",
                        attachment.name, MAX_PI_IMAGE_ATTACHMENT_BYTES
                    )));
                }
                payload.to_owned()
            } else if let Some(path) = attachment.file_path.as_deref() {
                let verified = resolve_verified_attachment_path(path, cwd, &attachment.name)?;
                read_image_file_base64(&verified, &attachment.name)?
            } else {
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "image attachment `{}` is unavailable: no file path or image payload",
                    attachment.name
                )));
            };
            images.push(json!({
                "type": "image",
                "data": data,
                "mimeType": mime,
            }));
        } else if let Some(path) = attachment.file_path.as_deref() {
            let verified = resolve_verified_attachment_path(path, cwd, &attachment.name)?;
            append_attachment_note(&mut message, &attachment.name, &verified);
        } else if inline_b64.is_some() {
            let kind = if mime.is_empty() {
                "unknown"
            } else {
                mime.as_str()
            };
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "Pi does not support inline `{kind}` attachment `{}` without a verified file path",
                attachment.name
            )));
        } else {
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "attachment `{}` is unavailable: no file path or inline payload",
                attachment.name
            )));
        }
    }
    Ok((message, images))
}

#[derive(Debug, Clone)]
pub struct PiAdapterConfig {
    pub instance_id: ProviderInstanceId,
    pub binary_path: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub mcp: Option<PiMcpConfig>,
    pub extension_cache_dir: PathBuf,
    pub request_timeout: Duration,
}

impl PiAdapterConfig {
    pub fn new(instance_id: ProviderInstanceId) -> Self {
        Self {
            instance_id,
            binary_path: "pi".to_owned(),
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            mcp: None,
            extension_cache_dir: default_extension_cache_dir(),
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
        }
    }

    pub fn with_binary_path(mut self, binary_path: impl Into<String>) -> Self {
        self.binary_path = binary_path.into();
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

    pub fn with_mcp(mut self, mcp: PiMcpConfig) -> Self {
        self.mcp = Some(mcp);
        self
    }

    pub fn with_extension_cache_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.extension_cache_dir = dir.into();
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }
}

struct OpenToolCall {
    item_id: TurnItemId,
}

struct PendingUiRequest {
    native_request_id: String,
    method: String,
    approval_key: String,
}

struct ActiveTurnState {
    thread_id: ThreadId,
    run_id: RunId,
    interrupted: bool,
    native_aborted: bool,
    saw_agent_activity: bool,
    message_ordinal: u64,
    failure: Option<String>,
    stream_item_ids: HashMap<(u64, u64, bool), TurnItemId>,
    open_tools: HashMap<String, OpenToolCall>,
    pending_prompt_ids: HashSet<String>,
    usage: Option<TokenUsage>,
}

impl ActiveTurnState {
    fn new(thread_id: ThreadId, run_id: RunId) -> Self {
        Self {
            thread_id,
            run_id,
            interrupted: false,
            native_aborted: false,
            saw_agent_activity: false,
            message_ordinal: 0,
            failure: None,
            stream_item_ids: HashMap::new(),
            open_tools: HashMap::new(),
            pending_prompt_ids: HashSet::new(),
            usage: None,
        }
    }

    fn stream_item_id(&mut self, content_index: u64, is_reasoning: bool) -> TurnItemId {
        let key = (self.message_ordinal, content_index, is_reasoning);
        self.stream_item_ids
            .entry(key)
            .or_insert_with(TurnItemId::generate)
            .clone()
    }
}

struct SessionState {
    session_id: SessionId,
    thread_id: ThreadId,
    applied_model: Option<String>,
    applied_thinking: Option<String>,
    next_prompt_id: u64,
    active_turn: Option<ActiveTurnState>,
    pending_requests: HashMap<RequestId, PendingUiRequest>,
    session_approvals: HashSet<String>,
    closed_emitted: bool,
}

struct PiSessionHandle {
    conn: Arc<PiRpcConnection>,
    state: Arc<Mutex<SessionState>>,
    events: mpsc::UnboundedSender<ProviderEvent>,
}

impl PiSessionHandle {
    async fn settle_active_turn(
        &self,
        override_failure: Option<String>,
        send_cancel_to_pi: bool,
    ) {
        let (to_emit, cancel_ids) = {
            let mut st = self.state.lock().await;
            let Some(mut turn) = st.active_turn.take() else {
                return;
            };
            let now = IsoDateTime::now();
            let failure = override_failure.or(turn.failure.take());
            let interrupted = turn.interrupted || turn.native_aborted;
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
                    output: None,
                    exit_code: None,
                    status: tool_status,
                    completed_at: now.clone(),
                });
            }

            let cancel_ids: Vec<String> = st
                .pending_requests
                .drain()
                .map(|(_, req)| req.native_request_id)
                .collect();

            if let Some(message) = failure
                && !interrupted
            {
                out.push(ProviderEvent::TurnFailed {
                    thread_id: turn.thread_id,
                    run_id: turn.run_id,
                    native_turn_id: None,
                    message,
                    code: None,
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

        if send_cancel_to_pi {
            for native_id in cancel_ids {
                let _ = self
                    .conn
                    .send(json!({
                        "type": "extension_ui_response",
                        "id": native_id,
                        "cancelled": true,
                    }))
                    .await;
            }
        }

        for event in to_emit {
            let _ = self.events.send(event);
        }
    }

    async fn emit_session_closed_once(&self, reason: Option<String>) {
        let maybe_event = {
            let mut st = self.state.lock().await;
            if st.closed_emitted {
                None
            } else {
                st.closed_emitted = true;
                Some(ProviderEvent::SessionClosed {
                    session_id: st.session_id.clone(),
                    thread_id: st.thread_id.clone(),
                    reason,
                    closed_at: IsoDateTime::now(),
                })
            }
        };
        if let Some(event) = maybe_event {
            let _ = self.events.send(event);
        }
    }
}

pub struct PiProviderAdapter {
    config: PiAdapterConfig,
    model_cache: Arc<Mutex<Vec<PiReportedModel>>>,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<PiSessionHandle>>>>,
}

impl PiProviderAdapter {
    pub fn new(config: PiAdapterConfig) -> Self {
        Self {
            config,
            model_cache: Arc::new(Mutex::new(Vec::new())),
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn probe_status(&self) -> ProviderStatus {
        probe_status(&self.config.binary_path, &self.config.env).await
    }

    pub async fn open_or_resume_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        self.open_session(input, events).await
    }

    pub async fn queue_follow_up(
        &self,
        session_id: &SessionId,
        text: &str,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(session_id).await?;
        handle
            .conn
            .send(json!({
                "type": "follow_up",
                "message": text,
            }))
            .await
            .map_err(|err| ProviderAdapterError::SteerFailed(err.to_string()))
    }

    pub async fn stop_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        self.interrupt_turn(input).await
    }

    pub async fn respond_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        self.respond_to_request(input).await
    }

    async fn get_session(
        &self,
        session_id: &SessionId,
    ) -> Result<Arc<PiSessionHandle>, ProviderAdapterError> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                ProviderAdapterError::SessionClosed(format!(
                    "no active Pi session for {session_id}"
                ))
            })
    }

    async fn refresh_model_cache_via_conn(
        &self,
        conn: &PiRpcConnection,
    ) -> Result<Vec<PiReportedModel>, PiRpcError> {
        let data = conn
            .request_with_timeout(
                json!({ "type": "get_available_models" }),
                self.config.request_timeout,
            )
            .await?;
        let models = parse_available_models(&data)?;
        *self.model_cache.lock().await = models.clone();
        Ok(models)
    }

    async fn apply_selection(
        &self,
        handle: &PiSessionHandle,
        model_slug: &str,
        thinking: Option<&str>,
    ) -> Result<(), ProviderAdapterError> {
        if model_slug != PI_INHERIT_MODEL_SLUG {
            let needs_switch = {
                let st = handle.state.lock().await;
                st.applied_model.as_deref() != Some(model_slug)
            };
            if needs_switch {
                let mut cached = self.model_cache.lock().await.clone();
                if find_reported_pi_model(model_slug, &cached).is_none()
                    && let Ok(refreshed) = self.refresh_model_cache_via_conn(&handle.conn).await
                {
                    cached = refreshed;
                }
                let parsed = resolve_pi_model_slug(model_slug, &cached).ok_or_else(|| {
                    ProviderAdapterError::TurnStartFailed(format!(
                        "Pi model '{model_slug}' must use provider/model format"
                    ))
                })?;
                handle
                    .conn
                    .request_with_timeout(
                        json!({
                            "type": "set_model",
                            "provider": parsed.provider,
                            "modelId": parsed.model_id,
                        }),
                        self.config.request_timeout,
                    )
                    .await
                    .map_err(|err| ProviderAdapterError::TurnStartFailed(err.to_string()))?;

                let mut st = handle.state.lock().await;
                st.applied_model = Some(model_slug.to_owned());
                // Pi resets thinking to the target model's default on set_model.
                st.applied_thinking = None;
            }
        }

        if let Some(level) = thinking
            && is_pi_thinking_level(level)
        {
            let needs_thinking = {
                let st = handle.state.lock().await;
                st.applied_thinking.as_deref() != Some(level)
            };
            if needs_thinking {
                handle
                    .conn
                    .request_with_timeout(
                        json!({
                            "type": "set_thinking_level",
                            "level": level,
                        }),
                        self.config.request_timeout,
                    )
                    .await
                    .map_err(|err| ProviderAdapterError::TurnStartFailed(err.to_string()))?;
                handle.state.lock().await.applied_thinking = Some(level.to_owned());
            }
        }

        Ok(())
    }
}

#[async_trait]
impl ProviderAdapter for PiProviderAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.config.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        pi_capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        let mut args = vec![
            "--mode".to_owned(),
            "rpc".to_owned(),
            "--no-session".to_owned(),
            "--offline".to_owned(),
        ];
        args.extend(self.config.extra_args.iter().cloned());

        let mut opts = PiRpcSpawnOptions::new(&self.config.binary_path, args);
        opts.env = self.config.env.clone();

        let (conn, mut events_rx) = PiRpcConnection::spawn(opts)
            .await
            .map_err(|err| ProviderAdapterError::Protocol(err.to_string()))?;

        // Drain unsolicited events so the channel does not buffer indefinitely during discovery.
        let drain_task = tokio::spawn(async move {
            while events_rx.recv().await.is_some() {}
        });

        let state = conn
            .request_with_timeout(json!({ "type": "get_state" }), self.config.request_timeout)
            .await
            .ok();
        let models_res = conn
            .request_with_timeout(
                json!({ "type": "get_available_models" }),
                self.config.request_timeout,
            )
            .await;

        conn.terminate().await;
        drain_task.abort();

        let models_data =
            models_res.map_err(|err| ProviderAdapterError::Protocol(err.to_string()))?;
        let reported = parse_available_models(&models_data)
            .map_err(|err| ProviderAdapterError::Protocol(err.to_string()))?;
        *self.model_cache.lock().await = reported.clone();

        Ok(build_catalog(&reported, state.as_ref()))
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        let mut base_env = self.config.env.clone();
        for (k, v) in &input.runtime_policy.env {
            base_env.insert(k.clone(), v.clone());
        }

        let mcp = self
            .config
            .mcp
            .clone()
            .or_else(|| PiMcpConfig::from_env_map(&input.runtime_policy.env));

        let extra_mcp_env = extra_http_mcp_servers_json(&input.extra_mcp_servers);
        let developer_instructions_env = input
            .developer_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let extension_path = if mcp.is_some()
            || extra_mcp_env.is_some()
            || developer_instructions_env.is_some()
            || input.runtime_policy.runtime_mode != cgear_contracts::permissions::RuntimeMode::FullAccess
        {
            let path = materialize_mcp_extension(&self.config.extension_cache_dir)
                .await
                .map_err(|err| {
                    ProviderAdapterError::SessionOpenFailed(format!(
                        "failed to materialize Pi MCP extension: {err}"
                    ))
                })?;
            Some(path)
        } else {
            None
        };

        let mut launch = build_pi_rpc_launch(
            &self.config.extra_args,
            &base_env,
            input.native_thread_id.as_deref(),
            extension_path.as_deref(),
            mcp.as_ref(),
            input.runtime_policy.runtime_mode,
        );
        if let Some(extra_mcp) = extra_mcp_env {
            launch
                .env
                .insert(CGEAR_EXTRA_MCP_SERVERS_ENV.to_owned(), extra_mcp);
        }
        if let Some(instructions) = developer_instructions_env {
            launch
                .env
                .insert(CGEAR_DEVELOPER_INSTRUCTIONS_ENV.to_owned(), instructions);
        }

        let mut opts = PiRpcSpawnOptions::new(&self.config.binary_path, launch.args);
        opts.cwd = input.runtime_policy.cwd.as_deref().map(PathBuf::from);
        opts.env = launch.env;

        let (conn, events_rx) = PiRpcConnection::spawn(opts)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
        let conn = Arc::new(conn);

        let state_data = conn
            .request_with_timeout(json!({ "type": "get_state" }), self.config.request_timeout)
            .await
            .ok();

        let native_thread_id = state_data
            .as_ref()
            .and_then(|s| {
                pi_record_str(s, "sessionFile")
                    .or_else(|| pi_record_str(s, "sessionId"))
                    .map(ToOwned::to_owned)
            })
            .or_else(|| input.native_thread_id.clone())
            .unwrap_or_else(|| input.session_id.as_str().to_owned());

        let applied_model = state_data.as_ref().and_then(|s| {
            let model = s.as_object()?.get("model")?;
            let provider = pi_record_str(model, "provider")?;
            let id = pi_record_str(model, "id")?;
            Some(format!("{provider}/{id}"))
        });
        let applied_thinking = state_data
            .as_ref()
            .and_then(|s| pi_record_str(s, "thinkingLevel").map(ToOwned::to_owned));

        let session_state = Arc::new(Mutex::new(SessionState {
            session_id: input.session_id.clone(),
            thread_id: input.thread_id,
            applied_model,
            applied_thinking,
            next_prompt_id: 0,
            active_turn: None,
            pending_requests: HashMap::new(),
            session_approvals: HashSet::new(),
            closed_emitted: false,
        }));

        let handle = Arc::new(PiSessionHandle {
            conn: Arc::clone(&conn),
            state: Arc::clone(&session_state),
            events,
        });

        self.sessions
            .lock()
            .await
            .insert(input.session_id, Arc::clone(&handle));

        let pump_handle = Arc::clone(&handle);
        let sessions_ref = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            run_event_pump(pump_handle, events_rx, sessions_ref).await;
        });

        Ok(native_thread_id)
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;

        let thinking = input
            .model_selection
            .options
            .iter()
            .find(|opt| opt.id == "thinking")
            .and_then(|opt| match &opt.value {
                ProviderOptionValue::String(s) => Some(s.as_str()),
                ProviderOptionValue::Bool(_) => None,
            });

        self.apply_selection(&handle, &input.model_selection.model, thinking)
            .await?;

        let (prompt_message, prompt_images) = build_pi_prompt_payload(
            &input.message.text,
            &input.attachments,
            input.runtime_policy.cwd.as_deref(),
        )?;

        let prompt_id = {
            let mut st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a Pi turn is already active on this session".to_owned(),
                ));
            }
            let pid = format!("cgear-prompt-{}", st.next_prompt_id);
            st.next_prompt_id += 1;
            let mut turn = ActiveTurnState::new(input.thread_id.clone(), input.run_id.clone());
            turn.pending_prompt_ids.insert(pid.clone());
            st.active_turn = Some(turn);
            pid
        };

        let _ = handle.events.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id,
            run_id: input.run_id,
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        });

        let mut prompt_record = json!({
            "id": prompt_id,
            "type": "prompt",
            "message": prompt_message,
        });
        if !prompt_images.is_empty() {
            prompt_record["images"] = Value::Array(prompt_images);
        }

        if let Err(err) = handle.conn.send(prompt_record).await {
            handle
                .settle_active_turn(Some(err.to_string()), false)
                .await;
            return Err(ProviderAdapterError::TurnStartFailed(err.to_string()));
        }

        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        handle
            .conn
            .send(json!({
                "type": "steer",
                "message": input.message.text,
            }))
            .await
            .map_err(|err| ProviderAdapterError::SteerFailed(err.to_string()))
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        {
            let mut st = handle.state.lock().await;
            let Some(turn) = st.active_turn.as_mut() else {
                return Ok(());
            };
            if turn.run_id != input.run_id {
                return Err(ProviderAdapterError::InterruptFailed(format!(
                    "Pi run {} is not the active turn",
                    input.run_id
                )));
            }
            turn.interrupted = true;
        }

        // Best-effort clear queued steers/follow-ups so abort doesn't immediately start them.
        let _ = handle
            .conn
            .request_with_timeout(json!({ "type": "clear_queue" }), CONTROL_RPC_TIMEOUT)
            .await;

        let abort_res = handle
            .conn
            .request_with_timeout(json!({ "type": "abort" }), CONTROL_RPC_TIMEOUT)
            .await;

        if let Err(err) = abort_res {
            debug!("Pi abort RPC failed ({err}); settling active turn locally");
            handle.settle_active_turn(None, false).await;
        }

        Ok(())
    }

    async fn respond_to_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;

        let pending = {
            let mut st = handle.state.lock().await;
            let entry = st.pending_requests.remove(&input.request_id);
            if entry.is_some() {
                entry
            } else if let Some(ref native_id) = input.native_request_id {
                let matched_key = st
                    .pending_requests
                    .iter()
                    .find(|(_, v)| v.native_request_id == *native_id)
                    .map(|(k, _)| k.clone());
                matched_key.and_then(|k| st.pending_requests.remove(&k))
            } else {
                None
            }
        }
        .ok_or_else(|| {
            ProviderAdapterError::RequestResponseFailed(format!(
                "no pending Pi request {}",
                input.request_id
            ))
        })?;

        if pending.method == "confirm"
            && matches!(
                input.decision,
                Some(ApprovalDecision::AcceptForSession | ApprovalDecision::AcceptAlways)
            )
        {
            handle
                .state
                .lock()
                .await
                .session_approvals
                .insert(pending.approval_key.clone());
        }

        let mut payload = build_ui_response_payload(
            &pending.method,
            &pending.native_request_id,
            &input.request_id,
            input.decision,
            input.answers.as_ref(),
        );
        payload.insert("type".to_owned(), json!("extension_ui_response"));
        payload.insert("id".to_owned(), json!(pending.native_request_id));

        handle
            .conn
            .send(Value::Object(payload))
            .await
            .map_err(|err| ProviderAdapterError::RequestResponseFailed(err.to_string()))
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        let handle = self.sessions.lock().await.remove(session_id);
        let Some(handle) = handle else {
            return Ok(());
        };
        handle.conn.terminate().await;
        handle
            .settle_active_turn(Some("Session closed".to_owned()), false)
            .await;
        handle
            .emit_session_closed_once(Some("closed".to_owned()))
            .await;
        Ok(())
    }
}

async fn run_event_pump(
    handle: Arc<PiSessionHandle>,
    mut events_rx: mpsc::UnboundedReceiver<Value>,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<PiSessionHandle>>>>,
) {
    while let Some(record) = events_rx.recv().await {
        handle_rpc_record(&handle, record).await;
    }

    let exit_code = handle.conn.exit_code().await;
    let reason = match exit_code {
        Some(code) => format!("pi process exited with code {code}"),
        None => "pi process closed".to_owned(),
    };
    handle.settle_active_turn(Some(reason.clone()), false).await;
    handle.emit_session_closed_once(Some(reason)).await;

    let session_id = handle.state.lock().await.session_id.clone();
    sessions.lock().await.remove(&session_id);
}

async fn handle_rpc_record(handle: &PiSessionHandle, record: Value) {
    let record_type = match pi_record_str(&record, "type") {
        Some(t) => t,
        None => return,
    };

    match record_type {
        "response" => {
            let Some(id) = pi_record_str(&record, "id") else {
                return;
            };
            let is_pending_prompt = {
                let mut st = handle.state.lock().await;
                st.active_turn
                    .as_mut()
                    .is_some_and(|t| t.pending_prompt_ids.remove(id))
            };
            if is_pending_prompt && pi_record_bool(&record, "success") != Some(true) {
                let message = pi_record_str(&record, "error")
                    .unwrap_or("Pi rejected the prompt.")
                    .to_owned();
                handle.settle_active_turn(Some(message), true).await;
            }
        }
        "agent_start" => {
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut() {
                turn.saw_agent_activity = true;
                turn.native_aborted = false;
            }
        }
        "turn_start" => {
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut() {
                turn.saw_agent_activity = true;
            }
        }
        "message_start" => {
            let role = record
                .get("message")
                .and_then(|m| pi_record_str(m, "role"));
            if role == Some("assistant") {
                let mut st = handle.state.lock().await;
                if let Some(turn) = st.active_turn.as_mut() {
                    turn.saw_agent_activity = true;
                    turn.message_ordinal += 1;
                }
            }
        }
        "message_update" => {
            let Some(delta_obj) = record.get("assistantMessageEvent") else {
                return;
            };
            let delta_type = pi_record_str(delta_obj, "type");
            let content_index = delta_obj
                .get("contentIndex")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let delta_text = pi_record_str(delta_obj, "delta").unwrap_or("");

            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                turn.saw_agent_activity = true;
                match delta_type {
                    Some("text_delta") if !delta_text.is_empty() => {
                        let item_id = turn.stream_item_id(content_index, false);
                        Some(ProviderEvent::TextDelta {
                            thread_id: turn.thread_id.clone(),
                            run_id: turn.run_id.clone(),
                            item_id,
                            delta: delta_text.to_owned(),
                        })
                    }
                    Some("thinking_delta") if !delta_text.is_empty() => {
                        let item_id = turn.stream_item_id(content_index, true);
                        Some(ProviderEvent::ReasoningDelta {
                            thread_id: turn.thread_id.clone(),
                            run_id: turn.run_id.clone(),
                            item_id,
                            delta: delta_text.to_owned(),
                        })
                    }
                    _ => None,
                }
            };
            if let Some(ev) = event {
                let _ = handle.events.send(ev);
            }
        }
        "message_end" => {
            let Some(message) = record.get("message") else {
                return;
            };
            if pi_record_str(message, "role") != Some("assistant") {
                return;
            }
            let stop_reason = pi_record_str(message, "stopReason");
            let usage = message
                .get("usage")
                .or_else(|| record.get("usage"))
                .and_then(parse_pi_usage);
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut() {
                if stop_reason == Some("aborted") {
                    turn.native_aborted = true;
                } else if stop_reason == Some("error") && turn.failure.is_none() {
                    let msg = pi_record_str(message, "errorMessage")
                        .unwrap_or("Pi reported a model error.")
                        .to_owned();
                    turn.failure = Some(msg);
                }
                if let Some(usage) = usage {
                    accumulate_pi_usage(&mut turn.usage, &usage);
                }
            }
        }
        "tool_execution_start" => {
            let tool_call_id = pi_record_str(&record, "toolCallId")
                .unwrap_or("")
                .to_owned();
            if tool_call_id.is_empty() {
                return;
            }
            let tool_name = pi_record_str(&record, "toolName")
                .unwrap_or("tool")
                .to_owned();
            let input = record.get("args").cloned().unwrap_or_else(|| json!({}));

            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                turn.saw_agent_activity = true;
                let item_id = turn
                    .open_tools
                    .entry(tool_call_id.clone())
                    .or_insert_with(|| OpenToolCall {
                        item_id: TurnItemId::generate(),
                    })
                    .item_id
                    .clone();
                ProviderEvent::ToolCallStarted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    native_item_id: Some(tool_call_id),
                    tool_name,
                    input,
                    started_at: IsoDateTime::now(),
                }
            };
            let _ = handle.events.send(event);
        }
        "tool_execution_update" => {
            let Some(tool_call_id) = pi_record_str(&record, "toolCallId") else {
                return;
            };
            let output = record.get("partialResult").cloned();
            let event = {
                let st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_ref() else {
                    return;
                };
                let Some(open) = turn.open_tools.get(tool_call_id) else {
                    return;
                };
                ProviderEvent::ToolCallUpdated {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id: open.item_id.clone(),
                    output,
                    status: ToolCallStatus::InProgress,
                    updated_at: IsoDateTime::now(),
                }
            };
            let _ = handle.events.send(event);
        }
        "tool_execution_end" => {
            let Some(tool_call_id) = pi_record_str(&record, "toolCallId") else {
                return;
            };
            let is_error = pi_record_bool(&record, "isError").unwrap_or(false);
            let output = record.get("result").cloned();
            let exit_code = output
                .as_ref()
                .and_then(|o| o.get("details"))
                .and_then(|d| pi_record_i64(d, "exitCode"))
                .and_then(|c| i32::try_from(c).ok());

            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                let item_id = turn
                    .open_tools
                    .remove(tool_call_id)
                    .map(|open| open.item_id)
                    .unwrap_or_else(TurnItemId::generate);
                let status = if turn.interrupted || pi_record_bool(&record, "aborted") == Some(true)
                {
                    ToolCallStatus::Cancelled
                } else if is_error {
                    ToolCallStatus::Failed
                } else {
                    ToolCallStatus::Completed
                };
                ProviderEvent::ToolCallCompleted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    output,
                    exit_code,
                    status,
                    completed_at: IsoDateTime::now(),
                }
            };
            let _ = handle.events.send(event);
        }
        "extension_ui_request" => {
            handle_extension_ui_request(handle, &record).await;
        }
        "auto_retry_start" => {
            debug!(
                attempt = record.get("attempt").and_then(serde_json::Value::as_u64),
                "Pi auto-retry started"
            );
        }
        "auto_retry_end" => {
            let success = pi_record_bool(&record, "success").unwrap_or(false);
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut() {
                if success {
                    turn.failure = None;
                } else {
                    turn.failure = Some(
                        pi_record_str(&record, "finalError")
                            .unwrap_or("Pi auto-retry failed.")
                            .to_owned(),
                    );
                }
            }
        }
        "agent_end" | "agent_settled" => {
            {
                let mut st = handle.state.lock().await;
                if let Some(turn) = st.active_turn.as_mut() {
                    if pi_record_bool(&record, "aborted") == Some(true) {
                        turn.native_aborted = true;
                    }
                    if turn.usage.is_none()
                        && let Some(usage) = extract_pi_agent_end_usage(&record)
                    {
                        turn.usage = Some(usage);
                    }
                }
            }
            handle.settle_active_turn(None, true).await;
        }
        _ => {}
    }
}

fn pi_usage_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_f64().filter(|v| *v >= 0.0).map(|v| v as u64))
}

fn parse_pi_usage(value: &Value) -> Option<TokenUsage> {
    let obj = value.as_object()?;
    let read = |keys: &[&str]| -> Option<u64> {
        keys.iter()
            .find_map(|key| obj.get(*key).and_then(pi_usage_u64))
    };
    let input = read(&["input", "inputTokens", "input_tokens"]);
    let output = read(&["output", "outputTokens", "output_tokens"]);
    let cache_read = read(&[
        "cacheRead",
        "cacheReadTokens",
        "cache_read_tokens",
        "cache_read",
    ]);
    let cache_write = read(&[
        "cacheWrite",
        "cacheWriteTokens",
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

fn accumulate_pi_usage(accumulator: &mut Option<TokenUsage>, delta: &TokenUsage) {
    match accumulator {
        Some(existing) => {
            existing.input_tokens += delta.input_tokens;
            existing.output_tokens += delta.output_tokens;
            existing.cache_read_tokens += delta.cache_read_tokens;
            existing.cache_write_tokens += delta.cache_write_tokens;
            existing.total_tokens += delta.total_tokens;
        }
        None => *accumulator = Some(*delta),
    }
}

fn extract_pi_agent_end_usage(record: &Value) -> Option<TokenUsage> {
    if let Some(usage) = record
        .get("usage")
        .and_then(parse_pi_usage)
        .or_else(|| {
            record
                .get("message")
                .and_then(|message| message.get("usage"))
                .and_then(parse_pi_usage)
        })
    {
        return Some(usage);
    }
    let messages = record.get("messages")?.as_array()?;
    let mut accumulated = None;
    for message in messages {
        if pi_record_str(message, "role") != Some("assistant") {
            continue;
        }
        if let Some(usage) = message.get("usage").and_then(parse_pi_usage) {
            accumulate_pi_usage(&mut accumulated, &usage);
        }
    }
    accumulated
}

async fn handle_extension_ui_request(handle: &PiSessionHandle, event: &Value) {
    let Some(method) = pi_record_str(event, "method") else {
        return;
    };
    if !matches!(method, "select" | "confirm" | "input" | "editor") {
        debug!(method, "ignoring non-interactive Pi extension UI request");
        return;
    }
    let Some(native_request_id) = pi_record_str(event, "id") else {
        return;
    };

    let title = pi_record_str(event, "title").unwrap_or(method);
    let message = pi_record_str(event, "message").map(ToOwned::to_owned);
    let approval_key = format!(
        "{}:{}{}",
        title.len(),
        title,
        message.as_deref().unwrap_or("")
    );

    if method == "confirm" {
        let already_approved = handle
            .state
            .lock()
            .await
            .session_approvals
            .contains(&approval_key);
        if already_approved {
            let _ = handle
                .conn
                .send(json!({
                    "type": "extension_ui_response",
                    "id": native_request_id,
                    "confirmed": true,
                }))
                .await;
            return;
        }
    }

    let request_id = RequestId::generate();
    let (kind, tool_name) = if method == "confirm" {
        pi_approval_request_kind(title)
    } else {
        (RuntimeRequestKind::UserInput, None)
    };

    let questions = if method == "confirm" {
        Vec::new()
    } else {
        let options = event
            .get("options")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let label = item
                            .as_str()
                            .map(ToOwned::to_owned)
                            .or_else(|| pi_record_str(item, "label").map(ToOwned::to_owned))?;
                        let description = item
                            .as_object()
                            .and_then(|_| pi_record_str(item, "description"))
                            .unwrap_or("")
                            .to_owned();
                        let value = item
                            .as_object()
                            .and_then(|_| pi_record_str(item, "value"))
                            .map(ToOwned::to_owned);
                        Some(UserInputOption {
                            label,
                            description,
                            value,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        vec![UserInputQuestion {
            id: native_request_id.to_owned(),
            header: title.to_owned(),
            question: message
                .clone()
                .or_else(|| pi_record_str(event, "placeholder").map(ToOwned::to_owned))
                .unwrap_or_else(|| title.to_owned()),
            options,
            allow_custom_answer: Some(method != "select"),
            multi_select: false,
        }]
    };

    let (thread_id, run_id) = {
        let mut st = handle.state.lock().await;
        let run_id = st
            .active_turn
            .as_ref()
            .map(|t| t.run_id.clone())
            .unwrap_or_else(RunId::generate);
        st.pending_requests.insert(
            request_id.clone(),
            PendingUiRequest {
                native_request_id: native_request_id.to_owned(),
                method: method.to_owned(),
                approval_key,
            },
        );
        (st.thread_id.clone(), run_id)
    };

    let _ = handle.events.send(ProviderEvent::RuntimeRequestOpened {
        thread_id,
        run_id,
        request_id,
        native_request_id: Some(native_request_id.to_owned()),
        kind,
        prompt: message.or_else(|| Some(title.to_owned())),
        reason: None,
        tool_name,
        input: None,
        questions,
        created_at: IsoDateTime::now(),
    });
}

fn pi_approval_request_kind(title: &str) -> (RuntimeRequestKind, Option<String>) {
    if let Some(tool) = title
        .strip_prefix("Allow ")
        .and_then(|s| s.strip_suffix('?'))
    {
        if PI_FILE_CHANGE_TOOLS.contains(&tool) {
            return (RuntimeRequestKind::FileChange, Some(tool.to_owned()));
        }
        return (RuntimeRequestKind::Command, Some(tool.to_owned()));
    }
    (RuntimeRequestKind::Command, None)
}

fn build_ui_response_payload(
    method: &str,
    native_request_id: &str,
    request_id: &RequestId,
    decision: Option<ApprovalDecision>,
    answers: Option<&Value>,
) -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    if method == "confirm" {
        match decision {
            Some(
                ApprovalDecision::Accept
                | ApprovalDecision::AcceptForSession
                | ApprovalDecision::AcceptAlways,
            ) => {
                map.insert("confirmed".to_owned(), json!(true));
            }
            Some(ApprovalDecision::Decline) => {
                map.insert("confirmed".to_owned(), json!(false));
            }
            Some(ApprovalDecision::Cancel) | None => {
                map.insert("cancelled".to_owned(), json!(true));
            }
        }
        return map;
    }

    let extracted = answers.and_then(|val| {
        if let Some(s) = val.as_str() {
            return Some(s);
        }
        let obj = val.as_object()?;
        obj.get(native_request_id)
            .or_else(|| obj.get(request_id.as_str()))
            .or_else(|| obj.get("value"))
            .and_then(Value::as_str)
    });

    if let Some(value) = extracted {
        map.insert("value".to_owned(), json!(value));
    } else {
        map.insert("cancelled".to_owned(), json!(true));
    }
    map
}
