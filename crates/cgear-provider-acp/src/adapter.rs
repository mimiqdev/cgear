//! Generic ACP v1 (+ optional `_meta.lody` v1) `ProviderAdapter` implementation.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::adapter::{
    LeadGatingPolicy, NativeForkAtTurnRequest, NativeForkAtTurnResult, ProviderAdapter,
    ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput, ProviderOpenSessionInput,
    ProviderOpenSessionOutput, ProviderRateLimitWindow, ProviderRespondRequestInput,
    ProviderStartTurnInput, ProviderSteerTurnInput, SessionActivityState, SessionOpenDisposition,
};
use cgear_contracts::ids::{
    IsoDateTime, ProviderInstanceId, RequestId, RunId, SessionId, ThreadId, TurnItemId,
};
use cgear_contracts::orchestration::{
    ApprovalDecision, ChatAttachment, RuntimeRequestKind, TokenUsage, ToolCallStatus,
};
use cgear_contracts::permissions::RuntimeMode;
use cgear_contracts::provider::{
    ModelSelection, ProviderCapabilities, ProviderDriverKind, ProviderModelInfo,
    ProviderOptionValue, ProviderStatus,
};
use cgear_contracts::settings::{McpServerConfig, McpTransport};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, oneshot};
use tracing::debug;

use crate::capabilities::{
    LodyCapabilities, LodySteeringTransport, acp_capabilities_from_initialize,
    base_acp_capabilities,
};
use crate::protocol::{
    ACP_DEFAULT_MODEL, PermissionDisposition, default_model_catalog, extract_compaction_reason,
    extract_model_catalog, extract_origin_project_path, find_mode_config_option_id,
    find_model_config_option_id, find_thinking_config_option, option_id_for_kind,
    parse_available_modes, parse_lody_activity_update, parse_lody_rate_limits_update,
    parse_lody_subagent_event, parse_lody_usage_update, parse_usage, permission_disposition,
    permission_response_for_decision,
};
use crate::rpc::{
    AcpIncomingEvent, AcpRpcConnection, AcpRpcError, AcpRpcSpawnOptions, DEFAULT_REQUEST_TIMEOUT,
    json_i32, json_str,
};

const CLIENT_INFO_NAME: &str = "c-gear";
const CLIENT_INFO_VERSION: &str = "0.1.0";
const ACP_PROTOCOL_VERSION: u64 = 1;
const LIST_MODELS_TIMEOUT: Duration = Duration::from_secs(15);
const CGEAR_MCP_URL_ENV: &str = "CGEAR_MCP_URL";
const CGEAR_MCP_BEARER_TOKEN_ENV: &str = "CGEAR_MCP_BEARER_TOKEN";
const ACP_MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const ACP_MAX_TEXT_ATTACHMENT_BYTES: u64 = 1024 * 1024;
const ACP_MAX_TOTAL_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Default)]
struct AcpPromptCapabilities {
    image: bool,
    embedded_context: bool,
}

impl AcpPromptCapabilities {
    fn from_initialize(response: &Value) -> Self {
        let caps = response.pointer("/agentCapabilities/promptCapabilities");
        Self {
            image: caps
                .and_then(|c| c.get("image"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            embedded_context: caps
                .and_then(|c| c.get("embeddedContext"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }
}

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
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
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

fn is_text_document(mime: &str, name: &str) -> bool {
    if mime.starts_with("text/")
        || matches!(
            mime,
            "application/json"
                | "application/ld+json"
                | "application/xml"
                | "application/javascript"
                | "application/typescript"
                | "application/x-yaml"
                | "application/x-sh"
        )
    {
        return true;
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "txt"
            | "md"
            | "mdx"
            | "json"
            | "jsonl"
            | "yaml"
            | "yml"
            | "toml"
            | "xml"
            | "csv"
            | "tsv"
            | "js"
            | "jsx"
            | "ts"
            | "tsx"
            | "html"
            | "css"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "swift"
            | "c"
            | "h"
            | "cpp"
            | "sh"
            | "sql"
            | "log"
            | "diff"
            | "patch"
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

fn resolve_verified_attachment_path(
    raw_path: &str,
    cwd: Option<&str>,
    name: &str,
) -> Result<(String, u64), ProviderAdapterError> {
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
    let path_str = canonical.to_str().ok_or_else(|| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` path is not valid UTF-8"
        ))
    })?;
    Ok((path_str.to_owned(), meta.len()))
}

fn file_uri_from_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 8);
    out.push_str("file://");
    for &byte in path.as_bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/');
        if safe {
            out.push(byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn read_bounded_bytes(path: &str, limit: u64, name: &str) -> Result<Vec<u8>, ProviderAdapterError> {
    let file = std::fs::File::open(path).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` could not be opened at `{path}`: {err}"
        ))
    })?;
    let mut bytes = Vec::new();
    let mut limited = file.take(limit + 1);
    limited.read_to_end(&mut bytes).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` could not be read at `{path}`: {err}"
        ))
    })?;
    Ok(bytes)
}

fn decode_text_document(bytes: &[u8]) -> Option<String> {
    let text = if bytes.starts_with(&[0xFF, 0xFE]) {
        let rest = &bytes[2..];
        if !rest.len().is_multiple_of(2) {
            return None;
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16(&units).ok()?
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let rest = &bytes[2..];
        if !rest.len().is_multiple_of(2) {
            return None;
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16(&units).ok()?
    } else {
        let utf8 = std::str::from_utf8(bytes).ok()?;
        utf8.strip_prefix('\u{FEFF}').unwrap_or(utf8).to_owned()
    };
    if text.contains('\0') {
        return None;
    }
    Some(text)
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

fn build_acp_prompt_blocks(
    text: &str,
    attachments: &[ChatAttachment],
    cwd: Option<&str>,
    prompt_caps: AcpPromptCapabilities,
) -> Result<Vec<Value>, ProviderAdapterError> {
    let mut prompt_text = text.to_owned();
    let mut native_blocks = Vec::new();
    let mut total_bytes: u64 = 0;

    for attachment in attachments {
        let mime = normalize_mime_type(&attachment.mime_type);
        let effective_mime = if mime.is_empty() {
            "application/octet-stream"
        } else {
            mime.as_str()
        };
        let inline_b64 = attachment
            .data_base64
            .as_deref()
            .map(clean_base64_payload)
            .filter(|s| !s.is_empty());

        if is_supported_native_image_mime(&mime) {
            if !prompt_caps.image {
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "ACP agent does not advertise image prompt capability for image attachment `{}`",
                    attachment.name
                )));
            }
            if let Some(payload) = inline_b64 {
                let size = estimated_decoded_base64_bytes(payload);
                if size > ACP_MAX_IMAGE_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte limit",
                        attachment.name, ACP_MAX_IMAGE_BYTES
                    )));
                }
                if total_bytes.saturating_add(size) > ACP_MAX_TOTAL_ATTACHMENT_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte total attachment limit",
                        attachment.name, ACP_MAX_TOTAL_ATTACHMENT_BYTES
                    )));
                }
                total_bytes = total_bytes.saturating_add(size);
                native_blocks.push(json!({
                    "type": "image",
                    "data": payload,
                    "mimeType": effective_mime,
                }));
            } else if let Some(raw_path) = attachment.file_path.as_deref() {
                let (verified, size) =
                    resolve_verified_attachment_path(raw_path, cwd, &attachment.name)?;
                if size > ACP_MAX_IMAGE_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte limit",
                        attachment.name, ACP_MAX_IMAGE_BYTES
                    )));
                }
                if total_bytes.saturating_add(size) > ACP_MAX_TOTAL_ATTACHMENT_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte total attachment limit",
                        attachment.name, ACP_MAX_TOTAL_ATTACHMENT_BYTES
                    )));
                }
                let bytes =
                    read_bounded_bytes(&verified, ACP_MAX_IMAGE_BYTES, &attachment.name)?;
                let actual = bytes.len() as u64;
                if actual > ACP_MAX_IMAGE_BYTES
                    || total_bytes.saturating_add(actual) > ACP_MAX_TOTAL_ATTACHMENT_BYTES
                {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` changed while reading and exceeds limits",
                        attachment.name
                    )));
                }
                total_bytes = total_bytes.saturating_add(actual);
                native_blocks.push(json!({
                    "type": "image",
                    "data": base64_encode(&bytes),
                    "mimeType": effective_mime,
                }));
            } else {
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "image attachment `{}` is unavailable: no file path or image payload",
                    attachment.name
                )));
            }
            continue;
        }

        let Some(raw_path) = attachment.file_path.as_deref() else {
            return if inline_b64.is_some() {
                Err(ProviderAdapterError::TurnStartFailed(format!(
                    "ACP adapter does not support inline `{effective_mime}` attachment `{}` without a verified file path",
                    attachment.name
                )))
            } else {
                Err(ProviderAdapterError::TurnStartFailed(format!(
                    "attachment `{}` is unavailable: no file path or inline payload",
                    attachment.name
                )))
            };
        };

        let (verified, size) = resolve_verified_attachment_path(raw_path, cwd, &attachment.name)?;
        append_attachment_note(&mut prompt_text, &attachment.name, &verified);

        if !prompt_caps.embedded_context {
            continue;
        }

        if mime == "application/pdf" {
            if size <= ACP_MAX_TOTAL_ATTACHMENT_BYTES
                && total_bytes.saturating_add(size) <= ACP_MAX_TOTAL_ATTACHMENT_BYTES
            {
                total_bytes = total_bytes.saturating_add(size);
                native_blocks.push(json!({
                    "type": "resource_link",
                    "uri": file_uri_from_path(&verified),
                    "name": attachment.name,
                    "mimeType": "application/pdf",
                    "size": size,
                }));
            }
            continue;
        }

        if is_text_document(&mime, &attachment.name)
            && size <= ACP_MAX_TEXT_ATTACHMENT_BYTES
            && total_bytes.saturating_add(size) <= ACP_MAX_TOTAL_ATTACHMENT_BYTES
        {
            let bytes =
                read_bounded_bytes(&verified, ACP_MAX_TEXT_ATTACHMENT_BYTES, &attachment.name)?;
            let actual = bytes.len() as u64;
            if actual > ACP_MAX_TEXT_ATTACHMENT_BYTES
                || total_bytes.saturating_add(actual) > ACP_MAX_TOTAL_ATTACHMENT_BYTES
            {
                continue;
            }
            let Some(decoded) = decode_text_document(&bytes) else {
                continue;
            };
            total_bytes = total_bytes.saturating_add(actual);
            native_blocks.push(json!({
                "type": "resource",
                "resource": {
                    "uri": file_uri_from_path(&verified),
                    "mimeType": effective_mime,
                    "text": decoded,
                },
            }));
        }
    }

    let mut prompt = vec![json!({
        "type": "text",
        "text": prompt_text,
    })];
    prompt.extend(native_blocks);
    Ok(prompt)
}

