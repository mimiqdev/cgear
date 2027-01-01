use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::adapter::{
    LeadGatingPolicy, ProviderAdapter, ProviderAdapterError, ProviderEvent,
    ProviderInterruptTurnInput, ProviderOpenSessionInput, ProviderOpenSessionOutput,
    ProviderRateLimitWindow, ProviderRespondRequestInput, ProviderStartTurnInput,
    ProviderSteerTurnInput, SessionOpenDisposition,
};
use chrono::{DateTime, Utc};
use cgear_contracts::ids::{
    IsoDateTime, ProviderInstanceId, RequestId, RunId, SessionId, ThreadId, TurnItemId,
};
use cgear_contracts::orchestration::{
    ApprovalDecision, ChatAttachment, RuntimeRequestKind, TokenUsage, ToolCallStatus,
    UserInputOption, UserInputQuestion,
};
use cgear_contracts::permissions::RuntimeMode;
use cgear_contracts::provider::{
    ProviderCapabilities, ProviderDriverKind, ProviderModelInfo, ProviderOptionValue,
    ProviderStatus,
};
use serde_json::{Map, Value, json};
use tokio::sync::{Mutex, mpsc};
use tracing::{debug, warn};

use crate::elicitation::{PendingMcpElicitation, prepare_mcp_elicitation};
use crate::models::{
    CODEX_DEFAULT_MODEL, build_catalog, codex_capabilities, default_model_entry,
    parse_model_list_response,
};
use crate::revert::{
    CodexRevertError, CodexRevertStrategy, CodexRollbackThreadInput, CodexRollbackThreadOutput,
    CodexThreadHistoryMode, read_thread_history_metadata, resolve_codex_rollback_plan,
    resume_thread_for_revert,
    revert_codex_thread_from_known_turns,
};
use crate::rpc::{
    CodexRpcConnection, CodexRpcError, CodexRpcIncoming, CodexRpcSpawnOptions,
    DEFAULT_INITIALIZE_TIMEOUT, DEFAULT_REQUEST_TIMEOUT, build_extra_mcp_config_args,
    build_mcp_config_args,
};
use crate::status::probe_status;

const CONTROL_RPC_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_MODEL_LIST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MODEL_LIST_PAGES: usize = 16;

fn clean_base64_payload(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("data:")
        && let Some((_, payload)) = rest.split_once(";base64,")
    {
        return payload.trim();
    }
    trimmed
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

fn build_codex_turn_input(
    text: &str,
    attachments: &[ChatAttachment],
    cwd: Option<&str>,
) -> Result<Vec<Value>, ProviderAdapterError> {
    let mut prompt_text = text.to_owned();
    let mut images = Vec::new();
    for attachment in attachments {
        let mime = normalize_mime_type(&attachment.mime_type);
        let inline_b64 = attachment
            .data_base64
            .as_deref()
            .map(clean_base64_payload)
            .filter(|s| !s.is_empty());
        if is_supported_native_image_mime(&mime) {
            if let Some(payload) = inline_b64 {
                images.push(json!({
                    "type": "image",
                    "url": format!("data:{mime};base64,{payload}"),
                }));
            } else if let Some(path) = attachment.file_path.as_deref() {
                let verified = resolve_verified_attachment_path(path, cwd, &attachment.name)?;
                images.push(json!({
                    "type": "localImage",
                    "path": verified,
                }));
            } else {
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "image attachment `{}` is unavailable: no file path or image payload",
                    attachment.name
                )));
            }
        } else if let Some(path) = attachment.file_path.as_deref() {
            let verified = resolve_verified_attachment_path(path, cwd, &attachment.name)?;
            append_attachment_note(&mut prompt_text, &attachment.name, &verified);
        } else if inline_b64.is_some() {
            let kind = if mime.is_empty() {
                "unknown"
            } else {
                mime.as_str()
            };
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "Codex does not support inline `{kind}` attachment `{}` without a verified file path",
                attachment.name
            )));
        } else {
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "attachment `{}` is unavailable: no file path or inline payload",
                attachment.name
            )));
        }
    }
    let mut input = vec![json!({ "type": "text", "text": prompt_text })];
    input.extend(images);
    Ok(input)
}

#[derive(Debug, Clone)]
pub struct CodexAdapterConfig {
    pub instance_id: ProviderInstanceId,
    pub binary_path: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub request_timeout: Duration,
    pub initialize_timeout: Duration,
    pub model_list_timeout: Duration,
}

impl CodexAdapterConfig {
    pub fn new(instance_id: ProviderInstanceId) -> Self {
        Self {
            instance_id,
            binary_path: "codex".to_owned(),
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            initialize_timeout: DEFAULT_INITIALIZE_TIMEOUT,
            model_list_timeout: DEFAULT_MODEL_LIST_TIMEOUT,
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

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    pub fn with_initialize_timeout(mut self, timeout: Duration) -> Self {
        self.initialize_timeout = timeout;
        self
    }

    pub fn with_model_list_timeout(mut self, timeout: Duration) -> Self {
        self.model_list_timeout = timeout;
        self
    }
}

/// Matches Codex's confirmed missing-rollout JSON-RPC error (`-32600`).
fn is_missing_codex_rollout_error(err: &CodexRpcError) -> bool {
    let CodexRpcError::Remote { code, message, .. } = err else {
        return false;
    };
    if *code != -32600 {
        return false;
    }
    let lower = message.to_ascii_lowercase();
    lower.contains("no rollout found")
        || lower.contains("thread not found")
        || lower.contains("unknown thread")
}

/// Collects `-c mcp_servers.<name>.enabled=false` overrides for all non-`cgear` MCP servers
/// declared in Codex's native user or project `config.toml` using a real TOML parser.
/// Fails closed if an existing `config.toml` cannot be read or parsed.
fn build_codex_disable_native_mcp_args(
    merged_env: &BTreeMap<String, String>,
    cwd: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut config_paths: Vec<PathBuf> = Vec::new();
    let codex_home = merged_env
        .get("CODEX_HOME")
        .cloned()
        .or_else(|| std::env::var("CODEX_HOME").ok())
        .map(PathBuf::from)
        .or_else(|| {
            merged_env
                .get("HOME")
                .cloned()
                .or_else(|| std::env::var("HOME").ok())
                .map(|h| PathBuf::from(h).join(".codex"))
        });
    if let Some(home) = codex_home {
        config_paths.push(home.join("config.toml"));
    }
    if let Some(cwd_str) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        config_paths.push(PathBuf::from(cwd_str).join(".codex").join("config.toml"));
    }

    let mut names: HashSet<String> = HashSet::new();
    for path in config_paths {
        let raw = match std::fs::read_to_string(&path) {
            Ok(content) => content,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(format!(
                    "Codex Lead MCP isolation failed to read `{}`: {err}",
                    path.display()
                ));
            }
        };
        let parsed: toml::Value = toml::from_str(&raw).map_err(|err| {
            format!(
                "Codex Lead MCP isolation failed to parse `{}`: {err}",
                path.display()
            )
        })?;
        if let Some(servers) = parsed.get("mcp_servers").and_then(toml::Value::as_table) {
            for name in servers.keys() {
                if !name.is_empty() && name != "cgear" {
                    names.insert(name.clone());
                }
            }
        }
    }

    let mut sorted: Vec<String> = names.into_iter().collect();
    sorted.sort();
    // Also disable Codex's built-in ChatGPT Apps (`codex_apps`) and plugin MCP servers,
    // which are enabled via feature flags rather than `[mcp_servers]` in `config.toml`.
    let mut args = Vec::with_capacity(4 + sorted.len() * 2);
    args.push("-c".to_owned());
    args.push("features.apps=false".to_owned());
    args.push("-c".to_owned());
    args.push("features.plugins=false".to_owned());
    for name in sorted {
        let key = if name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            format!("mcp_servers.{name}.enabled=false")
        } else {
            format!(
                "mcp_servers.\"{}\".enabled=false",
                name.replace('\\', "\\\\").replace('"', "\\\"")
            )
        };
        args.push("-c".to_owned());
        args.push(key);
    }
    Ok(args)
}

/// Verifies `mcpServerStatus/list` in Lead mode exposes no enabled/connecting/errored non-`cgear` MCP servers.
fn verify_codex_lead_mcp_servers(status_response: &Value) -> Result<(), String> {
    let Some(data) = status_response.get("data").and_then(Value::as_array) else {
        return Err(
            "Codex Lead MCP isolation violation: mcpServerStatus/list response missing `data` array"
                .to_owned(),
        );
    };
    for server in data {
        let name = server.get("name").and_then(Value::as_str).unwrap_or("");
        if name == "cgear" {
            continue;
        }
        let has_tools = server
            .get("tools")
            .and_then(Value::as_object)
            .is_some_and(|m| !m.is_empty());
        let has_server_info = server.get("serverInfo").is_some_and(|v| !v.is_null());
        let has_tools_error = server.get("toolsError").is_some_and(|v| !v.is_null());
        let has_runtime_status = server.get("runtimeStatus").is_some_and(|v| !v.is_null());
        if has_tools || has_server_info || has_tools_error || has_runtime_status {
            return Err(format!(
                "Codex Lead MCP isolation violation: unexpected external MCP server `{name}` is enabled or active"
            ));
        }
    }
    Ok(())
}

fn extract_codex_sandbox_value(response: &Value) -> Option<&Value> {
    response
        .pointer("/thread/sandbox")
        .or_else(|| response.get("sandbox"))
        .or_else(|| response.pointer("/turn/sandboxPolicy"))
        .or_else(|| response.pointer("/thread/sandboxPolicy"))
        .or_else(|| response.pointer("/threadSettings/sandboxPolicy"))
        .or_else(|| response.pointer("/threadSettings/sandbox"))
        .or_else(|| response.get("sandboxPolicy"))
}

