use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::adapter::{
    LeadGatingPolicy, ProviderAdapter, ProviderAdapterError, ProviderEvent,
    ProviderInterruptTurnInput, ProviderOpenSessionInput, ProviderOpenSessionOutput,
    ProviderRespondRequestInput, ProviderStartTurnInput, ProviderSteerTurnInput,
    SessionOpenDisposition,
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
use tokio::sync::{Mutex, Notify, mpsc};
use tracing::debug;

use crate::mcp_extension::{
    CGEAR_DEVELOPER_INSTRUCTIONS_ENV, CGEAR_EXTRA_MCP_SERVERS_ENV,
    CGEAR_LEAD_MODE_COORDINATOR_READ_ONLY, CGEAR_LEAD_MODE_ENV, PI_FILE_CHANGE_TOOLS, PiMcpConfig,
    build_pi_rpc_launch, default_extension_cache_dir, extra_http_mcp_servers_json,
    materialize_mcp_extension,
};
use crate::models::{
    PI_INHERIT_MODEL_SLUG, PiModelRef, PiReportedModel, PiReportedModelLookup, build_catalog,
    find_reported_pi_model, is_pi_thinking_level, lookup_reported_pi_model, parse_available_models,
    pi_capabilities, resolve_pi_model_slug,
};
use crate::rpc::{
    DEFAULT_REQUEST_TIMEOUT, PiRpcConnection, PiRpcError, PiRpcSpawnOptions, pi_record_bool,
    pi_record_i64, pi_record_str, summarize_pi_error,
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

fn normalize_lexical_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => match normalized.components().next_back() {
                Some(Component::Normal(_)) => {
                    normalized.pop();
                }
                Some(Component::RootDir) | Some(Component::Prefix(_)) => {}
                None | Some(Component::ParentDir) | Some(Component::CurDir) => {
                    normalized.push(component.as_os_str());
                }
            },
            Component::Normal(part) => normalized.push(part),
        }
    }
    if normalized.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        normalized
    }
}

/// Resolves Pi's `sessionFile` relative to `cwd` without requiring the file to exist on disk.
fn resolve_session_file(cwd: Option<&str>, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let path = Path::new(trimmed);
    let resolved = if path.is_absolute() {
        normalize_lexical_path(path)
    } else if let Some(cwd_str) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        normalize_lexical_path(&Path::new(cwd_str).join(path))
    } else {
        normalize_lexical_path(path)
    };
    Some(resolved.to_string_lossy().into_owned())
}

fn session_files_match(cwd: Option<&str>, requested: &str, actual: &str) -> bool {
    let Some(req_resolved) = resolve_session_file(cwd, requested) else {
        return false;
    };
    let Some(act_resolved) = resolve_session_file(cwd, actual) else {
        return false;
    };
    if req_resolved == act_resolved {
        return true;
    }
    match (
        std::fs::canonicalize(&req_resolved),
        std::fs::canonicalize(&act_resolved),
    ) {
        (Ok(req_canon), Ok(act_canon)) => req_canon == act_canon,
        _ => false,
    }
}