#[derive(Debug, Clone)]
pub struct AcpAdapterConfig {
    pub instance_id: ProviderInstanceId,
    pub display_name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub default_model: Option<String>,
    pub origin_project_path: Option<String>,
    pub request_timeout: Duration,
}

fn resolve_command_path(command: String) -> String {
    let trimmed = command.trim();
    let path = Path::new(trimmed);
    if !trimmed.is_empty()
        && !path.is_absolute()
        && trimmed.chars().any(std::path::is_separator)
        && let Ok(cwd) = std::env::current_dir()
    {
        return cwd.join(path).to_string_lossy().into_owned();
    }
    trimmed.to_owned()
}

impl AcpAdapterConfig {
    pub fn new(instance_id: ProviderInstanceId, command: impl Into<String>) -> Self {
        let display_name = instance_id.as_str().to_owned();
        Self {
            instance_id,
            display_name,
            command: resolve_command_path(command.into()),
            args: Vec::new(),
            env: BTreeMap::new(),
            default_model: None,
            origin_project_path: None,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
        }
    }

    pub fn with_display_name(mut self, name: impl Into<String>) -> Self {
        self.display_name = name.into();
        self
    }

    pub fn with_args(mut self, args: Vec<String>) -> Self {
        self.args = args;
        self
    }

    pub fn with_env(mut self, env: BTreeMap<String, String>) -> Self {
        self.env = env;
        self
    }

    pub fn with_default_model(mut self, model: Option<String>) -> Self {
        self.default_model = model;
        self
    }

    pub fn with_origin_project_path(mut self, path: Option<String>) -> Self {
        self.origin_project_path = path;
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }
}

/// Probes whether the configured ACP command exists and is executable.
pub async fn probe_status_with_timeout(
    command: &str,
    env: &BTreeMap<String, String>,
    _timeout: Duration,
) -> ProviderStatus {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return ProviderStatus::Error {
            message: "ACP command path is empty".to_owned(),
        };
    }
    if trimmed.chars().any(std::path::is_separator) {
        let path = Path::new(trimmed);
        match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if meta.permissions().mode() & 0o111 == 0 {
                        return ProviderStatus::Error {
                            message: format!("ACP command `{trimmed}` is not executable"),
                        };
                    }
                }
                ProviderStatus::Ready
            }
            Ok(_) => ProviderStatus::Error {
                message: format!("ACP command `{trimmed}` is not a regular file"),
            },
            Err(err) => ProviderStatus::Error {
                message: format!("ACP command `{trimmed}` is not accessible: {err}"),
            },
        }
    } else {
        let path_var = env
            .get("PATH")
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os("PATH"));
        if let Some(paths) = path_var {
            for dir in std::env::split_paths(&paths) {
                let candidate = dir.join(trimmed);
                if let Ok(meta) = std::fs::metadata(&candidate)
                    && meta.is_file()
                {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        if meta.permissions().mode() & 0o111 == 0 {
                            continue;
                        }
                    }
                    return ProviderStatus::Ready;
                }
            }
        }
        ProviderStatus::Error {
            message: format!("ACP command `{trimmed}` was not found on PATH"),
        }
    }
}

struct OpenToolCall {
    item_id: TurnItemId,
    kind: String,
    output: Option<Value>,
    exit_code: Option<i32>,
}

struct PendingPermissionRequest {
    native_id: Value,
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
    native_turn_id: Option<String>,
    interrupted: bool,
    in_flight_prompts: usize,
    pending_failure: Option<(String, Option<String>)>,
    current_stream: Option<(StreamKind, TurnItemId)>,
    plan_item_id: Option<TurnItemId>,
    open_tools: HashMap<String, OpenToolCall>,
    usage: Option<TokenUsage>,
    prompt_usage: Option<TokenUsage>,
}