fn is_codex_readonly_sandbox(val: &Value) -> bool {
    if let Some(s) = val.as_str() {
        return s == "read-only" || s == "readOnly";
    }
    if let Some(obj) = val.as_object()
        && let Some(t) = obj.get("type").and_then(Value::as_str)
    {
        return t == "readOnly" || t == "read-only";
    }
    false
}

/// Verifies that Codex `thread/start` or `thread/resume` explicitly confirmed read-only sandbox
/// (either real Codex 0.179.0 object `{"type":"readOnly"}` or `"read-only"`) and `approvalPolicy: "never"`.
fn verify_codex_lead_thread_policy(response: &Value) -> Result<(), String> {
    let Some(sandbox) = extract_codex_sandbox_value(response) else {
        return Err(
            "Codex Lead effective sandbox violation: response omitted sandbox policy".to_owned(),
        );
    };
    if !is_codex_readonly_sandbox(sandbox) {
        return Err(format!(
            "Codex Lead effective sandbox violation: expected readOnly/read-only, got {sandbox}"
        ));
    }

    let approval_policy = response
        .pointer("/thread/approvalPolicy")
        .or_else(|| response.get("approvalPolicy"));
    match approval_policy.and_then(Value::as_str) {
        Some("never") => Ok(()),
        _ => match approval_policy {
            Some(other) => Err(format!(
                "Codex Lead effective approvalPolicy violation: expected 'never', got {other}"
            )),
            None => Err(
                "Codex Lead effective approvalPolicy violation: response omitted approvalPolicy"
                    .to_owned(),
            ),
        },
    }
}

/// Verifies `turn/start` response or `thread/settings/updated` notification when Codex reports
/// sandboxPolicy or approvalPolicy. Rejects non-string object forms (e.g. `{"granular": ...}`).
fn verify_codex_lead_turn_policy(response: &Value) -> Result<(), String> {
    if let Some(sandbox) = extract_codex_sandbox_value(response)
        && !is_codex_readonly_sandbox(sandbox)
    {
        return Err(format!(
            "Codex Lead turn sandboxPolicy violation: expected readOnly/read-only, got {sandbox}"
        ));
    }
    let approval_policy = response
        .pointer("/turn/approvalPolicy")
        .or_else(|| response.pointer("/threadSettings/approvalPolicy"))
        .or_else(|| response.get("approvalPolicy"));
    if let Some(ap) = approval_policy
        && ap.as_str() != Some("never")
    {
        return Err(format!(
            "Codex Lead turn approvalPolicy violation: expected 'never', got {ap}"
        ));
    }
    Ok(())
}

fn runtime_mode_to_codex_policy(mode: RuntimeMode) -> (&'static str, &'static str, Value) {
    match mode {
        RuntimeMode::ApprovalRequired | RuntimeMode::AutoAcceptEdits | RuntimeMode::Auto => (
            "on-request",
            "workspace-write",
            json!({ "type": "workspaceWrite" }),
        ),
        RuntimeMode::FullAccess => (
            "never",
            "danger-full-access",
            json!({ "type": "dangerFullAccess" }),
        ),
    }
}

fn map_approval_decision(decision: Option<ApprovalDecision>) -> &'static str {
    match decision {
        Some(ApprovalDecision::Accept) => "accept",
        Some(ApprovalDecision::AcceptForSession | ApprovalDecision::AcceptAlways) => {
            "acceptForSession"
        }
        Some(ApprovalDecision::Decline) => "decline",
        Some(ApprovalDecision::Cancel) | None => "cancel",
    }
}

struct OpenToolCall {
    item_id: TurnItemId,
    output: String,
}

struct PendingServerRequest {
    rpc_id: Value,
    native_request_id: String,
    method: String,
    question_ids: Vec<String>,
    mcp_elicitation: Option<PendingMcpElicitation>,
}

struct ActiveTurnState {
    thread_id: ThreadId,
    run_id: RunId,
    native_turn_id: Option<String>,
    started_emitted: bool,
    interrupted: bool,
    failure: Option<(String, Option<String>)>,
    item_ids: HashMap<String, TurnItemId>,
    delta_items: HashSet<String>,
    open_tools: HashMap<String, OpenToolCall>,
    usage: Option<TokenUsage>,
    usage_is_cumulative: bool,
}

impl ActiveTurnState {
    fn new(thread_id: ThreadId, run_id: RunId) -> Self {
        Self {
            thread_id,
            run_id,
            native_turn_id: None,
            started_emitted: false,
            interrupted: false,
            failure: None,
            item_ids: HashMap::new(),
            delta_items: HashSet::new(),
            open_tools: HashMap::new(),
            usage: None,
            usage_is_cumulative: false,
        }
    }

    fn record_usage(&mut self, mut usage: TokenUsage, is_single_step: bool) {
        if is_single_step {
            self.usage = Some(match self.usage {
                Some(existing) if self.usage_is_cumulative => existing.accumulate(usage),
                Some(existing) => {
                    if usage.context_tokens.is_none() {
                        usage.context_tokens = existing.context_tokens;
                    }
                    usage
                }
                None => usage,
            });
            self.usage_is_cumulative = true;
        } else {
            if usage.context_tokens.is_none() {
                usage.context_tokens = self.usage.and_then(|u| u.context_tokens);
            }
            self.usage = Some(usage);
            self.usage_is_cumulative = false;
        }
    }

    fn item_id_for(&mut self, native_id: &str) -> TurnItemId {
        self.item_ids
            .entry(native_id.to_owned())
            .or_insert_with(TurnItemId::generate)
            .clone()
    }
}

struct SessionState {
    session_id: SessionId,
    thread_id: ThreadId,
    native_thread_id: String,
    lead_gating: Option<LeadGatingPolicy>,
    active_turn: Option<ActiveTurnState>,
    pending_requests: HashMap<RequestId, PendingServerRequest>,
    rollback_in_flight: Arc<AtomicBool>,
    closed_emitted: bool,
}

struct RollbackInFlightGuard(Arc<AtomicBool>);

impl Drop for RollbackInFlightGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct CodexSessionHandle {
    instance_id: ProviderInstanceId,
    conn: Arc<CodexRpcConnection>,
    state: Arc<Mutex<SessionState>>,
    events: mpsc::UnboundedSender<ProviderEvent>,
    latest_rate_limits: Arc<std::sync::RwLock<Option<Vec<ProviderRateLimitWindow>>>>,
}

