use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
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
    PermissionDisposition, antigravity_capabilities_for_version,
    antigravity_capabilities_from_initialize, antigravity_permission_disposition,
    antigravity_permission_mode, antigravity_session_mode, default_model_catalog,
    extract_model_catalog, extract_user_input_question, find_mode_config_option_id,
    find_model_config_option_id, find_thinking_config_option, is_antigravity_user_input_request,
    option_id_for_kind, parse_available_modes, permission_response_for_decision,
    user_input_response_for_answers,
};
use cgear_acp_rpc::{
    AcpIncomingEvent, AcpRpcConnection, AcpRpcError, DEFAULT_REQUEST_TIMEOUT, json_i32, json_str,
};
use crate::spawn::build_antigravity_acp_spawn_options;
use crate::status::{antigravity_steers_with_prompt, parse_antigravity_version, probe_version};

const CLIENT_INFO_NAME: &str = "c-gear";
const CLIENT_INFO_VERSION: &str = "0.1.0";
const ACP_PROTOCOL_VERSION: u64 = 1;
const LIST_MODELS_TIMEOUT: Duration = Duration::from_secs(15);

// Aligned with T3 Code's AntigravityAcpSupport.ts at 739704f1.
const ANTIGRAVITY_MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES: u64 = 1024 * 1024;
const ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;
// agy rejects a prompt whose decoded image and audio data exceeds 30 MiB (-32602).
const ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES: u64 = 30 * 1024 * 1024;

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
            | "mjs"
            | "cjs"
            | "ts"
            | "tsx"
            | "html"
            | "css"
            | "scss"
            | "less"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "kt"
            | "swift"
            | "c"
            | "h"
            | "cc"
            | "cpp"
            | "hpp"
            | "cs"
            | "rb"
            | "php"
            | "sh"
            | "bash"
            | "zsh"
            | "sql"
            | "graphql"
            | "svelte"
            | "vue"
            | "log"
            | "diff"
            | "patch"
            | "ini"
            | "conf"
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