impl ActiveTurnState {
    fn new(thread_id: ThreadId, run_id: RunId) -> Self {
        Self {
            thread_id,
            run_id,
            native_turn_id: None,
            interrupted: false,
            in_flight_prompts: 1,
            pending_failure: None,
            current_stream: None,
            plan_item_id: None,
            open_tools: HashMap::new(),
            usage: None,
            prompt_usage: None,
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
    lead_gating: Option<LeadGatingPolicy>,
    available_modes: Vec<String>,
    current_mode: Option<String>,
    config_options: Vec<Value>,
    initial_model_id: Option<String>,
    applied_model: Option<String>,
    applied_thought_level: Option<String>,
    pending_developer_instructions: Option<String>,
    prompt_capabilities: AcpPromptCapabilities,
    lody: LodyCapabilities,
    active_turn: Option<ActiveTurnState>,
    pending_requests: HashMap<RequestId, PendingPermissionRequest>,
    closed_emitted: bool,
}

struct AcpSessionHandle {
    instance_id: ProviderInstanceId,
    conn: Arc<AcpRpcConnection>,
    state: Arc<Mutex<SessionState>>,
    events: mpsc::UnboundedSender<ProviderEvent>,
    flush_tx: mpsc::UnboundedSender<oneshot::Sender<()>>,
    cached_rate_limits: Arc<RwLock<Option<Vec<ProviderRateLimitWindow>>>>,
}

impl AcpSessionHandle {
    async fn flush_event_pump(&self) {
        let (tx, rx) = oneshot::channel();
        if self.flush_tx.send(tx).is_ok() {
            let _ = rx.await;
        }
    }

    fn take_settled_turn_events(
        st: &mut SessionState,
        expected_run_id: Option<&RunId>,
        failure: Option<String>,
        code: Option<String>,
    ) -> Option<(Vec<ProviderEvent>, Vec<Value>)> {
        let matches = match (&st.active_turn, expected_run_id) {
            (Some(turn), Some(run_id)) => &turn.run_id == run_id,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if !matches {
            return None;
        }
        let mut turn = st.active_turn.take()?;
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
                native_turn_id: turn.native_turn_id,
                message,
                code,
                retryable: false,
                failed_at: now,
            });
        } else {
            let latest_context_tokens = turn.usage.as_ref().and_then(|u| u.context_tokens);
            let usage = match turn.prompt_usage.take() {
                Some(mut prompt_usage) => {
                    if latest_context_tokens.is_some() {
                        prompt_usage.context_tokens = latest_context_tokens;
                    }
                    Some(prompt_usage)
                }
                None => turn.usage.take(),
            };
            out.push(ProviderEvent::TurnSettled {
                thread_id: turn.thread_id,
                run_id: turn.run_id,
                native_turn_id: turn.native_turn_id,
                summary: if interrupted {
                    Some("Interrupted".to_owned())
                } else {
                    None
                },
                usage,
                completed_at: now,
            });
        }

        Some((out, cancel_ids))
    }