impl CodexSessionHandle {
    async fn settle_active_turn(
        &self,
        override_failure: Option<(String, Option<String>)>,
        interrupted_override: bool,
        native_turn_id: Option<String>,
        cancel_pending_requests: bool,
    ) {
        let (to_emit, cancel_ids) = {
            let mut st = self.state.lock().await;
            let Some(mut turn) = st.active_turn.take() else {
                return;
            };
            let now = IsoDateTime::now();
            let resolved_turn_id = native_turn_id.or(turn.native_turn_id.take());
            let interrupted = turn.interrupted || interrupted_override;
            let failure = override_failure.or(turn.failure.take());

            let tool_status = if interrupted {
                ToolCallStatus::Cancelled
            } else if failure.is_some() {
                ToolCallStatus::Failed
            } else {
                ToolCallStatus::Completed
            };

            let mut out = Vec::new();
            for (_, open) in turn.open_tools.drain() {
                let output = if open.output.is_empty() {
                    None
                } else {
                    Some(Value::String(open.output))
                };
                out.push(ProviderEvent::ToolCallCompleted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id: open.item_id,
                    output,
                    exit_code: None,
                    status: tool_status,
                    completed_at: now.clone(),
                });
            }

            let cancel_ids: Vec<(Value, String)> = st
                .pending_requests
                .drain()
                .map(|(_, req)| (req.rpc_id, req.method))
                .collect();

            if let Some((message, code)) = failure
                && !interrupted
            {
                out.push(ProviderEvent::TurnFailed {
                    thread_id: turn.thread_id,
                    run_id: turn.run_id,
                    native_turn_id: resolved_turn_id,
                    message,
                    code,
                    retryable: false,
                    failed_at: now,
                });
            } else {
                out.push(ProviderEvent::TurnSettled {
                    thread_id: turn.thread_id,
                    run_id: turn.run_id,
                    native_turn_id: resolved_turn_id,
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

        if cancel_pending_requests {
            for (rpc_id, method) in cancel_ids {
                let payload = match method.as_str() {
                    "item/tool/requestUserInput" => json!({ "answers": {} }),
                    "mcpServer/elicitation/request" => json!({ "action": "cancel" }),
                    _ => json!({ "decision": "cancel" }),
                };
                let _ = self.conn.respond(&rpc_id, payload).await;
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

pub struct CodexProviderAdapter {
    config: CodexAdapterConfig,
    model_cache: Arc<Mutex<Vec<ProviderModelInfo>>>,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<CodexSessionHandle>>>>,
    latest_rate_limits: Arc<std::sync::RwLock<Option<Vec<ProviderRateLimitWindow>>>>,
}

impl CodexProviderAdapter {
    pub fn new(config: CodexAdapterConfig) -> Self {
        Self {
            config,
            model_cache: Arc::new(Mutex::new(Vec::new())),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            latest_rate_limits: Arc::new(std::sync::RwLock::new(None)),
        }
    }

    pub async fn probe_status(&self) -> ProviderStatus {
        probe_status(&self.config.binary_path, &self.config.env).await
    }

    /// Executes a typed native Codex thread rollback (`thread/read`, optional `thread/resume`,
    /// `thread/turns/list`, and `thread/revert`) with identity checks and busy guards.
    ///
    /// Does not modify shared `ProviderAdapter` traits or fall back to `thread/start`.
    pub async fn rollback_native_thread(
        &self,
        input: CodexRollbackThreadInput,
    ) -> Result<CodexRollbackThreadOutput, CodexRevertError> {
        self.rollback_checked(input, None).await
    }

    async fn rollback_checked(
        &self,
        input: CodexRollbackThreadInput,
        expected_newest_first: Option<(&[String], bool)>,
    ) -> Result<CodexRollbackThreadOutput, CodexRevertError> {
        let plan = resolve_codex_rollback_plan(&input)?;
        let handle = self
            .sessions
            .lock()
            .await
            .get(&input.session_id)
            .cloned()
            .ok_or_else(|| {
                CodexRevertError::SessionClosed(format!(
                    "no active Codex session for {}",
                    input.session_id
                ))
            })?;

        let _rollback_guard = {
            let st = handle.state.lock().await;
            if st.closed_emitted {
                return Err(CodexRevertError::SessionClosed(format!(
                    "Codex session {} is closed",
                    input.session_id
                )));
            }
            if st.thread_id != input.thread_id {
                return Err(CodexRevertError::ThreadIdMismatch {
                    context: "session app thread_id".to_owned(),
                    expected: input.thread_id.to_string(),
                    actual: st.thread_id.to_string(),
                });
            }
            if st.native_thread_id != input.expected_native_thread_id {
                return Err(CodexRevertError::ThreadIdMismatch {
                    context: "session native_thread_id".to_owned(),
                    expected: input.expected_native_thread_id.clone(),
                    actual: st.native_thread_id.clone(),
                });
            }
            if st.active_turn.is_some() {
                return Err(CodexRevertError::ThreadBusy(
                    "session has an active Codex turn".to_owned(),
                ));
            }
            if !st.pending_requests.is_empty() {
                return Err(CodexRevertError::ThreadBusy(format!(
                    "session has {} pending Codex server request(s)",
                    st.pending_requests.len()
                )));
            }
            if st
                .rollback_in_flight
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return Err(CodexRevertError::ThreadBusy(
                    "another Codex rollback is already in flight on this session".to_owned(),
                ));
            }
            RollbackInFlightGuard(Arc::clone(&st.rollback_in_flight))
        };

        let meta = read_thread_history_metadata(
            &handle.conn,
            &input.expected_native_thread_id,
            self.config.request_timeout,
        )
        .await?;
        if meta.is_active() {
            return Err(CodexRevertError::ThreadBusy(format!(
                "Codex thread {} reports active status",
                input.expected_native_thread_id
            )));
        }

        if matches!(plan.strategy, CodexRevertStrategy::NoOp) {
            return Ok(CodexRollbackThreadOutput {
                session_id: input.session_id,
                thread_id: input.thread_id,
                native_thread_id: meta.thread_id,
                kept_native_turn_id: plan.kept_native_turn_id,
                before_turn_id: None,
                resolved_rollback_turn_count: 0,
                reverted_turn_count: 0,
                matched_known_turn_ids: Vec::new(),
                missing_known_turn_ids: Vec::new(),
                reverted: false,
                resumed_before_revert: false,
                updated_at: meta.updated_at,
                turns_backwards_cursor: None,
                items_backwards_cursor: None,
                thread: meta.thread,
            });
        }

        if meta.history_mode != Some(CodexThreadHistoryMode::Paginated) {
            return Err(CodexRevertError::UnsupportedHistoryMode {
                thread_id: input.expected_native_thread_id,
                mode: meta.history_mode.map(|m| m.as_str().to_owned()),
            });
        }

        let mut resumed_before_revert = false;
        if !meta.loaded {
            if !input.resume_if_not_loaded {
                return Err(CodexRevertError::ThreadNotLoaded {
                    thread_id: input.expected_native_thread_id,
                });
            }
            let (approval_policy, sandbox) = match input.resume_runtime_mode {
                Some(mode) => {
                    let (ap, sb, _) = runtime_mode_to_codex_policy(mode);
                    (Some(ap), Some(sb))
                }
                None => (None, None),
            };
            let resume_cwd = input.resume_cwd.as_deref().or(meta.cwd.as_deref());
            let resume_model = input
                .resume_model
                .as_deref()
                .filter(|m| !m.trim().is_empty() && *m != CODEX_DEFAULT_MODEL);
            let resumed = resume_thread_for_revert(
                &handle.conn,
                &input.expected_native_thread_id,
                resume_cwd,
                resume_model,
                approval_policy,
                sandbox,
                input.resume_developer_instructions.as_deref(),
                self.config.request_timeout,
            )
            .await?;
            if resumed.is_active() {
                return Err(CodexRevertError::ThreadBusy(format!(
                    "Codex thread {} reports active status after resume",
                    input.expected_native_thread_id
                )));
            }
            if !resumed.loaded {
                return Err(CodexRevertError::ThreadNotLoaded {
                    thread_id: input.expected_native_thread_id,
                });
            }
            if let Some(mode) = resumed.history_mode
                && mode != CodexThreadHistoryMode::Paginated
            {
                return Err(CodexRevertError::UnsupportedHistoryMode {
                    thread_id: input.expected_native_thread_id,
                    mode: Some(mode.as_str().to_owned()),
                });
            }
            resumed_before_revert = true;
        }

        let result = match plan.strategy {
            CodexRevertStrategy::NoOp => unreachable!("handled above"),
            CodexRevertStrategy::AfterTurn {
                kept_native_turn_id,
                expected_reverted_turns,
            } => {
                crate::revert::revert_checked_suffix(
                    &handle.conn,
                    &input.expected_native_thread_id,
                    &kept_native_turn_id,
                    expected_reverted_turns,
                    self.config.request_timeout,
                    expected_newest_first,
                )
                .await?
            }
            CodexRevertStrategy::FromKnownTurns {
                native_turn_ids,
                missing_policy,
            } => {
                revert_codex_thread_from_known_turns(
                    &handle.conn,
                    &input.expected_native_thread_id,
                    &native_turn_ids,
                    missing_policy,
                    self.config.request_timeout,
                )
                .await?
            }
        };

        Ok(CodexRollbackThreadOutput {
            session_id: input.session_id,
            thread_id: input.thread_id,
            native_thread_id: result.native_thread_id,
            kept_native_turn_id: plan.kept_native_turn_id,
            before_turn_id: result.before_turn_id,
            resolved_rollback_turn_count: plan.resolved_rollback_turn_count,
            reverted_turn_count: result.reverted_turn_count,
            matched_known_turn_ids: result.matched_known_turn_ids,
            missing_known_turn_ids: result.missing_known_turn_ids,
            reverted: result.reverted,
            resumed_before_revert,
            updated_at: result.updated_at,
            turns_backwards_cursor: result.turns_backwards_cursor,
            items_backwards_cursor: result.items_backwards_cursor,
            thread: result.thread,
        })
    }

    async fn get_session(
        &self,
        session_id: &SessionId,
    ) -> Result<Arc<CodexSessionHandle>, ProviderAdapterError> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                ProviderAdapterError::SessionClosed(format!(
                    "no active Codex session for {session_id}"
                ))
            })
    }

    async fn fetch_models_via_app_server(&self) -> Result<Vec<ProviderModelInfo>, String> {
        let mut args = vec!["app-server".to_owned()];
        args.extend(self.config.extra_args.iter().cloned());

        let mut opts = CodexRpcSpawnOptions::new(&self.config.binary_path, args);
        opts.env = self.config.env.clone();

        let (conn, mut incoming_rx) = CodexRpcConnection::spawn(opts)
            .await
            .map_err(|err| err.to_string())?;

        // Drain server notifications while querying models; reject unexpected requests so Codex doesn't stall.
        let drain_conn = conn.pid();
        let drain_task = tokio::spawn(async move {
            let _ = drain_conn;
            while incoming_rx.recv().await.is_some() {}
        });

        let init_timeout = self
            .config
            .initialize_timeout
            .min(self.config.model_list_timeout);
        let result = async {
            conn.initialize(init_timeout)
                .await
                .map_err(|err| err.to_string())?;

            let mut collected = Vec::new();
            let mut cursor: Option<String> = None;

            for _ in 0..MAX_MODEL_LIST_PAGES {
                let params = match &cursor {
                    Some(c) => json!({ "cursor": c }),
                    None => json!({}),
                };
                let resp = conn
                    .request_with_timeout("model/list", params, self.config.model_list_timeout)
                    .await
                    .map_err(|err| err.to_string())?;
                collected.extend(parse_model_list_response(&resp));
                cursor = resp
                    .as_object()
                    .and_then(|o| o.get("nextCursor"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                if cursor.is_none() {
                    break;
                }
            }

            Ok::<Vec<ProviderModelInfo>, String>(collected)
        }
        .await;

        conn.terminate().await;
        drain_task.abort();

        result
    }
}

#[async_trait]
impl ProviderAdapter for CodexProviderAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.config.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Codex
    }

    fn capabilities(&self) -> ProviderCapabilities {
        codex_capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        match self.fetch_models_via_app_server().await {
            Ok(reported) if !reported.is_empty() => {
                let catalog = build_catalog(reported);
                *self.model_cache.lock().await = catalog.clone();
                Ok(catalog)
            }
            Ok(_) => {
                let cached = self.model_cache.lock().await.clone();
                if cached.is_empty() {
                    Ok(vec![default_model_entry(true)])
                } else {
                    Ok(cached)
                }
            }
            Err(err) => {
                warn!("Codex model/list unavailable, falling back gracefully: {err}");
                let cached = self.model_cache.lock().await.clone();
                if cached.is_empty() {
                    Ok(vec![default_model_entry(true)])
                } else {
                    Ok(cached)
                }
            }
        }
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        let is_lead = input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
        let isolate_mcp = is_lead || input.runtime_policy.isolate_external_mcp;
        let mut merged_env = self.config.env.clone();
        for (k, v) in &input.runtime_policy.env {
            merged_env.insert(k.clone(), v.clone());
        }

        let mut args = vec!["app-server".to_owned()];
        args.extend(self.config.extra_args.iter().cloned());
        if isolate_mcp {
            let disable_args = build_codex_disable_native_mcp_args(
                &merged_env,
                input.runtime_policy.cwd.as_deref(),
            )
            .map_err(ProviderAdapterError::SessionOpenFailed)?;
            args.extend(disable_args);
        }
        args.extend(build_mcp_config_args(&merged_env));
        if !isolate_mcp {
            args.extend(build_extra_mcp_config_args(&input.extra_mcp_servers));
        }

        let mut opts = CodexRpcSpawnOptions::new(&self.config.binary_path, args);
        opts.cwd = input.runtime_policy.cwd.as_deref().map(PathBuf::from);
        opts.env = merged_env;

        let (conn, incoming_rx) = CodexRpcConnection::spawn(opts)
            .await
            .map_err(|err| ProviderAdapterError::SessionOpenFailed(err.to_string()))?;
        let conn = Arc::new(conn);

        if let Err(err) = conn.initialize(self.config.initialize_timeout).await {
            conn.terminate().await;
            return Err(ProviderAdapterError::SessionOpenFailed(err.to_string()));
        }

        if isolate_mcp {
            let mut cursor: Option<String> = None;
            loop {
                let mut req_params = Map::new();
                if let Some(c) = cursor.take() {
                    req_params.insert("cursor".to_owned(), json!(c));
                }
                let status_resp = match conn
                    .request_with_timeout(
                        "mcpServerStatus/list",
                        Value::Object(req_params),
                        self.config.request_timeout,
                    )
                    .await
                {
                    Ok(resp) => resp,
                    Err(err) => {
                        conn.terminate().await;
                        return Err(ProviderAdapterError::SessionOpenFailed(format!(
                            "Codex Lead mcpServerStatus/list check failed: {err}"
                        )));
                    }
                };
                if let Err(msg) = verify_codex_lead_mcp_servers(&status_resp) {
                    conn.terminate().await;
                    return Err(ProviderAdapterError::SessionOpenFailed(msg));
                }
                match status_resp
                    .get("nextCursor")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    Some(next) => cursor = Some(next.to_owned()),
                    None => break,
                }
            }
        }

        let (approval_policy, sandbox) = if is_lead {
            ("never", "read-only")
        } else {
            let (ap, sb, _) = runtime_mode_to_codex_policy(input.runtime_policy.runtime_mode);
            (ap, sb)
        };

        let mut thread_params = Map::new();
        thread_params.insert("approvalPolicy".to_owned(), json!(approval_policy));
        thread_params.insert("sandbox".to_owned(), json!(sandbox));
        if let Some(cwd) = &input.runtime_policy.cwd {
            thread_params.insert("cwd".to_owned(), json!(cwd));
        }
        if input.model_selection.model != CODEX_DEFAULT_MODEL
            && !input.model_selection.model.trim().is_empty()
        {
            thread_params.insert("model".to_owned(), json!(input.model_selection.model));
        }
        if let Some(instructions) = input
            .developer_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            thread_params.insert("developerInstructions".to_owned(), json!(instructions));
        }

        let (thread_result, disposition) = if let Some(existing_id) = input.native_thread_id.as_deref() {
            let mut resume_params = thread_params.clone();
            resume_params.insert("threadId".to_owned(), json!(existing_id));
            match conn
                .request_with_timeout(
                    "thread/resume",
                    Value::Object(resume_params),
                    self.config.request_timeout,
                )
                .await
            {
                Ok(resp) => (Ok(resp), SessionOpenDisposition::Resumed),
                Err(err) if is_missing_codex_rollout_error(&err) => {
                    tracing::warn!(
                        thread_id = %input.thread_id,
                        stale_native_thread_id = existing_id,
                        error = %err,
                        "Codex thread/resume rollout missing; falling back to thread/start"
                    );
                    let res = conn
                        .request_with_timeout(
                            "thread/start",
                            Value::Object(thread_params),
                            self.config.request_timeout,
                        )
                        .await;
                    (res, SessionOpenDisposition::Created)
                }
                Err(err) => (Err(err), SessionOpenDisposition::Created),
            }
        } else {
            let res = conn
                .request_with_timeout(
                    "thread/start",
                    Value::Object(thread_params),
                    self.config.request_timeout,
                )
                .await;
            (res, SessionOpenDisposition::Created)
        };

        let thread_response = match thread_result {
            Ok(resp) => resp,
            Err(err) => {
                conn.terminate().await;
                return Err(ProviderAdapterError::SessionOpenFailed(err.to_string()));
            }
        };

        if is_lead {
            if let Err(msg) = verify_codex_lead_thread_policy(&thread_response) {
                conn.terminate().await;
                return Err(ProviderAdapterError::SessionOpenFailed(msg));
            }
        }

        let native_thread_id = thread_response
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .or_else(|| thread_response.get("threadId").and_then(Value::as_str))
            .map(ToOwned::to_owned)
            .or(input.native_thread_id)
            .unwrap_or_else(|| input.session_id.as_str().to_owned());

        let session_state = Arc::new(Mutex::new(SessionState {
            session_id: input.session_id.clone(),
            thread_id: input.thread_id,
            native_thread_id: native_thread_id.clone(),
            lead_gating: input.runtime_policy.lead_gating,
            active_turn: None,
            pending_requests: HashMap::new(),
            rollback_in_flight: Arc::new(AtomicBool::new(false)),
            closed_emitted: false,
        }));

        let handle = Arc::new(CodexSessionHandle {
            instance_id: self.config.instance_id.clone(),
            conn: Arc::clone(&conn),
            state: Arc::clone(&session_state),
            events,
            latest_rate_limits: Arc::clone(&self.latest_rate_limits),
        });

        self.sessions
            .lock()
            .await
            .insert(input.session_id, Arc::clone(&handle));

        let pump_handle = Arc::clone(&handle);
        let sessions_ref = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            run_event_pump(pump_handle, incoming_rx, sessions_ref).await;
        });