fn build_antigravity_prompt_blocks(
    text: &str,
    attachments: &[ChatAttachment],
    cwd: Option<&str>,
    prompt_caps: AcpPromptCapabilities,
) -> Result<Vec<Value>, ProviderAdapterError> {
    let mut prompt_text = text.to_owned();
    let mut native_blocks = Vec::new();
    let mut total_bytes: u64 = 0;
    let mut inline_media_bytes: u64 = 0;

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
                if let Some(raw_path) = attachment.file_path.as_deref() {
                    let (verified, _) =
                        resolve_verified_attachment_path(raw_path, cwd, &attachment.name)?;
                    append_attachment_note(&mut prompt_text, &attachment.name, &verified);
                    continue;
                }
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "Antigravity session does not advertise image prompt capability and attachment `{}` has no verified file path",
                    attachment.name
                )));
            }

            if let Some(payload) = inline_b64 {
                let size = estimated_decoded_base64_bytes(payload);
                if size > ANTIGRAVITY_MAX_IMAGE_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds Antigravity's {} byte limit",
                        attachment.name, ANTIGRAVITY_MAX_IMAGE_BYTES
                    )));
                }
                if inline_media_bytes.saturating_add(size) > ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES {
                    if let Some(raw_path) = attachment.file_path.as_deref() {
                        let (verified, _) =
                            resolve_verified_attachment_path(raw_path, cwd, &attachment.name)?;
                        append_attachment_note(&mut prompt_text, &attachment.name, &verified);
                        continue;
                    }
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds Antigravity's {} byte inline media limit",
                        attachment.name, ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES
                    )));
                }
                if total_bytes.saturating_add(size) > ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds Antigravity's {} byte total attachment limit",
                        attachment.name, ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES
                    )));
                }
                inline_media_bytes = inline_media_bytes.saturating_add(size);
                total_bytes = total_bytes.saturating_add(size);
                native_blocks.push(json!({
                    "type": "image",
                    "data": payload,
                    "mimeType": effective_mime,
                }));
            } else if let Some(raw_path) = attachment.file_path.as_deref() {
                let (verified, size) =
                    resolve_verified_attachment_path(raw_path, cwd, &attachment.name)?;
                if size > ANTIGRAVITY_MAX_IMAGE_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds Antigravity's {} byte limit",
                        attachment.name, ANTIGRAVITY_MAX_IMAGE_BYTES
                    )));
                }
                if inline_media_bytes.saturating_add(size) > ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES {
                    append_attachment_note(&mut prompt_text, &attachment.name, &verified);
                    continue;
                }
                if total_bytes.saturating_add(size) > ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds Antigravity's {} byte total attachment limit",
                        attachment.name, ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES
                    )));
                }
                let bytes =
                    read_bounded_bytes(&verified, ANTIGRAVITY_MAX_IMAGE_BYTES, &attachment.name)?;
                let actual = bytes.len() as u64;
                if actual > ANTIGRAVITY_MAX_IMAGE_BYTES
                    || inline_media_bytes.saturating_add(actual) > ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES
                    || total_bytes.saturating_add(actual) > ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES
                {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` changed while reading and exceeds Antigravity limits",
                        attachment.name
                    )));
                }
                inline_media_bytes = inline_media_bytes.saturating_add(actual);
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
                    "Antigravity does not support inline `{effective_mime}` attachment `{}` without a verified file path",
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
            if size <= ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES
                && total_bytes.saturating_add(size) <= ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES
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
            && size <= ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES
            && total_bytes.saturating_add(size) <= ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES
        {
            let bytes = read_bounded_bytes(
                &verified,
                ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES,
                &attachment.name,
            )?;
            let actual = bytes.len() as u64;
            if actual > ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES
                || total_bytes.saturating_add(actual) > ANTIGRAVITY_MAX_TOTAL_ATTACHMENT_BYTES
            {
                continue;
            }
            let Some(decoded) = decode_text_document(&bytes) else {
                debug!(
                    name = %attachment.name,
                    path = %verified,
                    "skipping non-text or NUL-containing document embedding; keeping path reference"
                );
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SteerQueuedDecision {
    None,
    FinalizePriorReply,
    Defer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SteerUpdateDecision {
    None,
    MarkReplyComplete,
    FinalizeSubstantiveReply,
    FinalizeReply,
    ReleaseDeferred,
}

/// Port of T3 Code's `createAntigravityPromptSteerBoundary` (`AntigravityProtocol.ts`).
/// Tracks `usage_update` reply boundaries so a prompt-steer starts a clean message segment
/// instead of merging into a completed pre-steer reply.
#[derive(Debug, Default)]
struct AntigravityPromptSteerBoundary {
    reply_open: bool,
    answering_steer: bool,
    reply_ends_in_text: bool,
    answered_steer: bool,
    awaiting_own_tool_call: bool,
}

impl AntigravityPromptSteerBoundary {
    fn on_steer_queued(
        &mut self,
        previous_prompt_settled: bool,
        has_pending_steers: bool,
        has_assistant_reply: bool,
    ) -> SteerQueuedDecision {
        if !self.reply_open && !has_pending_steers && (has_assistant_reply || self.answered_steer) {
            self.answering_steer = true;
            return SteerQueuedDecision::FinalizePriorReply;
        }
        if self.reply_open || has_pending_steers || !previous_prompt_settled {
            return SteerQueuedDecision::Defer;
        }
        self.answering_steer = true;
        SteerQueuedDecision::None
    }

    fn on_usage_update(&mut self, has_pending_steers: bool) -> SteerUpdateDecision {
        self.reply_open = false;
        let answered = self.reply_ends_in_text;
        self.reply_ends_in_text = false;
        let previous_reply_complete = self.awaiting_own_tool_call && !answered;
        self.awaiting_own_tool_call = answered;
        if has_pending_steers {
            return SteerUpdateDecision::MarkReplyComplete;
        }
        if previous_reply_complete {
            return SteerUpdateDecision::FinalizeSubstantiveReply;
        }
        if !self.answering_steer || !answered {
            return SteerUpdateDecision::None;
        }
        self.answering_steer = false;
        self.answered_steer = true;
        SteerUpdateDecision::FinalizeReply
    }

    fn on_chunk(
        &mut self,
        is_message_chunk: bool,
        has_pending_steers: bool,
        has_completed_pre_steer_reply: bool,
    ) -> SteerUpdateDecision {
        self.reply_open = true;
        self.answered_steer = false;
        if is_message_chunk {
            self.reply_ends_in_text = true;
        }
        let previous_reply_complete = self.awaiting_own_tool_call;
        self.awaiting_own_tool_call = false;
        if !has_completed_pre_steer_reply || !has_pending_steers {
            return if previous_reply_complete {
                SteerUpdateDecision::FinalizeSubstantiveReply
            } else {
                SteerUpdateDecision::None
            };
        }
        self.answering_steer = true;
        SteerUpdateDecision::ReleaseDeferred
    }

    fn on_tool_update(
        &mut self,
        is_known_tool_call: bool,
        has_pending_steers: bool,
        has_completed_pre_steer_reply: bool,
    ) -> SteerUpdateDecision {
        if is_known_tool_call {
            return SteerUpdateDecision::None;
        }
        self.reply_open = true;
        self.answered_steer = false;
        self.reply_ends_in_text = false;
        self.awaiting_own_tool_call = false;
        if !has_completed_pre_steer_reply || !has_pending_steers {
            return SteerUpdateDecision::None;
        }
        self.answering_steer = true;
        SteerUpdateDecision::ReleaseDeferred
    }

    fn on_permission_request(
        &mut self,
        is_known_tool_call: bool,
        has_pending_steers: bool,
        has_completed_pre_steer_reply: bool,
    ) -> SteerUpdateDecision {
        if is_known_tool_call {
            return SteerUpdateDecision::None;
        }
        self.reply_open = true;
        self.answered_steer = false;
        self.awaiting_own_tool_call = false;
        if !has_completed_pre_steer_reply || !has_pending_steers {
            return SteerUpdateDecision::None;
        }
        self.answering_steer = true;
        SteerUpdateDecision::ReleaseDeferred
    }
}

struct ActiveTurnState {
    thread_id: ThreadId,
    run_id: RunId,
    interrupted: bool,
    in_flight_prompts: usize,
    pending_failure: Option<(String, Option<String>)>,
    current_stream: Option<(StreamKind, TurnItemId)>,
    current_stream_has_text: bool,
    plan_item_id: Option<TurnItemId>,
    open_tools: HashMap<String, OpenToolCall>,
    usage: Option<TokenUsage>,
    prompt_usage: Option<TokenUsage>,
    steer_boundary: AntigravityPromptSteerBoundary,
    pending_steers: usize,
    has_completed_pre_steer_reply: bool,
}

impl ActiveTurnState {
    fn new(thread_id: ThreadId, run_id: RunId) -> Self {
        Self {
            thread_id,
            run_id,
            interrupted: false,
            in_flight_prompts: 1,
            pending_failure: None,
            current_stream: None,
            current_stream_has_text: false,
            plan_item_id: None,
            open_tools: HashMap::new(),
            usage: None,
            prompt_usage: None,
            steer_boundary: AntigravityPromptSteerBoundary::default(),
            pending_steers: 0,
            has_completed_pre_steer_reply: false,
        }
    }

    fn has_assistant_reply(&self) -> bool {
        matches!(&self.current_stream, Some((StreamKind::Message, _)))
            && self.current_stream_has_text
    }

    fn stream_item_id(&mut self, kind: StreamKind) -> TurnItemId {
        if let Some((current, id)) = &self.current_stream
            && *current == kind
        {
            return id.clone();
        }
        let id = TurnItemId::generate();
        self.current_stream = Some((kind, id.clone()));
        self.current_stream_has_text = false;
        id
    }

    fn break_stream(&mut self) {
        self.current_stream = None;
        self.current_stream_has_text = false;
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
    applied_model: Option<String>,
    applied_thought_level: Option<String>,
    pending_developer_instructions: Option<String>,
    prompt_capabilities: AcpPromptCapabilities,
    steers_with_prompt: bool,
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
                    native_turn_id: None,
                    summary: if interrupted {
                        Some("Interrupted".to_owned())
                    } else {
                        None
                    },
                    usage,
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

fn extract_initialize_version(init_response: &Value) -> Option<String> {
    init_response
        .pointer("/agentInfo/version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn add_token_usage(existing: Option<TokenUsage>, next: TokenUsage) -> TokenUsage {
    match existing {
        None => next,
        Some(prev) => prev.accumulate(next),
    }
}

fn record_antigravity_usage_update(turn: &mut ActiveTurnState, mut usage: TokenUsage) {
    usage.context_tokens = (usage.total_tokens > 0)
        .then_some(usage.total_tokens)
        .or_else(|| turn.usage.as_ref().and_then(|u| u.context_tokens));
    turn.usage = Some(usage);
}

async fn rollback_failed_steer(
    handle: &Arc<AcpSessionHandle>,
    run_id: &RunId,
    queued_deferred: bool,
) {
    let settle_args = {
        let mut st = handle.state.lock().await;
        if let Some(turn) = st.active_turn.as_mut()
            && turn.run_id == *run_id
        {
            turn.in_flight_prompts = turn.in_flight_prompts.saturating_sub(1);
            if queued_deferred {
                turn.pending_steers = turn.pending_steers.saturating_sub(1);
                if turn.pending_steers == 0 {
                    turn.has_completed_pre_steer_reply = false;
                }
            }
            if turn.in_flight_prompts == 0 {
                if turn.interrupted {
                    Some((None, None))
                } else if let Some((msg, code)) = turn.pending_failure.take() {
                    Some((Some(msg), code))
                } else {
                    Some((None, None))
                }
            } else {
                None
            }
        } else {
            None
        }
    };
    if let Some((failure, code)) = settle_args {
        handle
            .settle_active_turn(Some(run_id), failure, code, true)
            .await;
    }
}

fn spawn_prompt_completion(
    prompt_handle: Arc<AcpSessionHandle>,
    run_id: RunId,
    key: String,
    rx: oneshot::Receiver<Result<Value, AcpRpcError>>,
) {
    tokio::spawn(async move {
        let result = prompt_handle.conn.await_response(&key, rx).await;

        // Drain all notifications that arrived before the prompt response.
        prompt_handle.flush_event_pump().await;

        let settle_args = {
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
                    if let Some(usage) = parse_antigravity_usage(&resp) {
                        turn.prompt_usage = Some(add_token_usage(turn.prompt_usage.take(), usage));
                    }
                    if stop_reason == "cancelled" {
                        turn.interrupted = true;
                        // Do not hang waiting on any companion steer prompt after cancellation.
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
                if turn.interrupted {
                    Some((None, None))
                } else if let Some((message, code)) = turn.pending_failure.take() {
                    Some((Some(message), code))
                } else {
                    Some((None, None))
                }
            } else {
                None
            }
        };

        if let Some((failure, code)) = settle_args {
            prompt_handle
                .settle_active_turn(Some(&run_id), failure, code, true)
                .await;
        }
    });
}

pub struct AntigravityProviderAdapter {
    config: AntigravityAdapterConfig,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>,
    detected_version: Arc<std::sync::RwLock<Option<String>>>,
    negotiated_capabilities: Arc<std::sync::RwLock<Option<ProviderCapabilities>>>,
}

impl AntigravityProviderAdapter {
    pub fn new(config: AntigravityAdapterConfig) -> Self {
        Self {
            config,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            detected_version: Arc::new(std::sync::RwLock::new(None)),
            negotiated_capabilities: Arc::new(std::sync::RwLock::new(None)),
        }
    }

    pub fn config(&self) -> &AntigravityAdapterConfig {
        &self.config
    }

    fn record_detected_version(&self, version: &str) {
        if parse_antigravity_version(version).is_some()
            && let Ok(mut guard) = self.detected_version.write()
        {
            *guard = Some(version.trim().to_owned());
        }
    }

    fn record_initialize_capabilities(&self, init_response: &Value) {
        if let Some(version) = extract_initialize_version(init_response) {
            self.record_detected_version(&version);
        }
        let negotiated = antigravity_capabilities_from_initialize(
            init_response,
            self.detected_version_snapshot().as_deref(),
        );
        if let Ok(mut guard) = self.negotiated_capabilities.write() {
            *guard = Some(negotiated);
        }
    }

    fn detected_version_snapshot(&self) -> Option<String> {
        self.detected_version.read().ok().and_then(|g| g.clone())
    }

    pub async fn probe_status(&self) -> ProviderStatus {
        let (status, version) = probe_version(&self.config.binary_path, &self.config.env).await;
        if let Some(version) = version {
            self.record_detected_version(&version);
        }
        status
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

fn is_auth_required_error(err: &AcpRpcError) -> bool {
    match err {
        AcpRpcError::Remote { code, detail, .. } => {
            if *code == Some(-32000) {
                return true;
            }
            let lower = detail.to_ascii_lowercase();
            lower.contains("authentication required")
                || lower.contains("not authenticated")
                || lower.contains("unauthenticated")
                || lower.contains("sign in")
                || lower.contains("login required")
        }
        _ => false,
    }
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
        if let Ok(guard) = self.negotiated_capabilities.read()
            && let Some(caps) = guard.as_ref()
        {
            return caps.clone();
        }
        antigravity_capabilities_for_version(self.detected_version_snapshot().as_deref())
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

        let (conn, _incoming_rx) = AcpRpcConnection::spawn(options)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;

        let result = async {
            let init_resp = conn
                .request_with_timeout("initialize", initialize_params(), LIST_MODELS_TIMEOUT)
                .await?;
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
                if is_auth_required_error(&err) {
                    let hint = match self.config.gemini_dir.as_ref() {
                        Some(dir) => format!(
                            "Antigravity authentication required for `--gemini-dir {} --app-data-dir antigravity-acp`: {err}",
                            dir.display()
                        ),
                        None => format!(
                            "Antigravity authentication required (run `agy login` on the server host): {err}"
                        ),
                    };
                    return Err(ProviderAdapterError::SessionOpenFailed(hint));
                }
                debug!(error = %err, "falling back to default Antigravity model catalog");
                Ok(default_model_catalog())
            }
        }
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        let is_lead = input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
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
        let prompt_capabilities = AcpPromptCapabilities::from_initialize(&init_response);
        self.record_initialize_capabilities(&init_response);
        let supports_system_prompt_append = init_response
            .pointer("/agentCapabilities/_meta/antigravity/systemPrompt/append")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let steers_with_prompt = match extract_initialize_version(&init_response) {
            Some(version) => antigravity_steers_with_prompt(&version),
            None => self
                .detected_version_snapshot()
                .as_deref()
                .is_some_and(antigravity_steers_with_prompt),
        };

        let mcp_servers = if is_lead {
            build_builtin_mcp_servers(&merged_env)
        } else {
            build_mcp_servers(&merged_env, &input.extra_mcp_servers)
        };
        let trimmed_instructions = input
            .developer_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let native_system_prompt_meta = if supports_system_prompt_append {
            trimmed_instructions.map(|instructions| {
                json!({
                    "antigravity": {
                        "systemPrompt": {
                            "append": instructions
                        }
                    }
                })
            })
        } else {
            None
        };

        let (native_session_id, session_response, disposition) = if let Some(requested_id) =
            input.native_thread_id.as_deref().filter(|s| !s.trim().is_empty())
        {
            let mut load_params = json!({
                "sessionId": requested_id,
                "cwd": cwd_str,
                "mcpServers": mcp_servers,
            });
            if let Some(meta) = &native_system_prompt_meta {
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
                Err(AcpRpcError::Remote { code: Some(-32002), .. }) => {
                    debug!(
                        session_id = requested_id,
                        "session/load returned -32002 (session not found); falling back to session/new"
                    );
                    let mut new_params = json!({
                        "cwd": cwd_str,
                        "mcpServers": mcp_servers,
                    });
                    if let Some(meta) = &native_system_prompt_meta {
                        new_params["_meta"] = meta.clone();
                    }
                    match conn
                        .request_with_timeout("session/new", new_params, self.config.request_timeout)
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
                                Ok(sid) => (sid, resp, SessionOpenDisposition::Created),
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
                Err(err) => {
                    conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(format!(
                        "session/load failed: {err}"
                    )));
                }
            }
        } else {
            let mut new_params = json!({
                "cwd": cwd_str,
                "mcpServers": mcp_servers,
            });
            if let Some(meta) = &native_system_prompt_meta {
                new_params["_meta"] = meta.clone();
            }
            match conn
                .request_with_timeout("session/new", new_params, self.config.request_timeout)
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
                        Ok(sid) => (sid, resp, SessionOpenDisposition::Created),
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

        let pending_developer_instructions =
            if disposition == SessionOpenDisposition::Created && native_system_prompt_meta.is_none()
            {
                trimmed_instructions.map(ToOwned::to_owned)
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
            applied_model: None,
            applied_thought_level: None,
            pending_developer_instructions,
            prompt_capabilities,
            steers_with_prompt,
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
                    "a turn is already active on this Antigravity session".into(),
                ));
            }
        }

        self.apply_mode(&handle, input.runtime_policy.runtime_mode)
            .await
            .map_err(|err| ProviderAdapterError::TurnStartFailed(err.to_string()))?;

        self.apply_model_selection(&handle, &input.model_selection)
            .await?;

        let (prompt_capabilities, pending_instructions) = {
            let st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a turn is already active on this Antigravity session".into(),
                ));
            }
            (
                st.prompt_capabilities,
                st.pending_developer_instructions.clone(),
            )
        };

        let effective_text = match pending_instructions {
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
        let prompt_blocks = build_antigravity_prompt_blocks(
            &effective_text,
            &input.attachments,
            input.runtime_policy.cwd.as_deref(),
            prompt_capabilities,
        )?;

        let (native_session_id, previous_instructions) = {
            let mut st = handle.state.lock().await;
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a turn is already active on this Antigravity session".into(),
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
                if st.pending_developer_instructions.is_none() {
                    st.pending_developer_instructions = previous_instructions;
                }
                return Err(ProviderAdapterError::TurnStartFailed(err.to_string()));
            }
        };

        let _ = handle.events.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        });

        spawn_prompt_completion(Arc::clone(&handle), input.run_id, key, rx);

        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let (native_session_id, prompt_capabilities, queued_deferred) = {
            let mut st = handle.state.lock().await;
            if !st.steers_with_prompt {
                return Err(ProviderAdapterError::SteerUnsupported(
                    "Antigravity CLI version < 1.5.0 does not support active-turn prompt steering"
                        .into(),
                ));
            }
            if st.closed_emitted {
                return Err(ProviderAdapterError::SessionClosed(format!(
                    "Antigravity session `{}` is closed",
                    input.session_id
                )));
            }
            let Some(turn) = st.active_turn.as_mut() else {
                return Err(ProviderAdapterError::SteerFailed(
                    "no active Antigravity turn to steer".into(),
                ));
            };
            if turn.run_id != input.run_id {
                return Err(ProviderAdapterError::SteerFailed(format!(
                    "Antigravity run {} is not the active turn",
                    input.run_id
                )));
            }
            if turn.interrupted {
                return Err(ProviderAdapterError::SteerFailed(
                    "active Antigravity turn is already being interrupted".into(),
                ));
            }
            let previous_prompt_settled = turn.in_flight_prompts == 0;
            turn.in_flight_prompts += 1;
            let queued_deferred = match turn.steer_boundary.on_steer_queued(
                previous_prompt_settled,
                turn.pending_steers > 0,
                turn.has_assistant_reply(),
            ) {
                SteerQueuedDecision::FinalizePriorReply => {
                    turn.break_stream();
                    false
                }
                SteerQueuedDecision::Defer => {
                    turn.pending_steers += 1;
                    true
                }
                SteerQueuedDecision::None => false,
            };
            (
                st.native_session_id.clone(),
                st.prompt_capabilities,
                queued_deferred,
            )
        };

        let prompt_blocks = match build_antigravity_prompt_blocks(
            &input.message.text,
            &[],
            None,
            prompt_capabilities,
        ) {
            Ok(blocks) => blocks,
            Err(err) => {
                rollback_failed_steer(&handle, &input.run_id, queued_deferred).await;
                return Err(ProviderAdapterError::SteerFailed(err.to_string()));
            }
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
                rollback_failed_steer(&handle, &input.run_id, queued_deferred).await;
                return Err(ProviderAdapterError::SteerFailed(err.to_string()));
            }
        };

        spawn_prompt_completion(Arc::clone(&handle), input.run_id, key, rx);

        Ok(())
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
        AcpIncomingEvent::Notification {
            method, mut params, ..
        } => {
            if method == "session/update" {
                handle_session_update(handle, &mut params).await;
            } else if method == "usage_update" {
                let update = params.get("update").unwrap_or(&params);
                if let Some(usage) = parse_antigravity_usage(update) {
                    let event = {
                        let mut st = handle.state.lock().await;
                        let session_id = st.session_id.clone();
                        if let Some(turn) = st.active_turn.as_mut() {
                            record_antigravity_usage_update(turn, usage);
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
            } else {
                debug!(method, "ignoring unhandled ACP notification");
            }
        }
        AcpIncomingEvent::Request { id, method, params, .. } => {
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

    let (runtime_mode, lead_gating, active_ids) = {
        let st = handle.state.lock().await;
        let ids = st
            .active_turn
            .as_ref()
            .map(|t| (t.thread_id.clone(), t.run_id.clone()));
        (st.runtime_mode, st.lead_gating, ids)
    };

    if !is_user_input {
        match antigravity_permission_disposition(runtime_mode, lead_gating, params) {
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
        if let Some(turn) = st.active_turn.as_mut() {
            let is_known = turn.open_tools.contains_key(&tool_call_id);
            let decision = turn.steer_boundary.on_permission_request(
                is_known,
                turn.pending_steers > 0,
                turn.has_completed_pre_steer_reply,
            );
            if decision == SteerUpdateDecision::ReleaseDeferred {
                turn.pending_steers = 0;
                turn.has_completed_pre_steer_reply = false;
                turn.break_stream();
            }
        }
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

fn extract_chunk_text(update: &mut Value) -> Option<String> {
    let content = update.get_mut("content")?;
    let text = if content.is_string() {
        content
    } else {
        content.get_mut("text")?
    };
    match text.take() {
        Value::String(delta) => Some(delta),
        _ => None,
    }
}

#[test]
fn takes_both_acp_chunk_shapes_without_copying() {
    for mut update in [json!({"content":"a"}), json!({"content":{"text":"a"}})] {
        assert_eq!(extract_chunk_text(&mut update).as_deref(), Some("a"));
        assert_eq!(extract_chunk_text(&mut update), None);
    }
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
        context_tokens: None,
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

async fn handle_session_update(handle: &Arc<AcpSessionHandle>, params: &mut Value) {
    let Some(update) = params.get_mut("update") else {
        return;
    };
    let Some(kind) = json_str(update, "sessionUpdate") else {
        return;
    };

    match kind {
        "usage_update" => {
            let parsed_usage = parse_antigravity_usage(update);
            let event = {
                let mut st = handle.state.lock().await;
                let session_id = st.session_id.clone();
                if let Some(turn) = st.active_turn.as_mut() {
                    let usage_ev = if let Some(usage) = parsed_usage {
                        record_antigravity_usage_update(turn, usage);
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
                    };
                    match turn.steer_boundary.on_usage_update(turn.pending_steers > 0) {
                        SteerUpdateDecision::MarkReplyComplete => {
                            turn.has_completed_pre_steer_reply = true;
                        }
                        SteerUpdateDecision::FinalizeSubstantiveReply
                        | SteerUpdateDecision::FinalizeReply => {
                            turn.break_stream();
                        }
                        SteerUpdateDecision::None | SteerUpdateDecision::ReleaseDeferred => {}
                    }
                    usage_ev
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
                match turn.steer_boundary.on_chunk(
                    true,
                    turn.pending_steers > 0,
                    turn.has_completed_pre_steer_reply,
                ) {
                    SteerUpdateDecision::ReleaseDeferred => {
                        turn.pending_steers = 0;
                        turn.has_completed_pre_steer_reply = false;
                        turn.break_stream();
                    }
                    SteerUpdateDecision::FinalizeSubstantiveReply => {
                        turn.break_stream();
                    }
                    SteerUpdateDecision::None
                    | SteerUpdateDecision::MarkReplyComplete
                    | SteerUpdateDecision::FinalizeReply => {}
                }
                let item_id = turn.stream_item_id(StreamKind::Message);
                if !delta.trim().is_empty() {
                    turn.current_stream_has_text = true;
                }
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
                match turn.steer_boundary.on_chunk(
                    false,
                    turn.pending_steers > 0,
                    turn.has_completed_pre_steer_reply,
                ) {
                    SteerUpdateDecision::ReleaseDeferred => {
                        turn.pending_steers = 0;
                        turn.has_completed_pre_steer_reply = false;
                        turn.break_stream();
                    }
                    SteerUpdateDecision::FinalizeSubstantiveReply => {
                        turn.break_stream();
                    }
                    SteerUpdateDecision::None
                    | SteerUpdateDecision::MarkReplyComplete
                    | SteerUpdateDecision::FinalizeReply => {}
                }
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
                let exists = turn.open_tools.contains_key(native_id);
                if turn.steer_boundary.on_tool_update(
                    exists,
                    turn.pending_steers > 0,
                    turn.has_completed_pre_steer_reply,
                ) == SteerUpdateDecision::ReleaseDeferred
                {
                    turn.pending_steers = 0;
                    turn.has_completed_pre_steer_reply = false;
                }
                turn.break_stream();
                let now = IsoDateTime::now();
                let mut out = Vec::new();

                let raw_status = json_str(update, "status");
                let exit_code = extract_exit_code(update);
                let output = extract_tool_output(update);
                let input = update.get("rawInput").cloned();
                let update_kind = json_str(update, "kind");
                let update_title = json_str(update, "title");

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