    async fn dispatch_settled_events(
        &self,
        to_emit: Vec<ProviderEvent>,
        cancel_ids: Vec<Value>,
        cancel_pending_on_wire: bool,
    ) {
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

    async fn settle_active_turn(
        &self,
        expected_run_id: Option<&RunId>,
        failure: Option<String>,
        code: Option<String>,
        cancel_pending_on_wire: bool,
    ) {
        let taken = {
            let mut st = self.state.lock().await;
            Self::take_settled_turn_events(&mut st, expected_run_id, failure, code)
        };
        if let Some((to_emit, cancel_ids)) = taken {
            self.dispatch_settled_events(to_emit, cancel_ids, cancel_pending_on_wire)
                .await;
        }
    }

    async fn emit_session_closed_once(&self, reason: Option<String>) {
        let events = {
            let mut st = self.state.lock().await;
            if st.closed_emitted {
                return;
            }
            st.closed_emitted = true;
            let mut out = Vec::with_capacity(2);
            if st.lody.session_activity {
                out.push(ProviderEvent::SessionActivityChanged {
                    session_id: st.session_id.clone(),
                    thread_id: st.thread_id.clone(),
                    state: SessionActivityState::Idle,
                    background_task_count: 0,
                });
            }
            out.push(ProviderEvent::SessionClosed {
                session_id: st.session_id.clone(),
                thread_id: st.thread_id.clone(),
                reason,
                closed_at: IsoDateTime::now(),
            });
            out
        };
        for event in events {
            let _ = self.events.send(event);
        }
    }
}

fn add_token_usage(existing: Option<TokenUsage>, next: TokenUsage) -> TokenUsage {
    match existing {
        None => next,
        Some(prev) => prev.accumulate(next),
    }
}

fn payload_has_explicit_context(value: &Value) -> bool {
    let target = value.get("usage").unwrap_or(value);
    target.as_object().is_some_and(|obj| {
        [
            "used",
            "contextUsed",
            "context_used",
            "contextTokens",
            "context_tokens",
        ]
        .iter()
        .any(|k| {
            obj.get(*k)
                .is_some_and(|v| v.as_u64().is_some() || v.as_f64().is_some_and(|f| f >= 0.0))
        })
    })
}

fn record_usage_update(
    turn: &mut ActiveTurnState,
    mut usage: TokenUsage,
    has_explicit_context: bool,
) {
    if let Some(prev) = turn.usage {
        let has_cumulative = usage.input_tokens > 0
            || usage.output_tokens > 0
            || usage.cache_read_tokens > 0
            || usage.cache_write_tokens > 0
            || usage.total_tokens > 0;
        if !has_cumulative {
            usage.input_tokens = prev.input_tokens;
            usage.output_tokens = prev.output_tokens;
            usage.cache_read_tokens = prev.cache_read_tokens;
            usage.cache_write_tokens = prev.cache_write_tokens;
            usage.total_tokens = prev.total_tokens;
        }
        if !has_explicit_context || usage.context_tokens.is_none() {
            usage.context_tokens = prev.context_tokens.or(usage.context_tokens);
        }
    }
    turn.usage = Some(usage);
}

fn extract_native_turn_id(resp: &Value) -> Option<String> {
    json_str(resp, "turnId")
        .or_else(|| json_str(resp, "turn_id"))
        .or_else(|| resp.pointer("/_meta/lody/turnId").and_then(Value::as_str))
        .or_else(|| resp.pointer("/_meta/lody/turn_id").and_then(Value::as_str))
        .or_else(|| json_str(resp, "id"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn spawn_prompt_completion(
    prompt_handle: Arc<AcpSessionHandle>,
    run_id: RunId,
    key: String,
    rx: oneshot::Receiver<Result<Value, AcpRpcError>>,
) {
    tokio::spawn(async move {
        let result = prompt_handle.conn.await_response(&key, rx).await;
        prompt_handle.flush_event_pump().await;

        let taken = {
            let mut st = prompt_handle.state.lock().await;
            let Some(turn) = st.active_turn.as_mut() else {
                return;
            };
            if turn.run_id != run_id {
                return;
            }
            turn.in_flight_prompts = turn.in_flight_prompts.saturating_sub(1);
            let mut settle_now = false;
            match result {
                Ok(resp) => {
                    let stop_reason = json_str(&resp, "stopReason").unwrap_or("end_turn");
                    if let Some(turn_id) = extract_native_turn_id(&resp) {
                        turn.native_turn_id = Some(turn_id);
                    }
                    if let Some(usage) = parse_usage(&resp) {
                        turn.prompt_usage = Some(add_token_usage(turn.prompt_usage.take(), usage));
                    }
                    if stop_reason == "cancelled" {
                        turn.interrupted = true;
                        settle_now = true;
                    }
                }
                Err(err) => {
                    if !turn.interrupted {
                        let code = match &err {
                            AcpRpcError::Remote { code, .. } => code.map(|c| c.to_string()),
                            _ => None,
                        };
                        turn.pending_failure
                            .get_or_insert_with(|| (err.to_string(), code));
                    }
                }
            }

            if turn.in_flight_prompts == 0 || settle_now {
                let (failure, code) = if turn.interrupted {
                    (None, None)
                } else if let Some((message, code)) = turn.pending_failure.take() {
                    (Some(message), code)
                } else {
                    (None, None)
                };
                AcpSessionHandle::take_settled_turn_events(&mut st, Some(&run_id), failure, code)
            } else {
                None
            }
        };

        if let Some((to_emit, cancel_ids)) = taken {
            prompt_handle
                .dispatch_settled_events(to_emit, cancel_ids, true)
                .await;
        }
    });
}

fn validate_initialize_protocol_version(init_response: &Value) -> Result<(), ProviderAdapterError> {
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

#[derive(Debug, Clone, Copy, Default)]
struct AcpMcpCapabilities {
    http: bool,
    #[allow(dead_code)]
    sse: bool,
}

impl AcpMcpCapabilities {
    fn from_initialize(response: &Value) -> Self {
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

fn build_builtin_mcp_servers(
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

fn build_mcp_servers(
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

fn build_session_meta(origin_project_path: Option<&str>) -> Option<Value> {
    let path = origin_project_path
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(json!({
        "lody": {
            "worktreeProject": {
                "originProjectPath": path,
            }
        }
    }))
}

fn runtime_mode_to_acp_mode(mode: RuntimeMode, available_modes: &[String]) -> Option<String> {
    let candidates: &[&str] = match mode {
        RuntimeMode::FullAccess => &["yolo", "bypass", "full-access", "default"],
        RuntimeMode::AutoAcceptEdits => &["auto_edit", "acceptEdits", "default"],
        RuntimeMode::Auto => &["auto", "default"],
        RuntimeMode::ApprovalRequired => &["default", "ask", "manual"],
    };
    candidates
        .iter()
        .find(|cand| available_modes.iter().any(|m| m == **cand))
        .map(|s| (*s).to_owned())
}

pub struct AcpProviderAdapter {
    config: AcpAdapterConfig,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>,
    negotiated_capabilities: Arc<RwLock<Option<ProviderCapabilities>>>,
    negotiated_lody: Arc<RwLock<LodyCapabilities>>,
    cached_rate_limits: Arc<RwLock<Option<Vec<ProviderRateLimitWindow>>>>,
}

impl AcpProviderAdapter {
    pub fn new(config: AcpAdapterConfig) -> Self {
        Self {
            config,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            negotiated_capabilities: Arc::new(RwLock::new(None)),
            negotiated_lody: Arc::new(RwLock::new(LodyCapabilities::default())),
            cached_rate_limits: Arc::new(RwLock::new(None)),
        }
    }

    pub fn config(&self) -> &AcpAdapterConfig {
        &self.config
    }

    pub fn negotiated_lody(&self) -> LodyCapabilities {
        self.negotiated_lody
            .read()
            .map(|g| *g)
            .unwrap_or_default()
    }

    fn record_initialize_capabilities(&self, init_response: &Value) -> LodyCapabilities {
        let (caps, lody) = acp_capabilities_from_initialize(init_response);
        if let Ok(mut guard) = self.negotiated_capabilities.write() {
            *guard = Some(caps);
        }
        if let Ok(mut guard) = self.negotiated_lody.write() {
            *guard = lody;
        }
        lody
    }

    fn merged_env(&self, extra: &BTreeMap<String, String>) -> BTreeMap<String, String> {
        let mut env = self.config.env.clone();
        for (k, v) in extra {
            env.insert(k.clone(), v.clone());
        }
        env
    }

    fn spawn_options(
        &self,
        cwd: Option<PathBuf>,
        env: BTreeMap<String, String>,
    ) -> AcpRpcSpawnOptions {
        let mut opts = AcpRpcSpawnOptions::new(&self.config.command, self.config.args.clone());
        opts.cwd = cwd;
        opts.env = env;
        opts
    }

    async fn get_session(
        &self,
        session_id: &SessionId,
    ) -> Result<Arc<AcpSessionHandle>, ProviderAdapterError> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                ProviderAdapterError::SessionClosed(format!(
                    "ACP session `{session_id}` is not open"
                ))
            })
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

        let Some(target) = runtime_mode_to_acp_mode(runtime_mode, &available_modes) else {
            handle.state.lock().await.runtime_mode = runtime_mode;
            return Ok(());
        };

        if current_mode.as_deref() == Some(target.as_str()) {
            handle.state.lock().await.runtime_mode = runtime_mode;
            return Ok(());
        }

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
        } else {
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
        let (native_session_id, model_config_id, initial_model_id, applied_model) = {
            let st = handle.state.lock().await;
            (
                st.native_session_id.clone(),
                find_model_config_option_id(&st.config_options),
                st.initial_model_id.clone(),
                st.applied_model.clone(),
            )
        };

        let raw_model = selection.model.trim();
        let wants_default =
            raw_model.is_empty() || raw_model == ACP_DEFAULT_MODEL || raw_model == "default";

        let target_model: Option<String> = if wants_default {
            if applied_model == initial_model_id {
                None
            } else if let Some(ref initial) = initial_model_id {
                Some(initial.clone())
            } else {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "cannot restore default ACP model because the initial model ID is unknown"
                        .into(),
                ));
            }
        } else if applied_model.as_deref() == Some(raw_model) {
            None
        } else {
            Some(raw_model.to_owned())
        };

        if let Some(model_to_apply) = target_model {
            let result = if let Some(config_id) = model_config_id {
                handle
                    .conn
                    .request_with_timeout(
                        "session/set_config_option",
                        json!({
                            "sessionId": native_session_id,
                            "configId": config_id,
                            "value": model_to_apply,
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
                            "modelId": model_to_apply,
                        }),
                        self.config.request_timeout,
                    )
                    .await
            };

            match result {
                Ok(resp) => {
                    let mut st = handle.state.lock().await;
                    st.applied_model = Some(model_to_apply);
                    if let Some(opts) = resp.get("configOptions").and_then(Value::as_array) {
                        st.config_options = opts.clone();
                        st.applied_thought_level = find_thinking_config_option(&st.config_options)
                            .and_then(|(_, opt)| json_str(opt, "currentValue").map(ToOwned::to_owned));
                    }
                }
                Err(err) => {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "failed to select ACP model `{model_to_apply}`: {err}"
                    )));
                }
            }
        }

        // Recompute thinking/reasoning option ID and current value after any model switch.
        let (thinking_config_id, current_thought) = {
            let st = handle.state.lock().await;
            let opt = find_thinking_config_option(&st.config_options);
            let id = opt.as_ref().map(|(id, _)| id.clone());
            let current = opt
                .and_then(|(_, opt)| json_str(opt, "currentValue").map(ToOwned::to_owned))
                .or_else(|| st.applied_thought_level.clone());
            (id, current)
        };

        let requested_thought = selection.options.iter().find_map(|opt| {
            let matches_id = thinking_config_id
                .as_deref()
                .is_some_and(|id| opt.id == id)
                || opt.id == "thought_level"
                || opt.id == "thinking";
            if matches_id {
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
            && current_thought.as_deref() != Some(level.as_str())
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
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "failed to set ACP reasoning option `{config_id}` to `{level}`: {err}"
                    )));
                }
            }
        }

        Ok(())
    }

    async fn find_session_for_fork(
        &self,
        req: &NativeForkAtTurnRequest,
    ) -> Option<Arc<AcpSessionHandle>> {
        let map = self.sessions.lock().await;
        if let Some(ref sid) = req.source_session_id
            && let Some(handle) = map.get(sid)
        {
            return Some(Arc::clone(handle));
        }
        for handle in map.values() {
            if let Ok(st) = handle.state.try_lock()
                && st.native_session_id == req.source_native_thread_id
            {
                return Some(Arc::clone(handle));
            }
        }
        None
    }
}