        Ok(ProviderOpenSessionOutput {
            native_thread_id,
            disposition,
        })
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;

        let reasoning_effort = input
            .model_selection
            .options
            .iter()
            .find(|opt| opt.id == "reasoningEffort")
            .and_then(|opt| match &opt.value {
                ProviderOptionValue::String(s) if !s.trim().is_empty() => Some(s.clone()),
                _ => None,
            });

        let turn_input = build_codex_turn_input(
            &input.message.text,
            &input.attachments,
            input.runtime_policy.cwd.as_deref(),
        )?;

        let (native_thread_id, session_lead_gating) = {
            let mut st = handle.state.lock().await;
            if st.rollback_in_flight.load(Ordering::SeqCst) {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a Codex rollback is already in flight on this session".to_owned(),
                ));
            }
            if st.active_turn.is_some() {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "a Codex turn is already active on this session".to_owned(),
                ));
            }
            st.active_turn = Some(ActiveTurnState::new(
                input.thread_id.clone(),
                input.run_id.clone(),
            ));
            (st.native_thread_id.clone(), st.lead_gating)
        };

        let is_lead = session_lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly)
            || input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
        let (approval_policy, sandbox_policy) = if is_lead {
            ("never", json!({ "type": "readOnly" }))
        } else {
            let (ap, _, sp) = runtime_mode_to_codex_policy(input.runtime_policy.runtime_mode);
            (ap, sp)
        };

        let mut params = Map::new();
        params.insert("threadId".to_owned(), json!(native_thread_id));
        params.insert("input".to_owned(), Value::Array(turn_input));
        params.insert("approvalPolicy".to_owned(), json!(approval_policy));
        params.insert("sandboxPolicy".to_owned(), sandbox_policy);
        if let Some(cwd) = &input.runtime_policy.cwd {
            params.insert("cwd".to_owned(), json!(cwd));
        }
        if input.model_selection.model != CODEX_DEFAULT_MODEL
            && !input.model_selection.model.trim().is_empty()
        {
            params.insert("model".to_owned(), json!(input.model_selection.model));
        }
        if let Some(effort) = reasoning_effort {
            params.insert("effort".to_owned(), json!(effort));
        }

        let response = match handle
            .conn
            .request_with_timeout(
                "turn/start",
                Value::Object(params),
                self.config.request_timeout,
            )
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                handle
                    .settle_active_turn(Some((err.to_string(), None)), false, None, false)
                    .await;
                return Err(ProviderAdapterError::TurnStartFailed(err.to_string()));
            }
        };

        if is_lead {
            if let Err(msg) = verify_codex_lead_turn_policy(&response) {
                handle.conn.terminate().await;
                handle
                    .settle_active_turn(Some((msg.clone(), None)), false, None, false)
                    .await;
                return Err(ProviderAdapterError::TurnStartFailed(msg));
            }
        }

        let native_turn_id = response
            .pointer("/turn/id")
            .and_then(Value::as_str)
            .or_else(|| response.get("turnId").and_then(Value::as_str))
            .map(ToOwned::to_owned);

        let emit_started = {
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut()
                && turn.run_id == input.run_id
            {
                if turn.native_turn_id.is_none() {
                    turn.native_turn_id = native_turn_id.clone();
                }
                if !turn.started_emitted {
                    turn.started_emitted = true;
                    Some(ProviderEvent::TurnStarted {
                        thread_id: turn.thread_id.clone(),
                        run_id: turn.run_id.clone(),
                        native_turn_id: turn.native_turn_id.clone(),
                        started_at: IsoDateTime::now(),
                    })
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some(event) = emit_started {
            let _ = handle.events.send(event);
        }

        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let (thread_id, expected_turn_id) = {
            let st = handle.state.lock().await;
            let Some(turn) = st.active_turn.as_ref() else {
                return Err(ProviderAdapterError::SteerFailed(
                    "no active Codex turn to steer".to_owned(),
                ));
            };
            if turn.run_id != input.run_id {
                return Err(ProviderAdapterError::SteerFailed(format!(
                    "Codex run {} is not the active turn",
                    input.run_id
                )));
            }
            let Some(native_turn_id) = turn.native_turn_id.clone() else {
                return Err(ProviderAdapterError::SteerFailed(
                    "active Codex turn has no native turn ID yet".to_owned(),
                ));
            };
            (st.native_thread_id.clone(), native_turn_id)
        };

        handle
            .conn
            .request_with_timeout(
                "turn/steer",
                json!({
                    "threadId": thread_id,
                    "expectedTurnId": expected_turn_id,
                    "input": [{ "type": "text", "text": input.message.text }],
                }),
                self.config.request_timeout,
            )
            .await
            .map_err(|err| ProviderAdapterError::SteerFailed(err.to_string()))?;

        Ok(())
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let (thread_id, turn_id) = {
            let mut st = handle.state.lock().await;
            let Some(turn) = st.active_turn.as_mut() else {
                return Ok(());
            };
            if turn.run_id != input.run_id {
                return Err(ProviderAdapterError::InterruptFailed(format!(
                    "Codex run {} is not the active turn",
                    input.run_id
                )));
            }
            turn.interrupted = true;
            let turn_id = turn.native_turn_id.clone();
            (st.native_thread_id.clone(), turn_id)
        };

        let Some(turn_id) = turn_id else {
            handle.settle_active_turn(None, true, None, true).await;
            return Ok(());
        };

        if let Err(err) = handle
            .conn
            .request_with_timeout(
                "turn/interrupt",
                json!({
                    "threadId": thread_id,
                    "turnId": turn_id,
                }),
                CONTROL_RPC_TIMEOUT,
            )
            .await
        {
            debug!("Codex turn/interrupt failed ({err}); settling locally");
            handle
                .settle_active_turn(None, true, Some(turn_id), true)
                .await;
        }

        Ok(())
    }

    async fn respond_to_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;

        let (rpc_id, result) = {
            let mut st = handle.state.lock().await;
            let matched_key = if st.pending_requests.contains_key(&input.request_id) {
                Some(input.request_id.clone())
            } else if let Some(ref native_id) = input.native_request_id {
                st.pending_requests
                    .iter()
                    .find(|(_, v)| v.native_request_id == *native_id)
                    .map(|(k, _)| k.clone())
            } else {
                None
            }
            .ok_or_else(|| {
                ProviderAdapterError::RequestResponseFailed(format!(
                    "no pending Codex request {}",
                    input.request_id
                ))
            })?;

            let result = {
                let pending = st
                    .pending_requests
                    .get(&matched_key)
                    .expect("matched key exists");
                match pending.method.as_str() {
                    "item/commandExecution/requestApproval"
                    | "item/fileChange/requestApproval" => {
                        json!({ "decision": map_approval_decision(input.decision) })
                    }
                    "item/tool/requestUserInput" => {
                        let answers = format_user_input_answers(
                            input.answers.as_ref(),
                            &pending.question_ids,
                        );
                        json!({ "answers": answers })
                    }
                    "mcpServer/elicitation/request" => {
                        let Some(elicitation) = pending.mcp_elicitation.as_ref() else {
                            return Err(ProviderAdapterError::RequestResponseFailed(
                                "missing MCP elicitation state".to_owned(),
                            ));
                        };
                        // Keep request pending on validation failure so callers can retry cleanly.
                        elicitation
                            .build_response(&input)
                            .map_err(ProviderAdapterError::RequestResponseFailed)?
                    }
                    other => {
                        return Err(ProviderAdapterError::RequestResponseFailed(format!(
                            "unsupported Codex server request method: {other}"
                        )));
                    }
                }
            };

            let pending = st
                .pending_requests
                .remove(&matched_key)
                .expect("matched key exists");
            (pending.rpc_id, result)
        };

        handle
            .conn
            .respond(&rpc_id, result)
            .await
            .map_err(|err| ProviderAdapterError::RequestResponseFailed(err.to_string()))
    }

    fn supports_checkpoint_rewind(&self) -> bool {
        true
    }

    async fn rewind_checkpoint(
        &self,
        input: cgear_contracts::ProviderCheckpointRewind,
    ) -> Result<(), cgear_contracts::ProviderRewindFailure> {
        use crate::revert::{CodexKnownTurn, CodexKnownTurnStatus, CodexRollbackTarget};
        let Some((run, kept)) = input.turns.first() else {
            return Err(cgear_contracts::ProviderRewindFailure::Refused("missing checkpoint target".into()));
        };
        let target = CodexRollbackTarget::AfterTurn {
            run_id: run.clone(),
            expected_native_turn_id: Some(kept.clone()),
        };
        let suffix: Vec<_> = input.turns.iter().skip(1).rev().map(|(_, id)| id.clone()).collect();
        let known_turns = input.turns.into_iter().enumerate().map(|(i, (run_id, id))| {
            CodexKnownTurn {
                thread_id: input.thread_id.clone(), run_id, ordinal: i as u64 + 1,
                status: CodexKnownTurnStatus::Completed, native_turn_id: Some(id),
            }
        }).collect();
        let request = CodexRollbackThreadInput {
            session_id: input.session_id,
            thread_id: input.thread_id,
            expected_native_thread_id: input.native_thread_id,
            target, known_turns,
            missing_known_turns_policy: Default::default(),
            resume_if_not_loaded: false, resume_cwd: None, resume_model: None,
            resume_runtime_mode: None, resume_developer_instructions: None,
        };
        self.rollback_checked(request, Some((&suffix, input.retry_unconfirmed))).await
            .map_err(|e| match e {
                CodexRevertError::Unconfirmed(msg) => cgear_contracts::ProviderRewindFailure::Unconfirmed(msg),
                other => cgear_contracts::ProviderRewindFailure::Refused(other.to_string()),
            })?;
        Ok(())
    }

    async fn query_rate_limits(
        &self,
    ) -> Result<Option<Vec<ProviderRateLimitWindow>>, ProviderAdapterError> {
        Ok(self
            .latest_rate_limits
            .read()
            .ok()
            .and_then(|guard| guard.clone()))
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        let handle = self.sessions.lock().await.remove(session_id);
        let Some(handle) = handle else {
            return Ok(());
        };
        handle.conn.terminate().await;
        handle
            .settle_active_turn(Some(("Session closed".to_owned(), None)), false, None, false)
            .await;
        handle
            .emit_session_closed_once(Some("closed".to_owned()))
            .await;
        Ok(())
    }
}