/// Reads the persisted `sessionId` from the first JSONL header line of an existing Pi session
/// file before spawning Pi, so we can distinguish true resume from a missing file that Pi
/// silently recreates with a brand-new `sessionId`.
fn read_persisted_pi_session_id(path: &str) -> Option<String> {
    use std::io::BufRead as _;
    let file = std::fs::File::open(path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let mut first_line = String::new();
    let n = reader.read_line(&mut first_line).ok()?;
    if n == 0 {
        return None;
    }
    let header: Value = serde_json::from_str(first_line.trim()).ok()?;
    header
        .get("id")
        .or_else(|| header.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LateTerminalExpectation {
    ExpectNone,
    ExpectSettled,
    ExpectEndAndSettled,
}

/// Maximum size allowed when copying credential/model catalog files into an isolated agent dir.
const MAX_ISOLATED_CREDENTIAL_BYTES: u64 = 1024 * 1024;

/// Ephemeral isolated `PI_CODING_AGENT_DIR` containing only credential/model catalogs
/// (excludes `SYSTEM.md`, `APPEND_SYSTEM.md`, `AGENTS.md`, `settings.json`, and extensions).
struct IsolatedAgentDirGuard {
    path: PathBuf,
}

impl IsolatedAgentDirGuard {
    fn create(base_env: &BTreeMap<String, String>) -> Result<Self, ProviderAdapterError> {
        use std::io::Read;

        let path = std::env::temp_dir().join(format!("cgear-pi-agent-{}", SessionId::generate()));
        let mut dir_builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dir_builder.mode(0o700);
        }
        dir_builder.create(&path).map_err(|err| {
            ProviderAdapterError::SessionOpenFailed(format!(
                "failed to create isolated Pi agent dir: {err}"
            ))
        })?;
        let guard = Self { path };
        let source_dir = base_env
            .get("PI_CODING_AGENT_DIR")
            .cloned()
            .or_else(|| std::env::var("PI_CODING_AGENT_DIR").ok())
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                base_env
                    .get("HOME")
                    .cloned()
                    .or_else(|| std::env::var("HOME").ok())
                    .filter(|s| !s.trim().is_empty())
                    .map(|home| PathBuf::from(home).join(".pi").join("agent"))
            });
        if let Some(src) = source_dir {
            for filename in ["auth.json", "models.json"] {
                let from = src.join(filename);
                let mut reader_opts = std::fs::OpenOptions::new();
                reader_opts.read(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    // O_NONBLOCK prevents indefinite blocking if a FIFO/device sits at the path.
                    reader_opts.custom_flags(libc::O_NONBLOCK);
                }
                let reader = match reader_opts.open(&from) {
                    Ok(file) => file,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(err) => {
                        return Err(ProviderAdapterError::SessionOpenFailed(format!(
                            "failed to open Pi credential file '{filename}': {err}"
                        )));
                    }
                };
                let meta = reader.metadata().map_err(|err| {
                    ProviderAdapterError::SessionOpenFailed(format!(
                        "failed to stat Pi credential file '{filename}': {err}"
                    ))
                })?;
                if !meta.is_file() {
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "Pi credential source '{filename}' must be a regular file"
                    )));
                }
                if meta.len() > MAX_ISOLATED_CREDENTIAL_BYTES {
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "Pi credential file '{filename}' exceeds {MAX_ISOLATED_CREDENTIAL_BYTES}-byte limit"
                    )));
                }
                let to = guard.path.join(filename);
                let mut open_opts = std::fs::OpenOptions::new();
                open_opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    open_opts.mode(0o600);
                }
                let mut writer = open_opts.open(&to).map_err(|err| {
                    ProviderAdapterError::SessionOpenFailed(format!(
                        "failed to create isolated Pi file '{filename}': {err}"
                    ))
                })?;
                let mut bounded = reader.take(MAX_ISOLATED_CREDENTIAL_BYTES + 1);
                let copied = std::io::copy(&mut bounded, &mut writer).map_err(|err| {
                    ProviderAdapterError::SessionOpenFailed(format!(
                        "failed to copy Pi credential file '{filename}': {err}"
                    ))
                })?;
                if copied > MAX_ISOLATED_CREDENTIAL_BYTES {
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "Pi credential file '{filename}' exceeds {MAX_ISOLATED_CREDENTIAL_BYTES}-byte limit"
                    )));
                }
            }
        }
        Ok(guard)
    }

    fn path_str(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

impl Drop for IsolatedAgentDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn extract_pi_model_ref(data: &Value) -> Option<PiModelRef> {
    let model = data
        .as_object()
        .and_then(|o| o.get("model"))
        .unwrap_or(data);
    let provider = pi_record_str(model, "provider")?.to_owned();
    let model_id = pi_record_str(model, "id")?.to_owned();
    if provider.is_empty() || model_id.is_empty() {
        return None;
    }
    Some(PiModelRef { provider, model_id })
}

struct SessionState {
    session_id: SessionId,
    thread_id: ThreadId,
    tool_free: bool,
    expected_tool_free_model: Option<PiModelRef>,
    applied_model: Option<PiModelRef>,
    applied_thinking: Option<String>,
    next_prompt_id: u64,
    active_turn: Option<ActiveTurnState>,
    pending_stale_end: bool,
    pending_stale_settled: bool,
    stale_prompt_ids: HashSet<String>,
    pending_requests: HashMap<RequestId, PendingUiRequest>,
    session_approvals: HashSet<String>,
    closed_emitted: bool,
}

impl SessionState {
    fn mark_agent_activity(&mut self) {
        self.pending_stale_end = false;
        self.pending_stale_settled = false;
    }
}

struct PiSessionHandle {
    conn: Arc<PiRpcConnection>,
    state: Arc<Mutex<SessionState>>,
    events: mpsc::UnboundedSender<ProviderEvent>,
    compacting: Arc<AtomicBool>,
    compaction_notify: Arc<Notify>,
    _isolated_agent_dir: Option<IsolatedAgentDirGuard>,
}

impl PiSessionHandle {
    async fn settle_active_turn_for_run(
        &self,
        expected_run_id: Option<&RunId>,
        override_failure: Option<String>,
        send_cancel_to_pi: bool,
        late_terminals: LateTerminalExpectation,
    ) -> bool {
        let (to_emit, cancel_ids) = {
            let mut st = self.state.lock().await;
            if let Some(run_id) = expected_run_id
                && st
                    .active_turn
                    .as_ref()
                    .is_none_or(|turn| &turn.run_id != run_id)
            {
                return false;
            }
            let Some(mut turn) = st.active_turn.take() else {
                return false;
            };
            match late_terminals {
                LateTerminalExpectation::ExpectNone => {
                    st.pending_stale_end = false;
                    st.pending_stale_settled = false;
                }
                LateTerminalExpectation::ExpectSettled => {
                    st.pending_stale_end = false;
                    st.pending_stale_settled = true;
                }
                LateTerminalExpectation::ExpectEndAndSettled => {
                    st.pending_stale_end = true;
                    st.pending_stale_settled = true;
                    st.stale_prompt_ids.extend(turn.pending_prompt_ids.drain());
                }
            }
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
        true
    }

    async fn emit_session_closed_once(&self, reason: Option<String>) {
        let maybe_event = {
            let mut st = self.state.lock().await;
            if st.closed_emitted {
                None
            } else {
                st.closed_emitted = true;
                st.pending_stale_end = false;
                st.pending_stale_settled = false;
                st.stale_prompt_ids.clear();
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
    model_cache: Arc<std::sync::RwLock<Vec<PiReportedModel>>>,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<PiSessionHandle>>>>,
}

impl PiProviderAdapter {
    pub fn new(config: PiAdapterConfig) -> Self {
        Self {
            config,
            model_cache: Arc::new(std::sync::RwLock::new(Vec::new())),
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
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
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
        *self.model_cache.write().expect("pi model cache poisoned") = models.clone();
        Ok(models)
    }

    async fn apply_selection(
        &self,
        handle: &PiSessionHandle,
        model_slug: &str,
        thinking: Option<&str>,
    ) -> Result<(), ProviderAdapterError> {
        let (is_tool_free, locked_expected) = {
            let st = handle.state.lock().await;
            (st.tool_free, st.expected_tool_free_model.clone())
        };

        if model_slug == PI_INHERIT_MODEL_SLUG {
            if is_tool_free && locked_expected.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "Pi tool-free session cannot downgrade from its locked model to 'default'"
                        .to_owned(),
                ));
            }
        } else {
            let mut cached = self
                .model_cache
                .read()
                .expect("pi model cache poisoned")
                .clone();

            let parsed = if is_tool_free {
                let mut lookup = lookup_reported_pi_model(model_slug, &cached);
                if matches!(lookup, PiReportedModelLookup::NotFound)
                    && let Ok(refreshed) = self.refresh_model_cache_via_conn(&handle.conn).await
                {
                    cached = refreshed;
                    lookup = lookup_reported_pi_model(model_slug, &cached);
                }
                let resolved = match lookup {
                    PiReportedModelLookup::Unique(model_ref) => model_ref,
                    PiReportedModelLookup::Ambiguous => {
                        return Err(ProviderAdapterError::TurnStartFailed(format!(
                            "Pi tool-free model '{model_slug}' is ambiguous across distinct (provider, id) pairs"
                        )));
                    }
                    PiReportedModelLookup::NotFound => {
                        return Err(ProviderAdapterError::TurnStartFailed(format!(
                            "Pi tool-free model '{model_slug}' has no authoritative structured catalog entry"
                        )));
                    }
                };
                if let Some(ref locked) = locked_expected
                    && *locked != resolved
                {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "Pi tool-free model identity changed from ({}, {}) to ({}, {})",
                        locked.provider, locked.model_id, resolved.provider, resolved.model_id
                    )));
                }
                resolved
            } else {
                let mut lookup = lookup_reported_pi_model(model_slug, &cached);
                if matches!(lookup, PiReportedModelLookup::NotFound)
                    && let Ok(refreshed) = self.refresh_model_cache_via_conn(&handle.conn).await
                {
                    cached = refreshed;
                    lookup = lookup_reported_pi_model(model_slug, &cached);
                }
                match lookup {
                    PiReportedModelLookup::Unique(model_ref) => model_ref,
                    PiReportedModelLookup::Ambiguous => {
                        return Err(ProviderAdapterError::TurnStartFailed(format!(
                            "Pi model '{model_slug}' is ambiguous across distinct (provider, id) pairs"
                        )));
                    }
                    PiReportedModelLookup::NotFound => {
                        resolve_pi_model_slug(model_slug, &cached).ok_or_else(|| {
                            ProviderAdapterError::TurnStartFailed(format!(
                                "Pi model '{model_slug}' must use provider/model format"
                            ))
                        })?
                    }
                }
            };

            let needs_switch = {
                let st = handle.state.lock().await;
                st.applied_model.as_ref() != Some(&parsed)
            };
            if needs_switch {
                let set_resp = handle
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

                if is_tool_free {
                    let confirmed = match extract_pi_model_ref(&set_resp) {
                        Some(model_ref) => Some(model_ref),
                        None => {
                            let state_resp = handle
                                .conn
                                .request_with_timeout(
                                    json!({ "type": "get_state" }),
                                    self.config.request_timeout,
                                )
                                .await
                                .map_err(|err| {
                                    ProviderAdapterError::TurnStartFailed(format!(
                                        "Pi get_state failed while confirming tool-free model: {err}"
                                    ))
                                })?;
                            extract_pi_model_ref(&state_resp)
                        }
                    };
                    if confirmed.as_ref() != Some(&parsed) {
                        return Err(ProviderAdapterError::TurnStartFailed(format!(
                            "Pi failed to confirm tool-free model ({}, {}); got {:?}",
                            parsed.provider, parsed.model_id, confirmed
                        )));
                    }
                }

                let mut st = handle.state.lock().await;
                st.applied_model = Some(parsed);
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

    fn supports_tool_free_mode(&self) -> bool {
        true
    }

    fn resolve_model_identity(&self, model_slug: &str) -> Option<cgear_contracts::ResolvedModelIdentity> {
        let cached = self.model_cache.read().ok()?;
        let found = find_reported_pi_model(model_slug, &cached)?;
        Some(cgear_contracts::ResolvedModelIdentity {
            provider: found.provider,
            model_id: found.model_id,
        })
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
        *self.model_cache.write().expect("pi model cache poisoned") = reported.clone();

        Ok(build_catalog(&reported, state.as_ref()))
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        let is_lead = input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
        let is_tool_free = input.runtime_policy.lead_gating == Some(LeadGatingPolicy::ToolFreeInference);
        let cwd = input.runtime_policy.cwd.as_deref();
        if self.sessions.lock().await.contains_key(&input.session_id) {
            return Err(ProviderAdapterError::SessionOpenFailed(format!(
                "Pi session '{}' is already open",
                input.session_id
            )));
        }

        let requested_resume = match input.native_thread_id.as_deref() {
            Some(raw) => {
                let resolved = resolve_session_file(cwd, raw).ok_or_else(|| {
                    ProviderAdapterError::SessionOpenFailed(
                        "Pi resume session handle is empty or invalid".to_owned(),
                    )
                })?;
                Some(resolved)
            }
            None => None,
        };
        let pre_existing_session_id = requested_resume
            .as_deref()
            .and_then(read_persisted_pi_session_id);

        let mut base_env = self.config.env.clone();
        for (k, v) in &input.runtime_policy.env {
            base_env.insert(k.clone(), v.clone());
        }

        let mcp = if is_tool_free {
            None
        } else {
            self.config
                .mcp
                .clone()
                .or_else(|| PiMcpConfig::from_env_map(&input.runtime_policy.env))
        };

        let extra_mcp_env = if is_lead || is_tool_free {
            None
        } else {
            extra_http_mcp_servers_json(&input.extra_mcp_servers)
        };
        let developer_instructions_env = if is_tool_free {
            None
        } else {
            input
                .developer_instructions
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        };
        let extension_path = if is_tool_free {
            None
        } else if is_lead
            || mcp.is_some()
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

        let mut launch = if is_tool_free {
            build_pi_rpc_launch(
                &[],
                &base_env,
                requested_resume.as_deref(),
                None,
                None,
                cgear_contracts::permissions::RuntimeMode::ApprovalRequired,
            )
        } else {
            build_pi_rpc_launch(
                &self.config.extra_args,
                &base_env,
                requested_resume.as_deref(),
                extension_path.as_deref(),
                mcp.as_ref(),
                input.runtime_policy.runtime_mode,
            )
        };
        let isolated_agent_dir = if is_tool_free {
            let env_for_agent_dir = base_env.clone();
            let guard = tokio::task::spawn_blocking(move || {
                IsolatedAgentDirGuard::create(&env_for_agent_dir)
            })
            .await
            .map_err(|err| {
                ProviderAdapterError::SessionOpenFailed(format!(
                    "isolated Pi agent dir task failed: {err}"
                ))
            })??;
            Some(guard)
        } else {
            None
        };
        if let Some(ref agent_dir) = isolated_agent_dir {
            let agent_dir_str = agent_dir.path_str();
            launch.args.push("--agent-dir".to_owned());
            launch.args.push(agent_dir_str.clone());
            launch
                .args
                .push("--system-prompt".to_owned());
            launch.args.push(
                input
                    .developer_instructions
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Respond with valid JSON only. Do not call any tools.")
                    .to_owned(),
            );
            launch
                .env
                .insert("PI_CODING_AGENT_DIR".to_owned(), agent_dir_str);
        }
        if is_tool_free {
            launch.args.push("--no-session".to_owned());
            launch.args.push("--no-tools".to_owned());
            launch.args.push("--no-extensions".to_owned());
            launch.args.push("--no-mcp".to_owned());
            launch.args.push("--no-skills".to_owned());
            launch.args.push("--no-prompt-templates".to_owned());
            launch.args.push("--no-themes".to_owned());
            launch.args.push("--no-context-files".to_owned());
            launch.args.push("--no-approve".to_owned());
        } else {
            let isolate_mcp = is_lead || input.runtime_policy.isolate_external_mcp;
            if isolate_mcp
                && !launch
                    .args
                    .iter()
                    .any(|a| a == "--no-extensions" || a == "-ne")
            {
                launch.args.insert(2, "--no-extensions".to_owned());
            }
        }
        if is_lead {
            launch.env.insert(
                CGEAR_LEAD_MODE_ENV.to_owned(),
                CGEAR_LEAD_MODE_COORDINATOR_READ_ONLY.to_owned(),
            );
        }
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
        opts.cwd = cwd.map(PathBuf::from);
        opts.env = launch.env;

        let (conn, events_rx) = PiRpcConnection::spawn(opts)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
        let conn = Arc::new(conn);

        let state_data = match conn
            .request_with_timeout(json!({ "type": "get_state" }), self.config.request_timeout)
            .await
        {
            Ok(data) => data,
            Err(err) => {
                conn.terminate().await;
                return Err(ProviderAdapterError::SessionOpenFailed(format!(
                    "Pi get_state failed while opening session: {err}"
                )));
            }
        };

        let native_thread_id = if is_tool_free {
            format!("ephemeral-{}", input.session_id)
        } else {
            match pi_record_str(&state_data, "sessionFile")
                .and_then(|file| resolve_session_file(cwd, file))
            {
                Some(file) => file,
                None => {
                    let has_display_id = pi_record_str(&state_data, "sessionId").is_some();
                    conn.terminate().await;
                    let detail = if has_display_id {
                        "Pi get_state returned no persisted sessionFile (display sessionId cannot be used as a resume handle)"
                    } else {
                        "Pi get_state returned no persisted sessionFile"
                    };
                    return Err(ProviderAdapterError::SessionOpenFailed(detail.to_owned()));
                }
            }
        };

        if let Some(ref requested) = requested_resume
            && !session_files_match(cwd, requested, &native_thread_id)
        {
            conn.terminate().await;
            return Err(ProviderAdapterError::SessionOpenFailed(format!(
                "Pi resumed session mismatch: requested '{requested}', got '{native_thread_id}'"
            )));
        }

        let expected_tool_free_model = if is_tool_free
            && input.model_selection.model != PI_INHERIT_MODEL_SLUG
        {
            let mut cached = self
                .model_cache
                .read()
                .expect("pi model cache poisoned")
                .clone();
            let mut lookup = lookup_reported_pi_model(&input.model_selection.model, &cached);
            if matches!(lookup, PiReportedModelLookup::NotFound)
                && let Ok(refreshed) = self.refresh_model_cache_via_conn(&conn).await
            {
                cached = refreshed;
                lookup = lookup_reported_pi_model(&input.model_selection.model, &cached);
            }
            match lookup {
                PiReportedModelLookup::Unique(model_ref) => Some(model_ref),
                PiReportedModelLookup::Ambiguous => {
                    conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "Pi tool-free model '{}' is ambiguous across distinct (provider, id) pairs",
                        input.model_selection.model
                    )));
                }
                PiReportedModelLookup::NotFound => {
                    conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "Pi tool-free model '{}' has no authoritative structured catalog entry",
                        input.model_selection.model
                    )));
                }
            }
        } else {
            None
        };

        let applied_model = extract_pi_model_ref(&state_data);
        let applied_thinking = pi_record_str(&state_data, "thinkingLevel").map(ToOwned::to_owned);

        let session_state = Arc::new(Mutex::new(SessionState {
            session_id: input.session_id.clone(),
            thread_id: input.thread_id,
            tool_free: is_tool_free,
            expected_tool_free_model,
            applied_model,
            applied_thinking,
            next_prompt_id: 0,
            active_turn: None,
            pending_stale_end: false,
            pending_stale_settled: false,
            stale_prompt_ids: HashSet::new(),
            pending_requests: HashMap::new(),
            session_approvals: HashSet::new(),
            closed_emitted: false,
        }));

        let handle = Arc::new(PiSessionHandle {
            conn: Arc::clone(&conn),
            state: Arc::clone(&session_state),
            events,
            compacting: Arc::new(AtomicBool::new(false)),
            compaction_notify: Arc::new(Notify::new()),
            _isolated_agent_dir: isolated_agent_dir,
        });

        {
            let mut sessions = self.sessions.lock().await;
            if sessions.contains_key(&input.session_id) {
                drop(sessions);
                conn.terminate().await;
                return Err(ProviderAdapterError::SessionOpenFailed(format!(
                    "Pi session '{}' is already open",
                    input.session_id
                )));
            }
            sessions.insert(input.session_id, Arc::clone(&handle));
        }

        let reported_session_id = pi_record_str(&state_data, "sessionId").map(ToOwned::to_owned);
        let disposition = match (&requested_resume, &pre_existing_session_id, &reported_session_id) {
            (None, _, _) => SessionOpenDisposition::Created,
            (Some(_), Some(expected_id), Some(actual_id)) if expected_id == actual_id => {
                SessionOpenDisposition::Resumed
            }
            (Some(_), _, _) => SessionOpenDisposition::Unconfirmed,
        };

        let pump_handle = Arc::clone(&handle);
        let sessions_ref = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            run_event_pump(pump_handle, events_rx, sessions_ref).await;
        });

        Ok(ProviderOpenSessionOutput {
            native_thread_id,
            disposition,
        })
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;

        // If Pi is finishing a post-turn threshold auto-compaction, wait for `compaction_end`
        // before sending the next prompt so Pi does not reject with "Agent is already processing.".
        if handle.compacting.load(Ordering::SeqCst) {
            let notified = handle.compaction_notify.notified();
            if handle.compacting.load(Ordering::SeqCst)
                && tokio::time::timeout(self.config.request_timeout, notified)
                    .await
                    .is_err()
            {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "timed out waiting for Pi auto-compaction to finish".to_owned(),
                ));
            }
        }

        {
            let st = handle.state.lock().await;
            if st.closed_emitted {
                return Err(ProviderAdapterError::SessionClosed(format!(
                    "Pi session '{}' is closed",
                    input.session_id
                )));
            }
            let turn_tool_free =
                input.runtime_policy.lead_gating == Some(LeadGatingPolicy::ToolFreeInference);
            if st.tool_free && !turn_tool_free {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "cannot start a non-tool-free turn on a Pi tool-free session".to_owned(),
                ));
            }
            if !st.tool_free && turn_tool_free {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "cannot start a tool-free turn on a non-tool-free Pi session".to_owned(),
                ));
            }
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a Pi turn is already active on this session".to_owned(),
                ));
            }
        }

        let (prompt_message, prompt_images) = build_pi_prompt_payload(
            &input.message.text,
            &input.attachments,
            input.runtime_policy.cwd.as_deref(),
        )?;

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

        let prompt_id = {
            let mut st = handle.state.lock().await;
            if st.closed_emitted {
                return Err(ProviderAdapterError::SessionClosed(format!(
                    "Pi session '{}' is closed",
                    input.session_id
                )));
            }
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

        let run_id = input.run_id.clone();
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
                .settle_active_turn_for_run(
                    Some(&run_id),
                    Some(err.to_string()),
                    false,
                    LateTerminalExpectation::ExpectNone,
                )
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
        // Pi before 0.84.4 rejects clear_queue, so remote/timeout errors are non-fatal.
        let clear_res = handle
            .conn
            .request_with_timeout(json!({ "type": "clear_queue" }), CONTROL_RPC_TIMEOUT)
            .await;

        let abort_res = if matches!(
            clear_res,
            Err(PiRpcError::Closed(_) | PiRpcError::Write(_) | PiRpcError::Read(_))
        ) {
            clear_res
        } else {
            // Re-check turn ownership after awaiting clear_queue so a newly started turn is never aborted.
            let still_active = {
                let st = handle.state.lock().await;
                st.active_turn
                    .as_ref()
                    .is_some_and(|turn| turn.run_id == input.run_id)
            };
            if !still_active {
                return Ok(());
            }
            handle
                .conn
                .request_with_timeout(json!({ "type": "abort" }), CONTROL_RPC_TIMEOUT)
                .await
        };

        if let Err(err) = abort_res {
            let transport_alive = !matches!(
                err,
                PiRpcError::Closed(_) | PiRpcError::Write(_) | PiRpcError::Read(_)
            );
            debug!("Pi abort RPC failed ({err}); settling active turn locally");
            handle
                .settle_active_turn_for_run(
                    Some(&input.run_id),
                    None,
                    transport_alive,
                    LateTerminalExpectation::ExpectEndAndSettled,
                )
                .await;
            return Err(ProviderAdapterError::InterruptFailed(err.to_string()));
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
            .settle_active_turn_for_run(
                None,
                Some("Session closed".to_owned()),
                false,
                LateTerminalExpectation::ExpectNone,
            )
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
    handle
        .settle_active_turn_for_run(
            None,
            Some(reason.clone()),
            false,
            LateTerminalExpectation::ExpectNone,
        )
        .await;
    handle.emit_session_closed_once(Some(reason)).await;

    let session_id = handle.state.lock().await.session_id.clone();
    let mut map = sessions.lock().await;
    if map
        .get(&session_id)
        .is_some_and(|current| Arc::ptr_eq(current, &handle))
    {
        map.remove(&session_id);
    }
}

async fn handle_rpc_record(handle: &PiSessionHandle, record: Value) {
    if handle.state.lock().await.closed_emitted {
        return;
    }
    let record_type = match pi_record_str(&record, "type") {
        Some(t) => t,
        None => return,
    };

    match record_type {
        "response" => {
            let Some(id) = pi_record_str(&record, "id") else {
                return;
            };
            let matched_run_id = {
                let mut st = handle.state.lock().await;
                if st.stale_prompt_ids.remove(id) {
                    debug!(response_id = id, "ignoring late Pi prompt response for settled turn");
                    return;
                }
                st.active_turn.as_mut().and_then(|t| {
                    if t.pending_prompt_ids.remove(id) {
                        Some(t.run_id.clone())
                    } else {
                        None
                    }
                })
            };
            if let Some(run_id) = matched_run_id
                && pi_record_bool(&record, "success") != Some(true)
            {
                let message = match record.get("error") {
                    Some(_) => summarize_pi_error(record.get("error")),
                    None => "Pi rejected the prompt.".to_owned(),
                };
                handle
                    .settle_active_turn_for_run(
                        Some(&run_id),
                        Some(message),
                        true,
                        LateTerminalExpectation::ExpectNone,
                    )
                    .await;
            }
        }
        "agent_start" => {
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut() {
                turn.saw_agent_activity = true;
                turn.native_aborted = false;
                st.mark_agent_activity();
            }
        }
        "turn_start" => {
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut() {
                turn.saw_agent_activity = true;
                st.mark_agent_activity();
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
                    st.mark_agent_activity();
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
                let Some(open) = turn.open_tools.remove(tool_call_id) else {
                    debug!(tool_call_id, "ignoring unknown or late Pi tool_execution_end");
                    return;
                };
                let aborted = pi_record_bool(&record, "aborted") == Some(true);
                let status = if turn.interrupted || aborted || (is_error && turn.native_aborted) {
                    ToolCallStatus::Cancelled
                } else if is_error {
                    ToolCallStatus::Failed
                } else {
                    ToolCallStatus::Completed
                };
                ProviderEvent::ToolCallCompleted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id: open.item_id,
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
        "compaction_start" | "auto_compaction_start" => {
            handle.compacting.store(true, Ordering::SeqCst);
        }
        "compaction_end" | "auto_compaction_end" => {
            handle.compacting.store(false, Ordering::SeqCst);
            handle.compaction_notify.notify_waiters();
            if pi_record_bool(&record, "aborted") == Some(true) {
                return;
            }
            let (session_id, thread_id, run_id) = {
                let st = handle.state.lock().await;
                (
                    st.session_id.clone(),
                    st.thread_id.clone(),
                    st.active_turn.as_ref().map(|t| t.run_id.clone()),
                )
            };
            let reason = pi_record_str(&record, "reason")
                .or_else(|| pi_record_str(&record, "type"))
                .map(ToOwned::to_owned);
            let _ = handle.events.send(ProviderEvent::ContextCompacted {
                session_id,
                thread_id,
                run_id,
                reason,
                compacted_at: IsoDateTime::now(),
            });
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
        "agent_end" => {
            let aborted = pi_record_bool(&record, "aborted") == Some(true);
            let will_retry = pi_record_bool(&record, "willRetry") == Some(true);
            let run_id = {
                let mut st = handle.state.lock().await;
                let saw_activity = st.active_turn.as_ref().is_some_and(|t| t.saw_agent_activity);
                if st.pending_stale_end && !saw_activity {
                    st.pending_stale_end = false;
                    debug!("ignoring late Pi agent_end from previous turn");
                    return;
                }
                let Some(turn) = st.active_turn.as_mut() else {
                    st.pending_stale_end = false;
                    return;
                };
                if will_retry && !turn.interrupted && !aborted {
                    debug!("deferring Pi turn settlement because agent_end signaled willRetry");
                    return;
                }
                if aborted {
                    turn.native_aborted = true;
                }
                if turn.usage.is_none()
                    && let Some(usage) = extract_pi_agent_end_usage(&record)
                {
                    turn.usage = Some(usage);
                }
                turn.run_id.clone()
            };
            handle
                .settle_active_turn_for_run(
                    Some(&run_id),
                    None,
                    true,
                    LateTerminalExpectation::ExpectSettled,
                )
                .await;
        }
        "agent_settled" => {
            let aborted = pi_record_bool(&record, "aborted") == Some(true);
            let run_id = {
                let mut st = handle.state.lock().await;
                let saw_activity = st.active_turn.as_ref().is_some_and(|t| t.saw_agent_activity);
                if st.pending_stale_settled && !saw_activity {
                    st.pending_stale_settled = false;
                    debug!("ignoring late Pi agent_settled from previous turn");
                    return;
                }
                let Some(turn) = st.active_turn.as_mut() else {
                    st.pending_stale_settled = false;
                    return;
                };
                if aborted {
                    turn.native_aborted = true;
                }
                if turn.usage.is_none()
                    && let Some(usage) = extract_pi_agent_end_usage(&record)
                {
                    turn.usage = Some(usage);
                }
                turn.run_id.clone()
            };
            handle
                .settle_active_turn_for_run(
                    Some(&run_id),
                    None,
                    true,
                    LateTerminalExpectation::ExpectNone,
                )
                .await;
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
        if st.closed_emitted {
            return;
        }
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