#[async_trait]
impl ProviderAdapter for AcpProviderAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.config.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Acp
    }

    fn capabilities(&self) -> ProviderCapabilities {
        if let Ok(guard) = self.negotiated_capabilities.read()
            && let Some(caps) = guard.as_ref()
        {
            return caps.clone();
        }
        base_acp_capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        let probe_cwd = std::env::temp_dir();
        let options = self.spawn_options(Some(probe_cwd.clone()), self.config.env.clone());
        let (conn, _rx) = AcpRpcConnection::spawn(options)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;

        let result = async {
            let init_resp = conn
                .request_with_timeout("initialize", initialize_params(), LIST_MODELS_TIMEOUT)
                .await
                .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
            validate_initialize_protocol_version(&init_resp)?;
            self.record_initialize_capabilities(&init_resp);
            let session_resp = conn
                .request_with_timeout(
                    "session/new",
                    json!({
                        "cwd": probe_cwd.to_string_lossy(),
                        "mcpServers": [],
                    }),
                    LIST_MODELS_TIMEOUT,
                )
                .await
                .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
            Ok::<Value, ProviderAdapterError>(session_resp)
        }
        .await;

        conn.terminate().await;

        let session_resp = result?;
        if json_str(&session_resp, "sessionId").is_none_or(|s| s.trim().is_empty()) {
            return Err(ProviderAdapterError::SessionOpenFailed(
                "session/new response missing sessionId".into(),
            ));
        }
        let catalog = extract_model_catalog(&session_resp, self.config.default_model.as_deref());
        if catalog.is_empty() {
            Ok(default_model_catalog(self.config.default_model.as_deref()))
        } else {
            Ok(catalog)
        }
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        let merged_env = self.merged_env(&input.runtime_policy.env);
        let cwd_str = input.runtime_policy.cwd.clone().unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| ".".to_owned())
        });

        let origin_project_path =
            extract_origin_project_path(self.config.origin_project_path.as_deref(), &merged_env);
        let session_meta = build_session_meta(origin_project_path.as_deref());

        let is_lead =
            input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);

        let options = self.spawn_options(Some(PathBuf::from(&cwd_str)), merged_env.clone());
        let (conn, mut incoming_rx) = AcpRpcConnection::spawn(options)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
        let conn = Arc::new(conn);

        let init_response = match conn
            .request_with_timeout("initialize", initialize_params(), self.config.request_timeout)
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
        let lody = self.record_initialize_capabilities(&init_response);

        let mcp_servers = if is_lead {
            build_builtin_mcp_servers(&merged_env, mcp_capabilities)
        } else {
            build_mcp_servers(&merged_env, &input.extra_mcp_servers, mcp_capabilities)
        };

        let (native_session_id, session_response, disposition) = if let Some(requested_id) = input
            .native_thread_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let mut load_params = json!({
                "sessionId": requested_id,
                "cwd": cwd_str,
                "mcpServers": mcp_servers,
            });
            if let Some(meta) = &session_meta {
                load_params["_meta"] = meta.clone();
            }
            match conn
                .request_with_timeout("session/load", load_params, self.config.request_timeout)
                .await
            {
                Ok(resp) => {
                    let sid = json_str(&resp, "sessionId")
                        .unwrap_or(requested_id)
                        .to_owned();
                    (sid, resp, SessionOpenDisposition::Resumed)
                }
                Err(err) => {
                    conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "session/load failed for `{requested_id}`: {err}"
                    )));
                }
            }
        } else {
            let mut new_params = json!({
                "cwd": cwd_str,
                "mcpServers": mcp_servers,
            });
            if let Some(meta) = &session_meta {
                new_params["_meta"] = meta.clone();
            }
            match conn
                .request_with_timeout("session/new", new_params, self.config.request_timeout)
                .await
            {
                Ok(resp) => match json_str(&resp, "sessionId").map(ToOwned::to_owned) {
                    Some(sid) => (sid, resp, SessionOpenDisposition::Created),
                    None => {
                        conn.terminate().await;
                        return Err(ProviderAdapterError::SessionOpenFailed(
                            "session/new response missing sessionId".into(),
                        ));
                    }
                },
                Err(err) => {
                    conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "session/new failed: {err}"
                    )));
                }
            }
        };

        let available_modes = parse_available_modes(&session_response);
        let mut config_options = session_response
            .get("configOptions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut current_mode = session_response
            .get("modes")
            .and_then(|m| json_str(m, "currentModeId"))
            .map(ToOwned::to_owned);

        // Drain any replay frames emitted during `session/load` before starting the live event pump
        // so historical chunks never contaminate a subsequent turn.
        if disposition == SessionOpenDisposition::Resumed {
            let mut cancel_replay_reqs = Vec::new();
            while let Ok(ev) = incoming_rx.try_recv() {
                match ev {
                    AcpIncomingEvent::Notification { method, params } => {
                        if method == "session/update"
                            && let Some(update) = params.get("update")
                        {
                            match json_str(update, "sessionUpdate") {
                                Some("config_option_update") => {
                                    if let Some(opts) =
                                        update.get("configOptions").and_then(Value::as_array)
                                    {
                                        config_options = opts.clone();
                                    }
                                }
                                Some("current_mode_update") => {
                                    if let Some(mode_id) = json_str(update, "currentModeId") {
                                        current_mode = Some(mode_id.to_owned());
                                    }
                                }
                                _ => {}
                            }
                        } else if method == "_lody/rate_limits/update"
                            && lody.rate_limits
                            && let Some((windows, _)) = parse_lody_rate_limits_update(
                                self.config.instance_id.clone(),
                                &params,
                            )
                            && let Ok(mut guard) = self.cached_rate_limits.write()
                        {
                            *guard = Some(windows);
                        }
                    }
                    AcpIncomingEvent::Request { id, method, .. } => {
                        if method == "session/request_permission" {
                            cancel_replay_reqs.push(id);
                        }
                    }
                }
            }
            for id in cancel_replay_reqs {
                let _ = conn
                    .respond(id, json!({ "outcome": { "outcome": "cancelled" } }))
                    .await;
            }
        }
        let initial_model = find_model_config_option_id(&config_options)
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

        let pending_developer_instructions = if disposition == SessionOpenDisposition::Created {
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
            lead_gating: input.runtime_policy.lead_gating,
            available_modes,
            current_mode,
            config_options,
            initial_model_id: initial_model.clone(),
            applied_model: initial_model,
            applied_thought_level: None,
            pending_developer_instructions,
            prompt_capabilities,
            lody,
            active_turn: None,
            pending_requests: HashMap::new(),
            closed_emitted: false,
        }));

        let handle = Arc::new(AcpSessionHandle {
            instance_id: self.config.instance_id.clone(),
            conn: Arc::clone(&conn),
            state,
            events,
            flush_tx,
            cached_rate_limits: Arc::clone(&self.cached_rate_limits),
        });

        let pump_handle = Arc::clone(&handle);
        let pump_sessions = Arc::downgrade(&self.sessions);
        let pump_session_id = input.session_id.clone();
        tokio::spawn(async move {
            run_event_pump(
                pump_handle,
                incoming_rx,
                flush_rx,
                pump_sessions,
                pump_session_id,
            )
            .await;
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

        Ok(ProviderOpenSessionOutput {
            native_thread_id: native_session_id,
            disposition,
        })
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;

        {
            let st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a turn is already active on this ACP session".into(),
                ));
            }
        }

        self.apply_mode(&handle, input.runtime_policy.runtime_mode)
            .await
            .map_err(|err| ProviderAdapterError::TurnStartFailed(err.to_string()))?;
        self.apply_model_selection(&handle, &input.model_selection)
            .await?;

        let (prompt_capabilities, pending_instructions_preview) = {
            let st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a turn is already active on this ACP session".into(),
                ));
            }
            (
                st.prompt_capabilities,
                st.pending_developer_instructions.clone(),
            )
        };

        let effective_text = match pending_instructions_preview.as_deref() {
            Some(instructions) if instructions.starts_with("<cgear_instructions>") => {
                format!("{instructions}\n\n{}", input.message.text)
            }
            Some(instructions) => {
                format!(
                    "<cgear_instructions>\n{instructions}\n</cgear_instructions>\n\n{}",
                    input.message.text
                )
            }
            None => input.message.text.clone(),
        };

        // Build and validate prompt blocks (including attachment capability checks) before
        // opening the active turn so rejected attachments leave session state untouched.
        let prompt_blocks = build_acp_prompt_blocks(
            &effective_text,
            &input.attachments,
            input.runtime_policy.cwd.as_deref(),
            prompt_capabilities,
        )?;

        let (native_session_id, pending_instructions) = {
            let mut st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a turn is already active on this ACP session".into(),
                ));
            }
            let prev = st.pending_developer_instructions.take();
            st.active_turn = Some(ActiveTurnState::new(
                input.thread_id.clone(),
                input.run_id.clone(),
            ));
            (st.native_session_id.clone(), prev)
        };

        let prompt_params = json!({
            "sessionId": native_session_id,
            "prompt": prompt_blocks,
        });

        let (key, rx) = match handle
            .conn
            .register_and_send("session/prompt", prompt_params)
            .await
        {
            Ok(registered) => registered,
            Err(err) => {
                let mut st = handle.state.lock().await;
                if st
                    .active_turn
                    .as_ref()
                    .is_some_and(|t| t.run_id == input.run_id)
                {
                    st.active_turn = None;
                }
                st.pending_developer_instructions = pending_instructions;
                return Err(ProviderAdapterError::TurnStartFailed(err.to_string()));
            }
        };

        let _ = handle.events.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id,
            run_id: input.run_id.clone(),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        });

        spawn_prompt_completion(Arc::clone(&handle), input.run_id, key, rx);
        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let (native_session_id, steering) = {
            let st = handle.state.lock().await;
            let Some(turn) = st.active_turn.as_ref() else {
                return Err(ProviderAdapterError::SteerFailed(
                    "no active ACP turn to steer".into(),
                ));
            };
            if turn.run_id != input.run_id {
                return Err(ProviderAdapterError::SteerFailed(format!(
                    "run `{}` is not the active turn",
                    input.run_id
                )));
            }
            if turn.interrupted {
                return Err(ProviderAdapterError::SteerFailed(
                    "active ACP turn is already being interrupted".into(),
                ));
            }
            (st.native_session_id.clone(), st.lody.steering)
        };

        let Some(steering) = steering else {
            return Err(ProviderAdapterError::Unsupported(
                "ACP agent did not negotiate _meta.lody.steering v1".into(),
            ));
        };

        match steering.transport {
            LodySteeringTransport::Method => {
                let resp = handle
                    .conn
                    .request_with_timeout(
                        "_lody/session/steer",
                        json!({
                            "sessionId": native_session_id,
                            "runId": input.run_id.as_str(),
                            "text": input.message.text,
                            "prompt": [
                                {
                                    "type": "text",
                                    "text": input.message.text,
                                }
                            ],
                        }),
                        self.config.request_timeout,
                    )
                    .await
                    .map_err(|err| ProviderAdapterError::SteerFailed(err.to_string()))?;
                if resp.get("applied") == Some(&Value::Bool(false))
                    || resp.get("accepted") == Some(&Value::Bool(false))
                {
                    return Err(ProviderAdapterError::SteerFailed(
                        "ACP agent rejected steer request (applied=false)".into(),
                    ));
                }
                Ok(())
            }
            LodySteeringTransport::PromptMeta => {
                {
                    let mut st = handle.state.lock().await;
                    let Some(turn) = st.active_turn.as_mut() else {
                        return Err(ProviderAdapterError::SteerFailed(
                            "no active ACP turn to steer".into(),
                        ));
                    };
                    if turn.run_id != input.run_id {
                        return Err(ProviderAdapterError::SteerFailed(format!(
                            "run `{}` is not the active turn",
                            input.run_id
                        )));
                    }
                    if turn.interrupted {
                        return Err(ProviderAdapterError::SteerFailed(
                            "active ACP turn is already being interrupted".into(),
                        ));
                    }
                    turn.in_flight_prompts += 1;
                }

                let prompt_params = json!({
                    "sessionId": native_session_id,
                    "prompt": [
                        {
                            "type": "text",
                            "text": input.message.text,
                        }
                    ],
                    "_meta": {
                        "lody": {
                            "steer": true,
                        }
                    },
                });

                let (key, rx) = match handle
                    .conn
                    .register_and_send("session/prompt", prompt_params)
                    .await
                {
                    Ok(registered) => registered,
                    Err(err) => {
                        let taken = {
                            let mut st = handle.state.lock().await;
                            if let Some(turn) = st.active_turn.as_mut()
                                && turn.run_id == input.run_id
                            {
                                turn.in_flight_prompts = turn.in_flight_prompts.saturating_sub(1);
                                if turn.in_flight_prompts == 0 {
                                    AcpSessionHandle::take_settled_turn_events(
                                        &mut st,
                                        Some(&input.run_id),
                                        None,
                                        None,
                                    )
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        };
                        if let Some((to_emit, cancel_ids)) = taken {
                            handle
                                .dispatch_settled_events(to_emit, cancel_ids, true)
                                .await;
                        }
                        return Err(ProviderAdapterError::SteerFailed(err.to_string()));
                    }
                };

                spawn_prompt_completion(Arc::clone(&handle), input.run_id, key, rx);
                Ok(())
            }
        }
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let (native_session_id, cancel_ids) = {
            let mut st = handle.state.lock().await;
            let matches = st
                .active_turn
                .as_ref()
                .is_some_and(|turn| turn.run_id == input.run_id);
            if !matches {
                return Ok(());
            }
            if let Some(turn) = st.active_turn.as_mut() {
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

        let decision = input.decision.unwrap_or(ApprovalDecision::Cancel);
        let response_body = permission_response_for_decision(&pending.options, decision);

        handle
            .conn
            .respond(pending.native_id, response_body)
            .await
            .map_err(|err| ProviderAdapterError::RequestResponseFailed(err.to_string()))
    }

    async fn query_rate_limits(
        &self,
    ) -> Result<Option<Vec<ProviderRateLimitWindow>>, ProviderAdapterError> {
        if !self.negotiated_lody().rate_limits {
            return Ok(None);
        }
        Ok(self.cached_rate_limits.read().ok().and_then(|g| g.clone()))
    }

    async fn native_fork_at_turn(
        &self,
        req: NativeForkAtTurnRequest,
    ) -> Result<NativeForkAtTurnResult, ProviderAdapterError> {
        if req.up_to_run_id.is_some() && req.up_to_native_turn_id.is_none() {
            return Err(ProviderAdapterError::Unsupported(
                "ACP native forkAtTurn requires a recorded native_turn_id for historical turn fork"
                    .into(),
            ));
        }

        let cwd_str = req.runtime_policy.cwd.clone().unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| ".".to_owned())
        });

        let mut params = json!({
            "sessionId": req.source_native_thread_id,
            "cwd": cwd_str,
        });
        if let Some(ref up_to_turn) = req.up_to_native_turn_id {
            params["upToTurnId"] = json!(up_to_turn);
            params["_meta"] = json!({
                "lody": {
                    "forkAtTurn": {
                        "upToTurnId": up_to_turn,
                    }
                }
            });
        }

        if let Some(handle) = self.find_session_for_fork(&req).await {
            let supports_fork = handle.state.lock().await.lody.fork_at_turn;
            if !supports_fork {
                return Err(ProviderAdapterError::Unsupported(
                    "ACP agent did not negotiate _meta.lody.forkAtTurn v1".into(),
                ));
            }
            let resp = handle
                .conn
                .request_with_timeout("session/fork", params, self.config.request_timeout)
                .await
                .map_err(|err| ProviderAdapterError::Protocol(format!("session/fork failed: {err}")))?;
            let native_thread_id = json_str(&resp, "sessionId")
                .map(ToOwned::to_owned)
                .ok_or_else(|| {
                    ProviderAdapterError::Protocol(
                        "session/fork response missing sessionId".into(),
                    )
                })?;
            return Ok(NativeForkAtTurnResult { native_thread_id });
        }

        if !self.negotiated_lody().fork_at_turn {
            return Err(ProviderAdapterError::Unsupported(
                "ACP agent did not negotiate _meta.lody.forkAtTurn v1".into(),
            ));
        }

        let merged_env = self.merged_env(&req.runtime_policy.env);
        let options = self.spawn_options(Some(PathBuf::from(&cwd_str)), merged_env);
        let (conn, _rx) = AcpRpcConnection::spawn(options)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
        let result = async {
            let init_resp = conn
                .request_with_timeout("initialize", initialize_params(), self.config.request_timeout)
                .await
                .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
            validate_initialize_protocol_version(&init_resp)?;
            let lody = self.record_initialize_capabilities(&init_resp);
            if !lody.fork_at_turn {
                return Err(ProviderAdapterError::Unsupported(
                    "ACP agent did not negotiate _meta.lody.forkAtTurn v1".into(),
                ));
            }
            let resp = conn
                .request_with_timeout("session/fork", params, self.config.request_timeout)
                .await
                .map_err(|err| {
                    ProviderAdapterError::Protocol(format!("session/fork failed: {err}"))
                })?;
            json_str(&resp, "sessionId")
                .map(ToOwned::to_owned)
                .ok_or_else(|| {
                    ProviderAdapterError::Protocol(
                        "session/fork response missing sessionId".into(),
                    )
                })
        }
        .await;
        conn.terminate().await;
        result.map(|native_thread_id| NativeForkAtTurnResult { native_thread_id })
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
    sessions: std::sync::Weak<Mutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>,
    session_id: SessionId,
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

    if let Some(sessions) = sessions.upgrade() {
        let mut map = sessions.lock().await;
        if map
            .get(&session_id)
            .is_some_and(|live| Arc::ptr_eq(live, &handle))
        {
            map.remove(&session_id);
        }
    }

    handle
        .settle_active_turn(None, Some("ACP process exited".into()), None, false)
        .await;
    handle
        .emit_session_closed_once(Some("process exited".into()))
        .await;
}