async fn run_event_pump(
    handle: Arc<CodexSessionHandle>,
    mut incoming_rx: mpsc::UnboundedReceiver<CodexRpcIncoming>,
    sessions: Arc<Mutex<HashMap<SessionId, Arc<CodexSessionHandle>>>>,
) {
    while let Some(msg) = incoming_rx.recv().await {
        match msg {
            CodexRpcIncoming::Notification { method, params } => {
                handle_notification(&handle, &method, &params).await;
            }
            CodexRpcIncoming::Request { id, method, params } => {
                handle_server_request(&handle, id, &method, &params).await;
            }
        }
    }

    let exit_code = handle.conn.exit_code().await;
    let reason = match exit_code {
        Some(code) => format!("codex process exited with code {code}"),
        None => "codex process closed".to_owned(),
    };
    handle
        .settle_active_turn(Some((reason.clone(), None)), false, None, false)
        .await;
    handle.emit_session_closed_once(Some(reason)).await;

    let session_id = handle.state.lock().await.session_id.clone();
    sessions.lock().await.remove(&session_id);
}

async fn handle_notification(handle: &CodexSessionHandle, method: &str, params: &Value) {
    match method {
        "turn/started" => {
            let native_turn_id = params
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                if turn.native_turn_id.is_none() {
                    turn.native_turn_id = native_turn_id;
                }
                if !turn.started_emitted {
                    turn.started_emitted = true;
                    Some(ProviderEvent::TurnStarted {
                        thread_id: turn.thread_id.clone(),
                        run_id: turn.run_id.clone(),
                        native_turn_id: turn.native_turn_id.clone(),
                        started_at: IsoDateTime::now(),
                    })
                } else {
                    None
                }
            };
            if let Some(event) = event {
                let _ = handle.events.send(event);
            }
        }
        "item/agentMessage/delta" => {
            let Some(delta) = params.get("delta").and_then(Value::as_str) else {
                return;
            };
            if delta.is_empty() {
                return;
            }
            let native_item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or("agent_message");
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                let item_id = turn.item_id_for(native_item_id);
                turn.delta_items.insert(native_item_id.to_owned());
                ProviderEvent::TextDelta {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    delta: delta.to_owned(),
                }
            };
            let _ = handle.events.send(event);
        }
        "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
            let Some(delta) = params.get("delta").and_then(Value::as_str) else {
                return;
            };
            if delta.is_empty() {
                return;
            }
            let native_item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or("reasoning");
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                let item_id = turn.item_id_for(native_item_id);
                turn.delta_items.insert(native_item_id.to_owned());
                ProviderEvent::ReasoningDelta {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    delta: delta.to_owned(),
                }
            };
            let _ = handle.events.send(event);
        }
        "item/started" => {
            let Some(item) = params.get("item") else {
                return;
            };
            let Some((tool_name, input)) = describe_tool_item(item) else {
                return;
            };
            let Some(native_item_id) = item.get("id").and_then(Value::as_str) else {
                return;
            };
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                let item_id = turn.item_id_for(native_item_id);
                turn.open_tools.entry(native_item_id.to_owned()).or_insert_with(|| {
                    OpenToolCall {
                        item_id: item_id.clone(),
                        output: String::new(),
                    }
                });
                ProviderEvent::ToolCallStarted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    native_item_id: Some(native_item_id.to_owned()),
                    tool_name,
                    input,
                    started_at: IsoDateTime::now(),
                }
            };
            let _ = handle.events.send(event);
        }
        "item/commandExecution/outputDelta" => {
            let Some(delta) = params.get("delta").and_then(Value::as_str) else {
                return;
            };
            let Some(native_item_id) = params.get("itemId").and_then(Value::as_str) else {
                return;
            };
            let event = {
                let mut st = handle.state.lock().await;
                let Some(turn) = st.active_turn.as_mut() else {
                    return;
                };
                let item_id = turn.item_id_for(native_item_id);
                let open = turn
                    .open_tools
                    .entry(native_item_id.to_owned())
                    .or_insert_with(|| OpenToolCall {
                        item_id: item_id.clone(),
                        output: String::new(),
                    });
                open.output.push_str(delta);
                ProviderEvent::ToolCallUpdated {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    output: Some(Value::String(open.output.clone())),
                    status: ToolCallStatus::InProgress,
                    updated_at: IsoDateTime::now(),
                }
            };
            let _ = handle.events.send(event);
        }
        "thread/settings/updated" => {
            let (is_lead, matches_thread) = {
                let st = handle.state.lock().await;
                let is_lead = st.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
                let matches_thread = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .is_none_or(|tid| tid == st.native_thread_id);
                (is_lead, matches_thread)
            };
            if is_lead
                && matches_thread
                && let Err(msg) = verify_codex_lead_turn_policy(params)
            {
                handle.conn.terminate().await;
                handle
                    .settle_active_turn(Some((msg, None)), false, None, true)
                    .await;
            }
        }
        "item/completed" => {
            let Some(item) = params.get("item") else {
                return;
            };
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(item_type, "contextCompaction" | "context_compaction") {
                let (session_id, thread_id, run_id) = {
                    let st = handle.state.lock().await;
                    (
                        st.session_id.clone(),
                        st.thread_id.clone(),
                        st.active_turn.as_ref().map(|t| t.run_id.clone()),
                    )
                };
                let _ = handle.events.send(ProviderEvent::ContextCompacted {
                    session_id,
                    thread_id,
                    run_id,
                    reason: Some("context_compaction".to_owned()),
                    compacted_at: IsoDateTime::now(),
                });
                return;
            }
            let Some(native_item_id) = item.get("id").and_then(Value::as_str) else {
                return;
            };

            if let Some((tool_name, input)) = describe_tool_item(item) {
                let status = map_codex_item_status(item.get("status").and_then(Value::as_str));
                let exit_code = item
                    .get("exitCode")
                    .and_then(Value::as_i64)
                    .and_then(|v| i32::try_from(v).ok());
                let events = {
                    let mut st = handle.state.lock().await;
                    let Some(turn) = st.active_turn.as_mut() else {
                        return;
                    };
                    let mut out = Vec::new();
                    let was_open = turn.open_tools.remove(native_item_id);
                    let item_id = match &was_open {
                        Some(open) => open.item_id.clone(),
                        None => turn.item_id_for(native_item_id),
                    };
                    let now = IsoDateTime::now();
                    if was_open.is_none() {
                        out.push(ProviderEvent::ToolCallStarted {
                            thread_id: turn.thread_id.clone(),
                            run_id: turn.run_id.clone(),
                            item_id: item_id.clone(),
                            native_item_id: Some(native_item_id.to_owned()),
                            tool_name,
                            input,
                            started_at: now.clone(),
                        });
                    }
                    let output = extract_tool_output(item).or_else(|| {
                        was_open.and_then(|o| {
                            if o.output.is_empty() {
                                None
                            } else {
                                Some(Value::String(o.output))
                            }
                        })
                    });
                    out.push(ProviderEvent::ToolCallCompleted {
                        thread_id: turn.thread_id.clone(),
                        run_id: turn.run_id.clone(),
                        item_id,
                        output,
                        exit_code,
                        status,
                        completed_at: now,
                    });
                    out
                };
                for event in events {
                    let _ = handle.events.send(event);
                }
                return;
            }

            // Fallback: emit final text/reasoning once if no streaming deltas arrived for this item.
            if item_type == "agentMessage" || item_type == "reasoning" {
                let text = if item_type == "agentMessage" {
                    item.get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                } else {
                    extract_reasoning_text(item)
                };
                let Some(text) = text else {
                    return;
                };
                let event = {
                    let mut st = handle.state.lock().await;
                    let Some(turn) = st.active_turn.as_mut() else {
                        return;
                    };
                    if turn.delta_items.contains(native_item_id) {
                        None
                    } else {
                        let item_id = turn.item_id_for(native_item_id);
                        turn.delta_items.insert(native_item_id.to_owned());
                        if item_type == "agentMessage" {
                            Some(ProviderEvent::TextDelta {
                                thread_id: turn.thread_id.clone(),
                                run_id: turn.run_id.clone(),
                                item_id,
                                delta: text,
                            })
                        } else {
                            Some(ProviderEvent::ReasoningDelta {
                                thread_id: turn.thread_id.clone(),
                                run_id: turn.run_id.clone(),
                                item_id,
                                delta: text,
                            })
                        }
                    }
                };
                if let Some(event) = event {
                    let _ = handle.events.send(event);
                }
            }
        }
        "thread/tokenUsage/updated" => {
            if let Some((usage, is_single_step)) = extract_codex_notification_usage(method, params)
            {
                let event = {
                    let mut st = handle.state.lock().await;
                    let session_id = st.session_id.clone();
                    let thread_id = st.thread_id.clone();
                    if let Some(turn) = st.active_turn.as_mut() {
                        turn.record_usage(usage, is_single_step);
                        turn.usage.map(|recorded| ProviderEvent::UsageUpdated {
                            session_id,
                            thread_id,
                            run_id: Some(turn.run_id.clone()),
                            usage: recorded,
                            model_usage: None,
                            delta: is_single_step.then_some(usage),
                            scope_id: None,
                        })
                    } else {
                        Some(ProviderEvent::UsageUpdated {
                            session_id,
                            thread_id,
                            run_id: None,
                            usage,
                            model_usage: None,
                            delta: is_single_step.then_some(usage),
                            scope_id: None,
                        })
                    }
                };
                if let Some(event) = event {
                    let _ = handle.events.send(event);
                }
            }
        }
        "account/rateLimits/updated" => {
            let windows = extract_codex_rate_limit_windows(params);
            if !windows.is_empty() {
                if let Ok(mut guard) = handle.latest_rate_limits.write() {
                    *guard = Some(windows.clone());
                }
                let _ = handle.events.send(ProviderEvent::RateLimitsUpdated {
                    instance_id: handle.instance_id.clone(),
                    windows,
                });
            }
        }
        "error" => {
            let will_retry = params
                .get("willRetry")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if will_retry {
                debug!("Codex transient error (willRetry=true)");
                return;
            }
            let message = params
                .pointer("/error/message")
                .and_then(Value::as_str)
                .or_else(|| params.get("message").and_then(Value::as_str))
                .unwrap_or("Codex turn error")
                .to_owned();
            let code = params
                .pointer("/error/codexErrorInfo")
                .and_then(Value::as_str)
                .or_else(|| params.pointer("/error/code").and_then(Value::as_str))
                .map(ToOwned::to_owned);
            let mut st = handle.state.lock().await;
            if let Some(turn) = st.active_turn.as_mut() {
                turn.failure = Some((message, code));
            }
        }
        "turn/completed" => {
            if let Some((usage, is_single_step)) = extract_codex_notification_usage(method, params)
            {
                let mut st = handle.state.lock().await;
                if let Some(turn) = st.active_turn.as_mut() {
                    turn.record_usage(usage, is_single_step);
                }
            }
            let turn_obj = params.get("turn");
            let native_turn_id = turn_obj
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let status = turn_obj
                .and_then(|t| t.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("completed");
            match status {
                "interrupted" => {
                    handle
                        .settle_active_turn(None, true, native_turn_id, true)
                        .await;
                }
                "failed" => {
                    let message = turn_obj
                        .and_then(|t| t.pointer("/error/message"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let code = turn_obj
                        .and_then(|t| t.pointer("/error/codexErrorInfo"))
                        .and_then(Value::as_str)
                        .or_else(|| {
                            turn_obj
                                .and_then(|t| t.pointer("/error/code"))
                                .and_then(Value::as_str)
                        })
                        .map(ToOwned::to_owned);
                    let override_failure = message.map(|msg| (msg, code));
                    let fallback_failure = if override_failure.is_none() {
                        let has_recorded = handle
                            .state
                            .lock()
                            .await
                            .active_turn
                            .as_ref()
                            .is_some_and(|t| t.failure.is_some());
                        if has_recorded {
                            None
                        } else {
                            Some(("Codex turn failed".to_owned(), None))
                        }
                    } else {
                        override_failure
                    };
                    handle
                        .settle_active_turn(fallback_failure, false, native_turn_id, true)
                        .await;
                }
                _ => {
                    handle
                        .settle_active_turn(None, false, native_turn_id, true)
                        .await;
                }
            }
        }
        other => {
            debug!(method = other, "ignoring unhandled Codex notification");
        }
    }
}

async fn handle_server_request(
    handle: &CodexSessionHandle,
    rpc_id: Value,
    method: &str,
    params: &Value,
) {
    if method == "mcpServer/elicitation/request" {
        handle_mcp_elicitation_request(handle, rpc_id, params).await;
        return;
    }

    let (kind, prompt, reason, tool_name, questions, question_ids) = match method {
        "item/commandExecution/requestApproval" => {
            let prompt = build_command_approval_prompt(params);
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            (
                RuntimeRequestKind::Command,
                prompt,
                reason,
                Some("commandExecution".to_owned()),
                Vec::new(),
                Vec::new(),
            )
        }
        "item/fileChange/requestApproval" => {
            let prompt = params
                .get("grantRoot")
                .and_then(Value::as_str)
                .map(|r| format!("write {r}"));
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            (
                RuntimeRequestKind::FileChange,
                prompt,
                reason,
                Some("fileChange".to_owned()),
                Vec::new(),
                Vec::new(),
            )
        }
        "item/tool/requestUserInput" => {
            let parsed_questions = parse_user_input_questions(params);
            let qids = parsed_questions.iter().map(|q| q.id.clone()).collect();
            (
                RuntimeRequestKind::UserInput,
                None,
                None,
                None,
                parsed_questions,
                qids,
            )
        }
        other => {
            debug!(method = other, "rejecting unsupported Codex server request");
            let _ = handle
                .conn
                .respond_error(&rpc_id, -32601, &format!("unsupported method: {other}"))
                .await;
            return;
        }
    };

    let native_request_id = match &rpc_id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let request_id = RequestId::generate();

    let maybe_event = {
        let mut st = handle.state.lock().await;
        if let Some(turn) = st.active_turn.as_ref() {
            let thread_id = turn.thread_id.clone();
            let run_id = turn.run_id.clone();
            st.pending_requests.insert(
                request_id.clone(),
                PendingServerRequest {
                    rpc_id: rpc_id.clone(),
                    native_request_id: native_request_id.clone(),
                    method: method.to_owned(),
                    question_ids,
                    mcp_elicitation: None,
                },
            );
            Some(ProviderEvent::RuntimeRequestOpened {
                thread_id,
                run_id,
                request_id,
                native_request_id: Some(native_request_id),
                kind,
                prompt,
                reason,
                tool_name,
                input: Some(params.clone()),
                questions,
                created_at: IsoDateTime::now(),
            })
        } else {
            None
        }
    };

    if let Some(event) = maybe_event {
        let _ = handle.events.send(event);
    } else {
        // No active turn to attach the prompt to; reply with cancel/empty so Codex never hangs.
        let payload = if method == "item/tool/requestUserInput" {
            json!({ "answers": {} })
        } else {
            json!({ "decision": "cancel" })
        };
        let _ = handle.conn.respond(&rpc_id, payload).await;
    }
}

async fn handle_mcp_elicitation_request(
    handle: &CodexSessionHandle,
    rpc_id: Value,
    params: &Value,
) {
    let native_request_id = match &rpc_id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let request_id = RequestId::generate();

    let outcome = {
        let mut st = handle.state.lock().await;
        let native_thread_id = st.native_thread_id.clone();
        let Some(turn) = st.active_turn.as_ref() else {
            let mode = params.get("mode").and_then(Value::as_str).unwrap_or("unknown");
            warn!(mode, "cancelled MCP elicitation without an active Codex turn");
            drop(st);
            let _ = handle
                .conn
                .respond(&rpc_id, json!({ "action": "cancel" }))
                .await;
            return;
        };
        let thread_id = turn.thread_id.clone();
        let run_id = turn.run_id.clone();
        let active_turn_id = turn.native_turn_id.as_deref();
        match prepare_mcp_elicitation(params, &native_thread_id, active_turn_id) {
            Ok(prepared) => {
                st.pending_requests.insert(
                    request_id.clone(),
                    PendingServerRequest {
                        rpc_id: rpc_id.clone(),
                        native_request_id: native_request_id.clone(),
                        method: "mcpServer/elicitation/request".to_owned(),
                        question_ids: prepared.question_ids,
                        mcp_elicitation: Some(prepared.pending),
                    },
                );
                Ok(ProviderEvent::RuntimeRequestOpened {
                    thread_id,
                    run_id,
                    request_id,
                    native_request_id: Some(native_request_id),
                    kind: prepared.kind,
                    prompt: prepared.prompt,
                    reason: prepared.reason,
                    tool_name: prepared.tool_name,
                    input: Some(prepared.sanitized_input),
                    questions: prepared.questions,
                    created_at: IsoDateTime::now(),
                })
            }
            Err(rejection) => Err(rejection),
        }
    };

    match outcome {
        // Never auto-approve MCP elicitations, even in full-access mode.
        Ok(event) => {
            let _ = handle.events.send(event);
        }
        Err(rejection) => {
            let mode = params
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let server_name = params
                .get("serverName")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            // Intentionally omit raw params, _meta, message, and default values from logs.
            warn!(
                server_name,
                mode,
                code = rejection.code,
                reason = %rejection.reason,
                "cancelled unsupported or sensitive MCP elicitation"
            );
            let _ = handle
                .conn
                .respond(&rpc_id, json!({ "action": "cancel" }))
                .await;
        }
    }
}

fn describe_tool_item(item: &Value) -> Option<(String, Value)> {
    let item_type = item.get("type").and_then(Value::as_str)?;
    match item_type {
        "commandExecution" => {
            let mut input = Map::new();
            if let Some(cmd) = item.get("command") {
                input.insert("command".to_owned(), cmd.clone());
            }
            if let Some(cwd) = item.get("cwd") {
                input.insert("cwd".to_owned(), cwd.clone());
            }
            Some(("commandExecution".to_owned(), Value::Object(input)))
        }
        "fileChange" => {
            let changes = item
                .get("changes")
                .cloned()
                .unwrap_or_else(|| json!([]));
            Some(("fileChange".to_owned(), json!({ "changes": changes })))
        }
        "mcpToolCall" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
            let args = item.get("arguments").cloned().unwrap_or(Value::Null);
            Some((format!("{server}.{tool}"), args))
        }
        "dynamicToolCall" => {
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
            let name = match item
                .get("namespace")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                Some(ns) => format!("{ns}.{tool}"),
                None => tool.to_owned(),
            };
            let args = item.get("arguments").cloned().unwrap_or(Value::Null);
            Some((name, args))
        }
        "webSearch" => {
            let query = item.get("query").cloned().unwrap_or(Value::Null);
            Some(("webSearch".to_owned(), json!({ "query": query })))
        }
        _ => None,
    }
}