async fn emit_compaction_if_negotiated(handle: &Arc<AcpSessionHandle>, payload: &Value) {
    let Some(reason) = extract_compaction_reason(payload) else {
        return;
    };
    let event = {
        let st = handle.state.lock().await;
        if !st.lody.compaction {
            return;
        }
        ProviderEvent::ContextCompacted {
            session_id: st.session_id.clone(),
            thread_id: st.thread_id.clone(),
            run_id: st.active_turn.as_ref().map(|t| t.run_id.clone()),
            reason,
            compacted_at: IsoDateTime::now(),
        }
    };
    let _ = handle.events.send(event);
}

async fn handle_incoming_event(handle: &Arc<AcpSessionHandle>, event: AcpIncomingEvent) {
    match event {
        AcpIncomingEvent::Notification { method, params } => match method.as_str() {
            "session/update" => {
                handle_session_update(handle, &params).await;
                emit_compaction_if_negotiated(handle, &params).await;
            }
            "usage_update" => {
                let update = params.get("update").unwrap_or(&params);
                if let Some(usage) = parse_usage(update) {
                    let has_explicit_context = payload_has_explicit_context(update);
                    let event = {
                        let mut st = handle.state.lock().await;
                        let session_id = st.session_id.clone();
                        if let Some(turn) = st.active_turn.as_mut() {
                            record_usage_update(turn, usage, has_explicit_context);
                            turn.usage.map(|recorded| ProviderEvent::UsageUpdated {
                                session_id,
                                thread_id: turn.thread_id.clone(),
                                run_id: Some(turn.run_id.clone()),
                                usage: recorded,
                                model_usage: None,
                                delta: None,
                                scope_id: None,
                            })
                        } else {
                            None
                        }
                    };
                    if let Some(ev) = event {
                        let _ = handle.events.send(ev);
                    }
                }
            }
            "_lody/session/activity_update" => {
                let event = {
                    let st = handle.state.lock().await;
                    if !st.lody.session_activity {
                        return;
                    }
                    parse_lody_activity_update(
                        st.session_id.clone(),
                        st.thread_id.clone(),
                        &params,
                    )
                };
                if let Some(ev) = event {
                    let _ = handle.events.send(ev);
                }
            }
            "_lody/session/usage_update" => {
                let event = {
                    let mut st = handle.state.lock().await;
                    if !st.lody.usage {
                        return;
                    }
                    let session_id = st.session_id.clone();
                    let thread_id = st.thread_id.clone();
                    let active_run_id = st.active_turn.as_ref().map(|t| t.run_id.clone());
                    let has_explicit_context = payload_has_explicit_context(&params);
                    let mut ev = parse_lody_usage_update(session_id, thread_id, active_run_id, &params);
                    if let Some(ProviderEvent::UsageUpdated { usage, .. }) = ev.as_mut()
                        && let Some(turn) = st.active_turn.as_mut()
                    {
                        record_usage_update(turn, *usage, has_explicit_context);
                        if let Some(merged) = turn.usage {
                            *usage = merged;
                        }
                    }
                    ev
                };
                if let Some(ev) = event {
                    let _ = handle.events.send(ev);
                }
            }
            "_lody/rate_limits/update" => {
                let allowed = handle.state.lock().await.lody.rate_limits;
                if !allowed {
                    return;
                }
                if let Some((windows, ev)) =
                    parse_lody_rate_limits_update(handle.instance_id.clone(), &params)
                {
                    if let Ok(mut guard) = handle.cached_rate_limits.write() {
                        *guard = Some(windows);
                    }
                    let _ = handle.events.send(ev);
                }
            }
            "_lody/subagents/event" => {
                let event = {
                    let st = handle.state.lock().await;
                    if !st.lody.subagent_events {
                        return;
                    }
                    parse_lody_subagent_event(
                        st.session_id.clone(),
                        st.thread_id.clone(),
                        &params,
                    )
                };
                if let Some(ev) = event {
                    let _ = handle.events.send(ev);
                }
            }
            _ => {
                emit_compaction_if_negotiated(handle, &params).await;
                debug!(method, "ignoring unhandled ACP notification");
            }
        },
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

    enum PermissionAction {
        Respond(Value, Value),
        Emit(ProviderEvent),
    }

    let action = {
        let mut st = handle.state.lock().await;
        let Some(turn) = st.active_turn.as_ref().filter(|t| !t.interrupted) else {
            drop(st);
            let _ = handle
                .conn
                .respond(native_id, json!({ "outcome": { "outcome": "cancelled" } }))
                .await;
            return;
        };
        let thread_id = turn.thread_id.clone();
        let run_id = turn.run_id.clone();

        match permission_disposition(st.runtime_mode, st.lead_gating, params) {
            PermissionDisposition::Allow => {
                if let Some(opt_id) = option_id_for_kind(&options, "allow_once") {
                    PermissionAction::Respond(
                        native_id,
                        json!({ "outcome": { "outcome": "selected", "optionId": opt_id } }),
                    )
                } else {
                    let request_id = RequestId::generate();
                    let native_request_id = match &native_id {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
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
                    let prompt = params
                        .get("subject")
                        .and_then(|s| json_str(s, "command"))
                        .or_else(|| json_str(tool_call, "title"))
                        .map(ToOwned::to_owned);
                    let tool_name = json_str(tool_call, "title")
                        .or_else(|| json_str(tool_call, "kind"))
                        .map(ToOwned::to_owned);
                    let input = tool_call.get("rawInput").cloned();

                    st.pending_requests.insert(
                        request_id.clone(),
                        PendingPermissionRequest { native_id, options },
                    );
                    PermissionAction::Emit(ProviderEvent::RuntimeRequestOpened {
                        thread_id,
                        run_id,
                        request_id,
                        native_request_id: Some(native_request_id),
                        kind,
                        prompt,
                        reason: None,
                        tool_name,
                        input,
                        questions: Vec::new(),
                        created_at: IsoDateTime::now(),
                    })
                }
            }
            PermissionDisposition::Deny => PermissionAction::Respond(
                native_id,
                permission_response_for_decision(&options, ApprovalDecision::Decline),
            ),
            PermissionDisposition::Ask => {
                let request_id = RequestId::generate();
                let native_request_id = match &native_id {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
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
                let prompt = params
                    .get("subject")
                    .and_then(|s| json_str(s, "command"))
                    .or_else(|| json_str(tool_call, "title"))
                    .map(ToOwned::to_owned);
                let tool_name = json_str(tool_call, "title")
                    .or_else(|| json_str(tool_call, "kind"))
                    .map(ToOwned::to_owned);
                let input = tool_call.get("rawInput").cloned();

                st.pending_requests.insert(
                    request_id.clone(),
                    PendingPermissionRequest { native_id, options },
                );
                PermissionAction::Emit(ProviderEvent::RuntimeRequestOpened {
                    thread_id,
                    run_id,
                    request_id,
                    native_request_id: Some(native_request_id),
                    kind,
                    prompt,
                    reason: None,
                    tool_name,
                    input,
                    questions: Vec::new(),
                    created_at: IsoDateTime::now(),
                })
            }
        }
    };

    match action {
        PermissionAction::Respond(id, body) => {
            let _ = handle.conn.respond(id, body).await;
        }
        PermissionAction::Emit(event) => {
            let _ = handle.events.send(event);
        }
    }
}

fn extract_chunk_text(update: &Value) -> Option<String> {
    let content = update.get("content")?;
    if let Some(text) = json_str(content, "text") {
        return Some(text.to_owned());
    }
    content.as_str().map(ToOwned::to_owned)
}

fn parse_tool_status(status: Option<&str>, kind: &str, exit_code: Option<i32>) -> ToolCallStatus {
    match status {
        Some("pending") => ToolCallStatus::Pending,
        Some("in_progress") => ToolCallStatus::InProgress,
        Some("completed") => {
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
            let parsed_usage = parse_usage(update);
            let has_explicit_context = payload_has_explicit_context(update);
            let event = {
                let mut st = handle.state.lock().await;
                let session_id = st.session_id.clone();
                if let Some(turn) = st.active_turn.as_mut() {
                    parsed_usage.and_then(|usage| {
                        record_usage_update(turn, usage, has_explicit_context);
                        turn.usage.map(|recorded| ProviderEvent::UsageUpdated {
                            session_id,
                            thread_id: turn.thread_id.clone(),
                            run_id: Some(turn.run_id.clone()),
                            usage: recorded,
                            model_usage: None,
                            delta: None,
                            scope_id: None,
                        })
                    })
                } else {
                    None
                }
            };
            if let Some(ev) = event {
                let _ = handle.events.send(ev);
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

                if !turn.open_tools.contains_key(native_id) {
                    let tool_kind = update_kind.unwrap_or("other").to_owned();
                    let tool_name = update_title
                        .or(update_kind)
                        .unwrap_or("tool")
                        .to_owned();
                    let item_id = TurnItemId::generate();
                    let init_input = input.unwrap_or_else(|| json!({}));
                    out.push(ProviderEvent::ToolCallStarted {
                        thread_id: turn.thread_id.clone(),
                        run_id: turn.run_id.clone(),
                        item_id: item_id.clone(),
                        native_item_id: Some(native_id.to_owned()),
                        tool_name,
                        input: init_input,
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
                    if let Some(out_val) = output {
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