fn extract_tool_output(item: &Value) -> Option<Value> {
    let item_type = item.get("type").and_then(Value::as_str)?;
    match item_type {
        "commandExecution" => item.get("aggregatedOutput").cloned().filter(|v| !v.is_null()),
        "fileChange" => item.get("changes").cloned().filter(|v| !v.is_null()),
        "mcpToolCall" => {
            let result = item.get("result").filter(|v| !v.is_null());
            let error = item.get("error").filter(|v| !v.is_null());
            match (result, error) {
                (Some(r), None) => Some(r.clone()),
                (None, Some(e)) => Some(json!({ "error": e })),
                (Some(r), Some(e)) => Some(json!({ "error": e, "result": r })),
                (None, None) => None,
            }
        }
        "dynamicToolCall" => item
            .get("contentItems")
            .cloned()
            .filter(|v| !v.is_null())
            .or_else(|| {
                if item.get("success").and_then(Value::as_bool) == Some(false) {
                    Some(json!({ "success": false }))
                } else {
                    None
                }
            }),
        "webSearch" => item.get("results").cloned().filter(|v| !v.is_null()),
        _ => None,
    }
}

fn extract_reasoning_text(item: &Value) -> Option<String> {
    let parts = item
        .get("content")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .or_else(|| item.get("summary").and_then(Value::as_array))?;
    let joined: String = parts
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n");
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn codex_usage_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_f64().filter(|v| *v >= 0.0).map(|v| v as u64))
}

fn parse_codex_usage_object(value: &Value) -> Option<TokenUsage> {
    let obj = value.as_object()?;
    let read = |keys: &[&str]| -> Option<u64> {
        keys.iter()
            .find_map(|key| obj.get(*key).and_then(codex_usage_u64))
    };
    let input = read(&["inputTokens", "input_tokens", "input"]);
    let output = read(&["outputTokens", "output_tokens", "output"]);
    let cache_read = read(&[
        "cachedInputTokens",
        "cached_input_tokens",
        "cacheReadInputTokens",
        "cacheReadTokens",
        "cache_read_tokens",
        "cache_read",
    ]);
    let cache_write = read(&[
        "cacheWriteInputTokens",
        "cacheCreationInputTokens",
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
        context_tokens: None,
    })
}

fn parse_codex_reset_at(value: &Value) -> Option<DateTime<Utc>> {
    if let Some(secs) = value.as_i64() {
        return DateTime::from_timestamp(secs, 0);
    }
    if let Some(secs) = value.as_u64().and_then(|v| i64::try_from(v).ok()) {
        return DateTime::from_timestamp(secs, 0);
    }
    value
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc))
}

fn parse_codex_rate_limit_window(
    window_id: &str,
    default_label: Option<&str>,
    obj: &Map<String, Value>,
) -> Option<ProviderRateLimitWindow> {
    let used_percent = obj
        .get("usedPercent")
        .or_else(|| obj.get("used_percent"))
        .and_then(Value::as_f64);
    let remaining = obj.get("remaining").and_then(Value::as_u64);
    let limit = obj.get("limit").and_then(Value::as_u64);
    let resets_at = obj
        .get("resetsAt")
        .or_else(|| obj.get("resets_at"))
        .and_then(parse_codex_reset_at);
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    if used_percent.is_none()
        && remaining.is_none()
        && limit.is_none()
        && resets_at.is_none()
        && status.is_none()
    {
        return None;
    }
    let duration_label = obj
        .get("windowDurationMins")
        .or_else(|| obj.get("window_duration_mins"))
        .and_then(Value::as_u64)
        .map(|mins| format!("{mins}m"));
    let label = obj
        .get("label")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or(duration_label)
        .or_else(|| default_label.map(ToOwned::to_owned));
    Some(ProviderRateLimitWindow {
        window_id: window_id.to_owned(),
        label,
        used_percent,
        remaining,
        limit,
        resets_at,
        status,
    })
}

fn extract_codex_rate_limit_windows(params: &Value) -> Vec<ProviderRateLimitWindow> {
    let root = params
        .get("rateLimits")
        .or_else(|| params.get("rate_limits"))
        .unwrap_or(params);
    let Some(obj) = root.as_object() else {
        return Vec::new();
    };
    let mut windows = Vec::new();
    let prefix = obj
        .get("limitId")
        .or_else(|| obj.get("limit_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let limit_name = obj
        .get("limitName")
        .or_else(|| obj.get("limit_name"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    for key in ["primary", "secondary"] {
        if let Some(win_obj) = obj.get(key).and_then(Value::as_object) {
            let window_id = match prefix {
                Some(p) => format!("{p}:{key}"),
                None => key.to_owned(),
            };
            if let Some(win) = parse_codex_rate_limit_window(&window_id, limit_name, win_obj) {
                windows.push(win);
            }
        }
    }
    if let Some(arr) = obj.get("windows").and_then(Value::as_array) {
        for (idx, item) in arr.iter().enumerate() {
            if let Some(win_obj) = item.as_object() {
                let window_id = win_obj
                    .get("windowId")
                    .or_else(|| win_obj.get("window_id"))
                    .or_else(|| win_obj.get("id"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| format!("window_{idx}"));
                if let Some(win) = parse_codex_rate_limit_window(&window_id, limit_name, win_obj) {
                    windows.push(win);
                }
            }
        }
    }
    windows
}

fn mark_codex_single_step_usage(mut usage: TokenUsage) -> (TokenUsage, bool) {
    usage.context_tokens = (usage.total_tokens > 0).then_some(usage.total_tokens);
    (usage, true)
}

fn extract_codex_notification_usage(method: &str, params: &Value) -> Option<(TokenUsage, bool)> {
    match method {
        "thread/tokenUsage/updated" => {
            if let Some(root) = params
                .get("tokenUsage")
                .or_else(|| params.get("token_usage"))
            {
                let preferred = root
                    .get("last")
                    .or_else(|| root.get("lastTokenUsage"))
                    .or_else(|| root.get("last_token_usage"));
                if let Some(usage) = preferred.and_then(parse_codex_usage_object) {
                    return Some(mark_codex_single_step_usage(usage));
                }
                let cumulative = root
                    .get("total")
                    .or_else(|| root.get("totalTokenUsage"))
                    .or_else(|| root.get("total_token_usage"));
                if let Some(usage) = cumulative.and_then(parse_codex_usage_object) {
                    return Some((usage, false));
                }
                if let Some(usage) = parse_codex_usage_object(root) {
                    return Some((usage, false));
                }
            }
            params
                .get("lastTokenUsage")
                .or_else(|| params.get("last_token_usage"))
                .and_then(parse_codex_usage_object)
                .map(mark_codex_single_step_usage)
                .or_else(|| {
                    params
                        .get("usage")
                        .and_then(parse_codex_usage_object)
                        .map(|usage| (usage, false))
                })
                .or_else(|| {
                    params
                        .get("totalTokenUsage")
                        .or_else(|| params.get("total_token_usage"))
                        .and_then(parse_codex_usage_object)
                        .map(|usage| (usage, false))
                })
                .or_else(|| parse_codex_usage_object(params).map(|usage| (usage, false)))
        }
        "turn/completed" => params
            .get("usage")
            .and_then(parse_codex_usage_object)
            .or_else(|| {
                params
                    .get("turn")
                    .and_then(|turn| turn.get("usage"))
                    .and_then(parse_codex_usage_object)
            })
            .map(|usage| (usage, false)),
        _ => None,
    }
}

fn map_codex_item_status(status: Option<&str>) -> ToolCallStatus {
    match status {
        Some("inProgress") => ToolCallStatus::InProgress,
        Some("completed") => ToolCallStatus::Completed,
        Some("failed") => ToolCallStatus::Failed,
        Some("declined") => ToolCallStatus::Declined,
        _ => ToolCallStatus::Completed,
    }
}

fn build_command_approval_prompt(params: &Value) -> Option<String> {
    let mut lines = Vec::new();
    if let Some(cmd) = params
        .get("command")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        lines.push(cmd.to_owned());
    }
    if let Some(cwd) = params
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        lines.push(format!("cwd {cwd}"));
    }
    if let Some(net) = params
        .get("networkApprovalContext")
        .and_then(Value::as_object)
        && let (Some(proto), Some(host)) = (
            net.get("protocol").and_then(Value::as_str),
            net.get("host").and_then(Value::as_str),
        )
    {
        lines.push(format!("network {proto} {host}"));
    }
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

fn parse_user_input_questions(params: &Value) -> Vec<UserInputQuestion> {
    let Some(items) = params.get("questions").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|q| {
            let obj = q.as_object()?;
            let id = obj.get("id").and_then(Value::as_str)?.to_owned();
            let header = obj
                .get("header")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let question = obj
                .get("question")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let options: Vec<UserInputOption> = obj
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|opt| {
                            let o = opt.as_object()?;
                            Some(UserInputOption {
                                label: o.get("label").and_then(Value::as_str)?.to_owned(),
                                description: o
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_owned(),
                                value: o
                                    .get("value")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let is_secret = obj.get("isSecret").and_then(Value::as_bool);
            let raw_allow_custom = obj.get("isOther").and_then(Value::as_bool);
            let allow_custom_answer = if options.is_empty() && is_secret == Some(true) {
                Some(true)
            } else {
                raw_allow_custom
            };
            Some(UserInputQuestion {
                id,
                header,
                question,
                options,
                allow_custom_answer,
                multi_select: obj
                    .get("multiSelect")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                is_secret,
            })
        })
        .collect()
}

fn format_user_input_answers(answers: Option<&Value>, question_ids: &[String]) -> Value {
    let Some(map) = answers.and_then(Value::as_object) else {
        return json!({});
    };
    let mut out = Map::new();
    for (key, value) in map {
        if !question_ids.is_empty() && !question_ids.iter().any(|id| id == key) {
            continue;
        }
        let formatted = if let Some(arr) = value
            .as_object()
            .and_then(|o| o.get("answers"))
            .and_then(Value::as_array)
        {
            let strings: Vec<String> = arr.iter().map(value_to_string).collect();
            json!({ "answers": strings })
        } else if let Some(arr) = value.as_array() {
            let strings: Vec<String> = arr.iter().map(value_to_string).collect();
            json!({ "answers": strings })
        } else if value.is_null() {
            json!({ "answers": [] })
        } else {
            json!({ "answers": [value_to_string(value)] })
        };
        out.insert(key.clone(), formatted);
    }
    Value::Object(out)
}

fn value_to_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod lead_mcp_isolation_tests {
    use super::*;

    #[test]
    fn disable_native_mcp_args_always_disables_apps_and_plugins() {
        let missing_home = std::env::temp_dir().join("cgear-codex-nonexistent-home-test");
        let mut env = BTreeMap::new();
        env.insert(
            "CODEX_HOME".to_owned(),
            missing_home.to_string_lossy().into_owned(),
        );
        let args = build_codex_disable_native_mcp_args(&env, None).expect("disable args");
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "-c" && pair[1] == "features.apps=false"),
            "expected features.apps=false in {args:?}"
        );
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "-c" && pair[1] == "features.plugins=false"),
            "expected features.plugins=false in {args:?}"
        );
    }

    #[test]
    fn parse_user_input_questions_preserves_is_secret() {
        let params = json!({
            "questions": [
                {
                    "id": "token",
                    "header": "API Token",
                    "question": "Enter your API token",
                    "isOther": true,
                    "isSecret": true,
                    "multiSelect": false,
                    "options": []
                },
                {
                    "id": "region",
                    "header": "Region",
                    "question": "Choose region",
                    "isSecret": false,
                    "options": [{ "label": "us-east-1", "description": "Virginia" }]
                },
                {
                    "id": "plain",
                    "header": "Note",
                    "question": "Any note?",
                    "options": []
                },
                {
                    "id": "locked_secret",
                    "header": "PIN",
                    "question": "Enter PIN",
                    "isOther": false,
                    "isSecret": true,
                    "options": []
                }
            ]
        });
        let questions = parse_user_input_questions(&params);
        assert_eq!(questions.len(), 4);
        assert_eq!(questions[0].is_secret, Some(true));
        assert_eq!(questions[0].allow_custom_answer, Some(true));
        assert_eq!(questions[1].is_secret, Some(false));
        assert_eq!(questions[2].is_secret, None);
        assert_eq!(questions[3].is_secret, Some(true));
        assert_eq!(questions[3].allow_custom_answer, Some(true));
    }
}
