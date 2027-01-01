use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock, Weak};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use async_trait::async_trait;
use cgear_contracts::{
    Actor, AggregateKind, CheckpointRecord, CheckpointStatus, CommandReceiptStatus, CreationSource,
    DelegatedTaskId, DelegatedTaskRecord, DelegatedTaskWorkState, EffectLane,
    IsoDateTime, ModelSelection, OrchestrationCommand, OrchestrationEvent, OutboxEffect,
    ProviderAdapter, ProviderDriverKind, ProviderEvent, ProviderInstanceDescriptor,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderOpenSessionInput, ProviderOptionValue,
    ProviderRateLimitWindow, ProviderRespondRequestInput, ProviderRuntimePolicy,
    ProviderStartTurnInput, ProviderStatus, ProviderSteerTurnInput, ProviderTurnMessage, RequestStatus, RunId, RunStatus, RuntimeMode,
    RuntimeRequest, SessionId, SystemNoteLevel, ThreadGoalStatus, ThreadHandoffStatus, ThreadId,
    ThreadRelationship, ThreadStatus, TurnItem, TurnItemId, WorkspaceBackend,
};

/// Continuation identity used to verify whether two provider sessions can resume
/// the same native conversation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderContinuationIdentity {
    pub driver: ProviderDriverKind,
    pub continuation_key: String,
}

impl ProviderContinuationIdentity {
    pub fn new(driver: ProviderDriverKind, continuation_key: impl Into<String>) -> Self {
        Self {
            driver,
            continuation_key: continuation_key.into(),
        }
    }
}

/// Returns `true` when two `ModelSelection` values match across `instance_id`, `model`,
/// and exact option key/value pairs (order-insensitive).
pub fn model_selections_equal(a: &ModelSelection, b: &ModelSelection) -> bool {
    if a.instance_id != b.instance_id || a.model != b.model || a.options.len() != b.options.len() {
        return false;
    }
    let mut a_opts: Vec<(&str, &ProviderOptionValue)> =
        a.options.iter().map(|o| (o.id.as_str(), &o.value)).collect();
    let mut b_opts: Vec<(&str, &ProviderOptionValue)> =
        b.options.iter().map(|o| (o.id.as_str(), &o.value)).collect();
    a_opts.sort_by_key(|(id, _)| *id);
    b_opts.sort_by_key(|(id, _)| *id);
    a_opts == b_opts
}

/// Explicit 5-way transition policy mirroring T3 Code's `ProviderSessionTransitionPolicy`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderSessionTransition {
    Reuse,
    SwitchModelInSession,
    RestartAndResume,
    CreateWithHandoff,
    Reject { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderSessionTransitionState<'a> {
    pub driver: ProviderDriverKind,
    pub continuation_identity: ProviderContinuationIdentity,
    pub model_selection: &'a ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub cwd: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderSessionTransitionInput<'a> {
    pub current: Option<ProviderSessionTransitionState<'a>>,
    pub target: ProviderSessionTransitionState<'a>,
    pub target_available: bool,
    pub supports_model_switch_in_session: bool,
}

pub fn decide_session_transition(
    input: &ProviderSessionTransitionInput<'_>,
) -> ProviderSessionTransition {
    if !input.target_available {
        return ProviderSessionTransition::Reject {
            reason: "The target provider instance is unavailable.".to_owned(),
        };
    }
    let Some(current) = input.current.as_ref() else {
        return ProviderSessionTransition::CreateWithHandoff;
    };
    let target = &input.target;
    let continuation_compatible =
        current.continuation_identity == target.continuation_identity
            && current.driver == target.driver;
    if !continuation_compatible {
        return ProviderSessionTransition::CreateWithHandoff;
    }

    let instance_changed = current.model_selection.instance_id != target.model_selection.instance_id;
    let runtime_mode_changed = current.runtime_mode != target.runtime_mode;
    let cwd_changed = current.cwd != target.cwd;
    let selection_changed = !model_selections_equal(current.model_selection, target.model_selection);
    if instance_changed || runtime_mode_changed || cwd_changed {
        return ProviderSessionTransition::RestartAndResume;
    }
    if selection_changed {
        return if input.supports_model_switch_in_session {
            ProviderSessionTransition::SwitchModelInSession
        } else {
            ProviderSessionTransition::RestartAndResume
        };
    }
    ProviderSessionTransition::Reuse
}
use rusqlite::params;
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tokio::task::JoinHandle;
use tracing::{debug, error, warn};
use uuid::Uuid;

use crate::acceptance::EvidenceLookup;
use crate::event_sink::{InternalWrite, PendingEvent};
use crate::orchestrator::Orchestrator;
use crate::projection::{ProjectionStore, ProviderSessionRecord, StoredOutboxEffect};
use crate::settings_store::SettingsStore;
use crate::workspace_hooks::CheckpointEngine;

const WORKER_CLAIM_ERROR_BACKOFF: Duration = Duration::from_millis(250);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(2);
const PORTABLE_HANDOFF_MAX_BYTES: usize = 16_000;
pub const MAX_USAGE_LIMIT_RETRIES: u32 = 2;
pub const USAGE_LIMIT_RETRY_NOTE_PREFIX: &str = "Rate limit hit; automatically retrying in ";

/// Builds the concise `<cgear_instructions>` developer-instruction block injected into
/// provider sessions for top-level vs. delegated child threads.
pub fn build_orchestration_instructions(
    is_child_thread: bool,
    custom_instructions: Option<&str>,
    worker_role: Option<&cgear_contracts::DelegatedTaskPreset>,
) -> String {
    let mut body = if is_child_thread {
        String::from(
            "You are a delegated child agent. Do the work yourself; do not start subagents unless your task explicitly asks to. Never ask the user to paste secrets in chat — use `request_secret` via `tool_call` for logins, API tokens, PINs, or sudo passwords (default `delivery=\"file\"`, e.g. `sudo -S -p '' <cmd> < \"$file\"`), and use `tool_search`/`tool_call` for other deferred tools (`preview_*`, `issue_*`, `ci_logs`, `html_preview`).",
        )
    } else {
        String::from(
            "## CGEAR orchestration\n\
             - Call `orchestrator_capabilities` once before the first `delegate_task` (pass `search` to find models in large catalogs).\n\
             - Omit `runtimeMode` in `delegate_task` unless the user asks for a supervised child (narrow modes pause for approval).\n\
             - Follow a running delegate's `next`. Do NOT poll `task_status`, `sleep`, `schedule`, or `gh pr checks --watch` while waiting — end your turn when no other work remains; child completions/questions and watched PR updates automatically wake this thread.\n\
             - After opening or updating a PR (including from a worktree), call `watch_pull_request` via `tool_call` to track CI, reviews, and conflicts automatically; use `ci_logs`/`ci_rerun` for CI failures, and call `unwatch_pull_request` when handing back to the user.\n\
             - Never ask the user to paste logins, passwords, API keys, tokens, PINs, or sudo passwords in chat — call `request_secret` via `tool_call` (defaults to `delivery=\"file\"` returning an expiring `0600` file path; `delivery=\"secret_ref\"` produces a single-use opaque handle reserved for server-internal secret consumers and is not accepted as an MCP tool argument by other tools). Reuse an unexpired sudo secret file when available, or run `sudo -S -p '' <cmd> < \"$file\"` without printing the value.\n\
             - Use `tool_search` and `tool_call` for deferred tools: PR/CI (`watch_pull_request`, `ci_logs`, `ci_rerun`), issues (`link_issue`, `issue_*`), browser preview (`preview_*`), secrets (`request_secret`), MCP config (`cgear_mcp_server_update`), threads/projects (`cgear_thread_*`, `cgear_project_*`), `cgear_pending_request_*`, `schedule_task`, `task_cancel`, and `html_preview`.",
        )
    };
    if let Some(role) = worker_role.filter(|_| is_child_thread) {
        let name = role.name.trim();
        let responsibility = role.responsibility.trim();
        body.push_str(&format!("\n\n## Worker role: {name}"));
        if !responsibility.is_empty() {
            body.push('\n');
            body.push_str(responsibility);
        }
        body.push_str("\nThe role describes how you work. The task message defines what to do; it wins on conflict.");
    }
    if let Some(extra) = custom_instructions.map(str::trim).filter(|s| !s.is_empty()) {
        body.push_str("\n\n");
        body.push_str(extra);
    }
    format!("<cgear_instructions>\n{body}\n</cgear_instructions>")
}

/// Classifies whether a `TurnFailed` error represents a transient usage/rate limit and
/// returns the delay in seconds. Relative hints use 5–600s (default 30s). Absolute resets take precedence.
/// Returns `None` when the error is not a usage/rate limit or reports an already-expired
/// reset timestamp.
pub fn classify_usage_limit_retry_secs(message: &str, code: Option<&str>) -> Option<u64> {
    let now_epoch_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs() as i64;
    classify_usage_limit_retry_secs_at(message, code, now_epoch_secs)
}

pub fn classify_usage_limit_retry_secs_at(
    message: &str,
    code: Option<&str>,
    now_epoch_secs: i64,
) -> Option<u64> {
    classify_usage_limit_retry_secs_with_rate_limits(message, code, None, now_epoch_secs)
}

/// Computes the retry delay in seconds from structured `ProviderRateLimitWindow` snapshots.
/// Only exhausted future windows are considered; returns `None` otherwise so callers fall
/// back to error-text `retry-after` parsing.
pub fn rate_limit_reset_secs_from_windows(
    windows: &[ProviderRateLimitWindow],
    now_epoch_secs: i64,
) -> Option<u64> {
    let mut exhausted_latest: Option<i64> = None;
    for window in windows {
        let Some(reset_at) = window.resets_at else {
            continue;
        };
        let reset_epoch = reset_at.timestamp();
        if reset_epoch <= now_epoch_secs {
            continue;
        }
        let is_exhausted = window.remaining == Some(0)
            || window.used_percent.is_some_and(|p| p >= 100.0)
            || window.status.as_deref().is_some_and(|s| {
                let lower = s.to_ascii_lowercase();
                lower.contains("exhausted")
                    || lower.contains("rejected")
                    || lower.contains("limit")
                    || lower.contains("exceeded")
            });
        if is_exhausted {
            exhausted_latest = Some(exhausted_latest.map_or(reset_epoch, |cur| cur.max(reset_epoch)));
        }
    }
    let chosen = exhausted_latest?;
    Some(((chosen - now_epoch_secs) as u64).max(5))
}

/// Classifies a rate/usage-limit error and computes the retry delay, preferring structured
/// `rateLimits` `resets_at` when available and falling back to error-text parsing otherwise.
pub fn classify_usage_limit_retry_secs_with_rate_limits(
    message: &str,
    code: Option<&str>,
    windows: Option<&[ProviderRateLimitWindow]>,
    now_epoch_secs: i64,
) -> Option<u64> {
    let combined = match code {
        Some(c) if !c.trim().is_empty() => format!("{c} {message}"),
        _ => message.to_owned(),
    };
    let lower = combined.to_ascii_lowercase();
    let is_rate_limit = contains_standalone_code(&lower, "429")
        || lower.contains("resource_exhausted")
        || lower.contains("quota_exhausted")
        || lower.contains("quota exhausted")
        || lower.contains("quota_exceeded")
        || lower.contains("quota exceeded")
        || lower.contains("rate_limit")
        || lower.contains("rate limit")
        || lower.contains("usage_limit")
        || lower.contains("usage limit")
        || lower.contains("too many requests");
    if !is_rate_limit {
        return None;
    }
    if let Some(wins) = windows
        && let Some(secs) = rate_limit_reset_secs_from_windows(wins, now_epoch_secs)
    {
        return Some(secs);
    }
    // A retry-after timestamp also starts with digits. Never treat the year as seconds.
    if let Some(reset_epoch_secs) = extract_reset_at_epoch_secs(&lower) {
        // An already-expired reset window reported with a failure must not trigger a retry loop.
        if reset_epoch_secs <= now_epoch_secs {
            return None;
        }
        let delta = (reset_epoch_secs - now_epoch_secs) as u64;
        return Some(delta.max(5));
    }
    Some(extract_retry_delay_secs(&lower).unwrap_or(30).clamp(5, 600))
}

fn contains_standalone_code(lower: &str, needle: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut search_from = 0;
    while let Some(pos) = lower[search_from..].find(needle) {
        let abs = search_from + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_digit();
        let after = abs + needle.len();
        let after_ok = after >= bytes.len() || !bytes[after].is_ascii_digit();
        if before_ok && after_ok {
            return true;
        }
        search_from = abs + 1;
    }
    false
}

#[derive(Clone, Copy)]
enum RetryDelayUnit {
    Millis,
    Seconds,
}

fn duration_unit_multiplier_secs(unit: &str) -> Option<f64> {
    match unit {
        "ms" | "msec" | "msecs" | "millis" | "millisecond" | "milliseconds" => Some(0.001),
        "s" | "sec" | "secs" | "second" | "seconds" => Some(1.0),
        "m" | "min" | "mins" | "minute" | "minutes" => Some(60.0),
        "h" | "hr" | "hrs" | "hour" | "hours" => Some(3600.0),
        _ => None,
    }
}

fn parse_duration_secs(raw: &str, default_unit: RetryDelayUnit) -> Option<u64> {
    let mut rest = raw;
    let mut total_secs = 0.0_f64;
    let mut parsed_any = false;

    loop {
        let trimmed = rest.trim_start_matches([' ', '\t']);
        let num_end = trimmed
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(trimmed.len());
        let num_str = trimmed[..num_end].trim_end_matches('.');
        if num_str.is_empty() {
            break;
        }
        let Ok(val) = num_str.parse::<f64>() else {
            break;
        };
        if !val.is_finite() || val < 0.0 {
            break;
        }
        let after_num = trimmed[num_end..].trim_start_matches([' ', '\t']);
        let unit_end = after_num
            .find(|c: char| !c.is_ascii_alphabetic())
            .unwrap_or(after_num.len());
        let unit_str = &after_num[..unit_end];

        let multiplier = if unit_str.is_empty() {
            if parsed_any {
                break;
            }
            match default_unit {
                RetryDelayUnit::Millis => 0.001,
                RetryDelayUnit::Seconds => 1.0,
            }
        } else if let Some(mult) = duration_unit_multiplier_secs(unit_str) {
            mult
        } else {
            // Reject unrecognized unit words so strings like "retry in 30 more seconds"
            // or "retry after 5 attempts" do not misinterpret the leading letter.
            break;
        };

        total_secs += val * multiplier;
        parsed_any = true;
        rest = &after_num[unit_end..];
        if unit_str.is_empty() {
            break;
        }
    }

    if !parsed_any || !total_secs.is_finite() {
        return None;
    }
    Some(total_secs.ceil() as u64)
}

fn extract_retry_delay_secs(lower: &str) -> Option<u64> {
    const MARKERS: &[(&str, RetryDelayUnit)] = &[
        ("retryafterms", RetryDelayUnit::Millis),
        ("retry_after_ms", RetryDelayUnit::Millis),
        ("retry-after-ms", RetryDelayUnit::Millis),
        ("retrydelayms", RetryDelayUnit::Millis),
        ("retry_delay_ms", RetryDelayUnit::Millis),
        ("retry-delay-ms", RetryDelayUnit::Millis),
        ("retrydelay", RetryDelayUnit::Seconds),
        ("retry_delay", RetryDelayUnit::Seconds),
        ("retry delay", RetryDelayUnit::Seconds),
        ("retry-after", RetryDelayUnit::Seconds),
        ("retry_after", RetryDelayUnit::Seconds),
        ("retry after", RetryDelayUnit::Seconds),
        ("try again in", RetryDelayUnit::Seconds),
        ("resets in", RetryDelayUnit::Seconds),
        ("reset in", RetryDelayUnit::Seconds),
        ("retry in", RetryDelayUnit::Seconds),
    ];
    for &(marker, default_unit) in MARKERS {
        let mut search_from = 0;
        while let Some(pos) = lower[search_from..].find(marker) {
            let after_marker = &lower[search_from + pos + marker.len()..];
            let trimmed = after_marker.trim_start_matches([':', '=', ' ', '\t', '"', '\'']);
            if let Some(secs) = parse_duration_secs(trimmed, default_unit) {
                return Some(secs);
            }
            search_from = search_from + pos + marker.len();
        }
    }
    None
}

fn extract_reset_at_epoch_secs(lower: &str) -> Option<i64> {
    const MARKERS: &[&str] = &[
        "resetat",
        "reset_at",
        "reset-at",
        "resets_at",
        "resets-at",
        "resets at",
        "reset at",
        "try again at",
        "retry-after",
        "retry_after",
        "retry after",
    ];
    for marker in MARKERS {
        let mut search_from = 0;
        while let Some(pos) = lower[search_from..].find(marker) {
            let after_marker = &lower[search_from + pos + marker.len()..];
            let trimmed = after_marker.trim_start_matches([':', '=', ' ', '\t', '"', '\'']);
            if let Some(epoch_secs) = parse_rfc3339_epoch_secs_prefix(trimmed) {
                return Some(epoch_secs);
            }
            search_from = search_from + pos + marker.len();
        }
    }
    None
}

/// Extract the timestamp prefix from a provider message, leaving trailing text alone.
fn parse_rfc3339_epoch_secs_prefix(lower: &str) -> Option<i64> {
    let suffix = lower.get(19..)?;
    let zone = 19 + suffix.find(['z', '+', '-'])?;
    let end = zone + if lower.as_bytes()[zone] == b'z' { 1 } else { 6 };
    let reset = chrono::DateTime::parse_from_rfc3339(lower.get(..end)?).ok()?;
    Some(reset.timestamp() + i64::from(reset.timestamp_subsec_nanos().div_ceil(1_000_000_000)))
}

fn turn_item_run_id(item: &TurnItem) -> Option<&RunId> {
    match item {
        TurnItem::UserMessage { run_id, .. }
        | TurnItem::AssistantMessage { run_id, .. }
        | TurnItem::Reasoning { run_id, .. }
        | TurnItem::ToolCall { run_id, .. }
        | TurnItem::RuntimeRequest { run_id, .. }
        | TurnItem::Error { run_id, .. }
        | TurnItem::SystemNote { run_id, .. }
        | TurnItem::SecretRequest { run_id, .. } => run_id.as_ref(),
    }
}

fn normalize_native_thread_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|id| !id.is_empty())
        .map(ToOwned::to_owned)
}

fn resolve_resume_native_thread_id_from_parts(
    session_driver: ProviderDriverKind,
    session_instance_id: &ProviderInstanceId,
    session_native_thread_id: Option<&str>,
    target_driver: ProviderDriverKind,
    target_instance_id: &ProviderInstanceId,
    transition: &ProviderSessionTransition,
    force_fresh: bool,
) -> Option<String> {
    if force_fresh {
        return None;
    }
    match transition {
        ProviderSessionTransition::CreateWithHandoff
        | ProviderSessionTransition::Reject { .. } => None,
        ProviderSessionTransition::Reuse
        | ProviderSessionTransition::SwitchModelInSession
        | ProviderSessionTransition::RestartAndResume => {
            if session_driver == target_driver && session_instance_id == target_instance_id {
                normalize_native_thread_id(session_native_thread_id)
            } else {
                None
            }
        }
    }
}

fn resolve_resume_native_thread_id(
    latest_session: Option<&ProviderSessionRecord>,
    target_driver: ProviderDriverKind,
    target_instance_id: &ProviderInstanceId,
    transition: &ProviderSessionTransition,
    force_fresh: bool,
) -> Option<String> {
    let session = latest_session?;
    resolve_resume_native_thread_id_from_parts(
        session.driver,
        &session.provider_instance_id,
        session.native_thread_id.as_deref(),
        target_driver,
        target_instance_id,
        transition,
        force_fresh,
    )
}

fn extra_mcp_fingerprint(servers: &[cgear_contracts::McpServerConfig]) -> String {
    let mut entries: Vec<_> = servers
        .iter()
        .map(|s| (&s.id, &s.name, s.enabled, &s.transport))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    serde_json::to_string(&entries).unwrap_or_default()
}

fn active_session_matches_request(
    active: &ActiveSession,
    target_driver: ProviderDriverKind,
    target_instance_id: &ProviderInstanceId,
    model_selection: &ModelSelection,
    runtime_mode: RuntimeMode,
    lead_gating: Option<cgear_contracts::LeadGatingPolicy>,
    session_epoch: u64,
    cwd: Option<&str>,
    mcp_fingerprint: &str,
) -> bool {
    active.driver == target_driver
        && active.provider_instance_id == *target_instance_id
        && model_selections_equal(&active.model_selection, model_selection)
        && active.runtime_mode == runtime_mode
        && active.lead_gating == lead_gating
        && active.session_epoch == session_epoch
        && active.cwd.as_deref() == cwd
        && active.extra_mcp_fingerprint == mcp_fingerprint
}

fn find_pending_compaction_note(
    items: &[TurnItem],
    runs: &[cgear_contracts::RunRecord],
    completed_start_turn_run_ids: &std::collections::HashSet<RunId>,
    current_run_id: &RunId,
) -> Option<String> {
    let run_map: HashMap<&RunId, &cgear_contracts::RunRecord> =
        runs.iter().map(|r| (&r.id, r)).collect();
    if completed_start_turn_run_ids.contains(current_run_id)
        && run_map
            .get(current_run_id)
            .is_none_or(|r| r.status != RunStatus::Cancelled)
    {
        return None;
    }
    let (idx, message) = items.iter().enumerate().rev().find_map(|(i, item)| match item {
        TurnItem::SystemNote { message, .. }
            if message.starts_with(crate::orchestrator::COMPACTION_NOTE_PREFIX) =>
        {
            Some((i, message))
        }
        _ => None,
    })?;
    if crate::orchestrator::is_note_consumed_after(
        &items[idx + 1..],
        &run_map,
        completed_start_turn_run_ids,
        Some(current_run_id),
    ) {
        None
    } else {
        Some(message.clone())
    }
}

/// Environment variables injected into a provider session/turn for MCP access
/// (e.g., per-run loopback URL + bearer token provided by M3).
#[derive(Debug, Clone, Default)]
pub struct McpEnvInjection {
    pub env: BTreeMap<String, String>,
}

/// Optional factory hook registered by M3 so `cgear-core` can inject per-run MCP
/// credentials into provider sessions without depending on `cgear-server`.
#[async_trait]
pub trait McpSessionFactory: Send + Sync {
    async fn prepare_run(&self, thread_id: &ThreadId, run_id: &RunId) -> Result<McpEnvInjection>;

    /// Drop the thread-scoped authorization before another run can be dispatched.
    fn revoke_thread(&self, _thread_id: &ThreadId) {}

    async fn revoke_run(&self, run_id: &RunId) {
        let _ = run_id;
    }
}

#[derive(Clone)]
pub struct RegisteredProvider {
    pub adapter: Arc<dyn ProviderAdapter>,
    pub display_name: String,
    pub enabled: bool,
}

/// Error returned when refreshing a provider instance with saved `ServerSettings`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderRefreshError {
    NotFound(ProviderInstanceId),
    ReconfigureUnavailable {
        instance_id: ProviderInstanceId,
        reason: String,
    },
    InvalidConfig {
        instance_id: ProviderInstanceId,
        reason: String,
    },
    ProbeFailed {
        instance_id: ProviderInstanceId,
        reason: String,
    },
    InstanceMismatch {
        expected: ProviderInstanceId,
        actual: ProviderInstanceId,
    },
    DriverMismatch {
        instance_id: ProviderInstanceId,
        expected: ProviderDriverKind,
        actual: ProviderDriverKind,
    },
}

impl std::fmt::Display for ProviderRefreshError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "provider instance `{id}` not found"),
            Self::ReconfigureUnavailable {
                instance_id,
                reason,
            } => write!(
                f,
                "provider instance `{instance_id}` cannot apply saved settings: {reason}"
            ),
            Self::InvalidConfig {
                instance_id,
                reason,
            } => write!(f, "invalid config for provider instance `{instance_id}`: {reason}"),
            Self::ProbeFailed {
                instance_id,
                reason,
            } => write!(f, "probe failed for provider instance `{instance_id}`: {reason}"),
            Self::InstanceMismatch { expected, actual } => write!(
                f,
                "rebuilt provider instance id mismatch: expected `{expected}`, got `{actual}`"
            ),
            Self::DriverMismatch {
                instance_id,
                expected,
                actual,
            } => write!(
                f,
                "rebuilt provider driver mismatch for `{instance_id}`: expected `{expected:?}`, got `{actual:?}`"
            ),
        }
    }
}

impl std::error::Error for ProviderRefreshError {}

/// Validated, probed replacement instance returned by a [`ProviderInstanceRebuilder`].
#[derive(Clone)]
pub struct RebuiltProviderInstance {
    pub adapter: Arc<dyn ProviderAdapter>,
    pub display_name: String,
    pub enabled: bool,
    pub descriptor: ProviderInstanceDescriptor,
}

/// Optional server-supplied hook that rebuilds a single provider instance from saved
/// [`cgear_contracts::ServerSettings`] without `cgear-core` depending on adapter crates.
#[async_trait]
pub trait ProviderInstanceRebuilder: Send + Sync {
    /// Returns `true` when this rebuilder owns launch configuration for `instance_id`.
    fn manages_instance(&self, instance_id: &ProviderInstanceId) -> bool;

    /// Builds and probes a replacement adapter for `current` without mutating registry state.
    async fn rebuild_instance(
        &self,
        current: &RegisteredProvider,
        settings: &cgear_contracts::ServerSettings,
    ) -> std::result::Result<RebuiltProviderInstance, ProviderRefreshError>;

    /// Optionally reconciles dynamically configured provider instances from saved settings.
    async fn sync_providers(
        &self,
        _registry: &ProviderRegistry,
        _settings: &cgear_contracts::ServerSettings,
    ) -> std::result::Result<(), ProviderRefreshError> {
        Ok(())
    }

    /// Returns the current monotonic settings snapshot revision used to reject stale reconciliations.
    fn current_settings_revision(&self) -> u64 {
        0
    }

    /// Advances and returns a new settings snapshot revision (called while persisting newer settings).
    fn next_settings_revision(&self) -> u64 {
        0
    }

    /// Reconciles saved settings only if `revision` is not older than the latest applied revision.
    async fn sync_providers_at_revision(
        &self,
        registry: &ProviderRegistry,
        settings: &cgear_contracts::ServerSettings,
        _revision: u64,
    ) -> std::result::Result<bool, ProviderRefreshError> {
        self.sync_providers(registry, settings).await.map(|()| true)
    }
}

#[derive(Clone)]
struct CachedDescriptor {
    descriptor: ProviderInstanceDescriptor,
    #[allow(dead_code)]
    refreshed_at: Instant,
}

#[derive(Clone)]
struct RegistryEntry {
    provider: RegisteredProvider,
    generation: u64,
    cached_descriptor: Option<CachedDescriptor>,
}

/// Registry of active `ProviderAdapter` instances and optional runtime hooks.
#[derive(Clone, Default)]
pub struct ProviderRegistry {
    providers: Arc<RwLock<HashMap<ProviderInstanceId, RegistryEntry>>>,
    next_generation: Arc<AtomicU64>,
    refresh_locks: Arc<RwLock<HashMap<ProviderInstanceId, Arc<AsyncMutex<()>>>>>,
    instance_rebuilder: Arc<RwLock<Option<Arc<dyn ProviderInstanceRebuilder>>>>,
    mcp_factory: Arc<RwLock<Option<Arc<dyn McpSessionFactory>>>>,
    workspace_backend: Arc<RwLock<Option<Arc<dyn WorkspaceBackend>>>>,
    checkpoint_engine: Arc<RwLock<Option<Arc<dyn CheckpointEngine>>>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn next_generation(&self) -> u64 {
        self.next_generation.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn register(
        &self,
        adapter: Arc<dyn ProviderAdapter>,
        display_name: impl Into<String>,
        enabled: bool,
    ) {
        let id = adapter.instance_id().clone();
        let mut map = self.providers.write().expect("providers lock poisoned");
        map.insert(
            id,
            RegistryEntry {
                provider: RegisteredProvider {
                    adapter,
                    display_name: display_name.into(),
                    enabled,
                },
                generation: self.next_generation(),
                cached_descriptor: None,
            },
        );
    }

    /// Replaces one registered provider instance in place without affecting other instances
    /// or active sessions that already hold an `Arc<dyn ProviderAdapter>` to the previous entry.
    pub fn replace(
        &self,
        adapter: Arc<dyn ProviderAdapter>,
        display_name: impl Into<String>,
        enabled: bool,
    ) -> Option<RegisteredProvider> {
        let id = adapter.instance_id().clone();
        let mut map = self.providers.write().expect("providers lock poisoned");
        map.insert(
            id,
            RegistryEntry {
                provider: RegisteredProvider {
                    adapter,
                    display_name: display_name.into(),
                    enabled,
                },
                generation: self.next_generation(),
                cached_descriptor: None,
            },
        )
        .map(|entry| entry.provider)
    }

    pub fn get(&self, instance_id: &ProviderInstanceId) -> Option<RegisteredProvider> {
        let map = self.providers.read().expect("providers lock poisoned");
        map.get(instance_id).map(|entry| entry.provider.clone())
    }

    pub fn unregister(&self, instance_id: &ProviderInstanceId) -> bool {
        let mut map = self.providers.write().expect("providers lock poisoned");
        map.remove(instance_id).is_some()
    }

    fn weak_providers(&self) -> Weak<RwLock<HashMap<ProviderInstanceId, RegistryEntry>>> {
        Arc::downgrade(&self.providers)
    }

    fn instance_refresh_lock(&self, instance_id: &ProviderInstanceId) -> Arc<AsyncMutex<()>> {
        let mut map = self
            .refresh_locks
            .write()
            .expect("refresh_locks lock poisoned");
        map.entry(instance_id.clone())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    pub fn set_instance_rebuilder(&self, rebuilder: Arc<dyn ProviderInstanceRebuilder>) {
        let mut slot = self
            .instance_rebuilder
            .write()
            .expect("instance_rebuilder lock poisoned");
        *slot = Some(rebuilder);
    }

    pub fn instance_rebuilder(&self) -> Option<Arc<dyn ProviderInstanceRebuilder>> {
        let slot = self
            .instance_rebuilder
            .read()
            .expect("instance_rebuilder lock poisoned");
        slot.clone()
    }

    async fn probe_and_cache_if_missing(
        &self,
        instance_id: &ProviderInstanceId,
    ) -> Option<ProviderInstanceDescriptor> {
        let lock = self.instance_refresh_lock(instance_id);
        let _guard = lock.lock().await;
        for _ in 0..2 {
            let (provider, generation) = {
                let map = self.providers.read().expect("providers lock poisoned");
                let entry = map.get(instance_id)?;
                if let Some(descriptor) = cached_or_disabled_descriptor(entry) {
                    return Some(descriptor);
                }
                (entry.provider.clone(), entry.generation)
            };
            let descriptor = descriptor_for_registered(provider).await;
            let mut map = self.providers.write().expect("providers lock poisoned");
            let Some(live) = map.get_mut(instance_id) else {
                return None;
            };
            if live.generation == generation {
                live.cached_descriptor = if live.provider.enabled {
                    Some(CachedDescriptor {
                        descriptor: descriptor.clone(),
                        refreshed_at: Instant::now(),
                    })
                } else {
                    None
                };
                return Some(descriptor);
            }
            if let Some(cached) = cached_or_disabled_descriptor(live) {
                return Some(cached);
            }
        }
        None
    }

    async fn probe_missing_concurrently(
        &self,
        misses: Vec<ProviderInstanceId>,
    ) -> Vec<ProviderInstanceDescriptor> {
        let mut out = Vec::with_capacity(misses.len());
        if misses.is_empty() {
            return out;
        }
        let mut join_set = tokio::task::JoinSet::new();
        for id in misses {
            let registry = self.clone();
            join_set.spawn(async move { registry.probe_and_cache_if_missing(&id).await });
        }
        while let Some(joined) = join_set.join_next().await {
            match joined {
                Ok(Some(descriptor)) => out.push(descriptor),
                Ok(None) => {}
                Err(err) => {
                    warn!(error = %err, "provider descriptor probe task panicked");
                }
            }
        }
        out
    }

    /// Concurrently probes all enabled provider instances that do not yet have a cached
    /// descriptor and stores the results in the cache.
    pub async fn warm_descriptors(&self) {
        let misses: Vec<ProviderInstanceId> = {
            let map = self.providers.read().expect("providers lock poisoned");
            map.iter()
                .filter(|(_, entry)| entry.provider.enabled && entry.cached_descriptor.is_none())
                .map(|(id, _)| id.clone())
                .collect()
        };
        let _ = self.probe_missing_concurrently(misses).await;
    }

    /// Returns a non-blocking snapshot of registered provider descriptors.
    /// Enabled providers whose initial probe has not completed yet are reported
    /// with `ProviderStatus::Starting` and an empty model list.
    pub fn snapshot_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
        let map = self.providers.read().expect("providers lock poisoned");
        map.values()
            .map(|entry| {
                cached_or_disabled_descriptor(entry)
                    .unwrap_or_else(|| starting_descriptor(&entry.provider))
            })
            .collect()
    }

    pub async fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
        let mut out = Vec::new();
        let mut misses = Vec::new();
        {
            let map = self.providers.read().expect("providers lock poisoned");
            for (id, entry) in map.iter() {
                if let Some(descriptor) = cached_or_disabled_descriptor(entry) {
                    out.push(descriptor);
                } else {
                    misses.push(id.clone());
                }
            }
        }
        if !misses.is_empty() {
            out.extend(self.probe_missing_concurrently(misses).await);
        }
        out
    }

    /// Re-probes one registered provider's live status and model catalog, updating the cache.
    pub async fn refresh_descriptor(
        &self,
        instance_id: &ProviderInstanceId,
    ) -> Option<ProviderInstanceDescriptor> {
        let lock = self.instance_refresh_lock(instance_id);
        let _guard = lock.lock().await;
        let (provider, generation) = {
            let map = self.providers.read().expect("providers lock poisoned");
            let entry = map.get(instance_id)?;
            (entry.provider.clone(), entry.generation)
        };
        let descriptor = descriptor_for_registered(provider).await;
        let mut map = self.providers.write().expect("providers lock poisoned");
        let live = map.get_mut(instance_id)?;
        if live.generation == generation {
            live.cached_descriptor = if live.provider.enabled {
                Some(CachedDescriptor {
                    descriptor: descriptor.clone(),
                    refreshed_at: Instant::now(),
                })
            } else {
                None
            };
        }
        Some(descriptor)
    }

    /// Rebuilds and probes one provider instance from saved `ServerSettings`, committing the
    /// swap only on success. Failure leaves the existing working instance intact. Other
    /// instances and active sessions holding the previous adapter `Arc` are unaffected.
    pub async fn refresh_instance_with_settings(
        &self,
        instance_id: &ProviderInstanceId,
        settings: &cgear_contracts::ServerSettings,
    ) -> std::result::Result<ProviderInstanceDescriptor, ProviderRefreshError> {
        let lock = self.instance_refresh_lock(instance_id);
        let _guard = lock.lock().await;
        let (current, initial_generation) = {
            let map = self.providers.read().expect("providers lock poisoned");
            let entry = map
                .get(instance_id)
                .ok_or_else(|| ProviderRefreshError::NotFound(instance_id.clone()))?;
            (entry.provider.clone(), entry.generation)
        };
        let rebuilder = self.instance_rebuilder().ok_or_else(|| {
            ProviderRefreshError::ReconfigureUnavailable {
                instance_id: instance_id.clone(),
                reason: "no provider instance rebuilder is registered".to_owned(),
            }
        })?;
        let rebuilt = rebuilder.rebuild_instance(&current, settings).await?;
        let actual_id = rebuilt.adapter.instance_id().clone();
        if actual_id != *instance_id {
            return Err(ProviderRefreshError::InstanceMismatch {
                expected: instance_id.clone(),
                actual: actual_id,
            });
        }
        if rebuilt.descriptor.instance_id != *instance_id {
            return Err(ProviderRefreshError::InstanceMismatch {
                expected: instance_id.clone(),
                actual: rebuilt.descriptor.instance_id,
            });
        }
        let expected_driver = current.adapter.driver();
        let actual_driver = rebuilt.adapter.driver();
        if actual_driver != expected_driver {
            return Err(ProviderRefreshError::DriverMismatch {
                instance_id: instance_id.clone(),
                expected: expected_driver,
                actual: actual_driver,
            });
        }
        if rebuilt.descriptor.driver != expected_driver {
            return Err(ProviderRefreshError::DriverMismatch {
                instance_id: instance_id.clone(),
                expected: expected_driver,
                actual: rebuilt.descriptor.driver,
            });
        }
        {
            let mut map = self.providers.write().expect("providers lock poisoned");
            let Some(live) = map.get(instance_id) else {
                return Err(ProviderRefreshError::NotFound(instance_id.clone()));
            };
            if live.provider.adapter.driver() != expected_driver {
                return Err(ProviderRefreshError::DriverMismatch {
                    instance_id: instance_id.clone(),
                    expected: expected_driver,
                    actual: live.provider.adapter.driver(),
                });
            }
            if live.generation != initial_generation {
                return Err(ProviderRefreshError::ReconfigureUnavailable {
                    instance_id: instance_id.clone(),
                    reason: "provider configuration changed during refresh; discarding stale rebuild".to_owned(),
                });
            }
            let cached_descriptor = if rebuilt.enabled {
                Some(CachedDescriptor {
                    descriptor: rebuilt.descriptor.clone(),
                    refreshed_at: Instant::now(),
                })
            } else {
                None
            };
            map.insert(
                instance_id.clone(),
                RegistryEntry {
                    provider: RegisteredProvider {
                        adapter: rebuilt.adapter,
                        display_name: rebuilt.display_name,
                        enabled: rebuilt.enabled,
                    },
                    generation: self.next_generation(),
                    cached_descriptor,
                },
            );
        }
        Ok(rebuilt.descriptor)
    }

    pub fn set_mcp_session_factory(&self, factory: Arc<dyn McpSessionFactory>) {
        let mut slot = self.mcp_factory.write().expect("mcp_factory lock poisoned");
        *slot = Some(factory);
    }

    pub fn mcp_session_factory(&self) -> Option<Arc<dyn McpSessionFactory>> {
        let slot = self.mcp_factory.read().expect("mcp_factory lock poisoned");
        slot.clone()
    }

    pub fn set_workspace_backend(&self, backend: Arc<dyn WorkspaceBackend>) {
        let mut slot = self
            .workspace_backend
            .write()
            .expect("workspace_backend lock poisoned");
        *slot = Some(backend);
    }

    pub fn workspace_backend(&self) -> Option<Arc<dyn WorkspaceBackend>> {
        let slot = self
            .workspace_backend
            .read()
            .expect("workspace_backend lock poisoned");
        slot.clone()
    }

    pub fn set_checkpoint_engine(&self, engine: Arc<dyn CheckpointEngine>) {
        let mut slot = self
            .checkpoint_engine
            .write()
            .expect("checkpoint_engine lock poisoned");
        *slot = Some(engine);
    }

    pub fn checkpoint_engine(&self) -> Option<Arc<dyn CheckpointEngine>> {
        let slot = self
            .checkpoint_engine
            .read()
            .expect("checkpoint_engine lock poisoned");
        slot.clone()
    }
}

fn disabled_descriptor(entry: &RegisteredProvider) -> ProviderInstanceDescriptor {
    ProviderInstanceDescriptor {
        instance_id: entry.adapter.instance_id().clone(),
        driver: entry.adapter.driver(),
        display_name: entry.display_name.clone(),
        enabled: false,
        status: ProviderStatus::Unavailable {
            reason: "disabled".to_owned(),
        },
        capabilities: entry.adapter.capabilities(),
        models: Vec::new(),
    }
}

fn starting_descriptor(entry: &RegisteredProvider) -> ProviderInstanceDescriptor {
    ProviderInstanceDescriptor {
        instance_id: entry.adapter.instance_id().clone(),
        driver: entry.adapter.driver(),
        display_name: entry.display_name.clone(),
        enabled: entry.enabled,
        status: ProviderStatus::Starting,
        capabilities: entry.adapter.capabilities(),
        models: Vec::new(),
    }
}

fn cached_or_disabled_descriptor(entry: &RegistryEntry) -> Option<ProviderInstanceDescriptor> {
    if !entry.provider.enabled {
        return Some(disabled_descriptor(&entry.provider));
    }
    entry
        .cached_descriptor
        .as_ref()
        .map(|cached| cached.descriptor.clone())
}

async fn descriptor_for_registered(entry: RegisteredProvider) -> ProviderInstanceDescriptor {
    if !entry.enabled {
        return disabled_descriptor(&entry);
    }
    let (status, models) = match entry.adapter.list_models().await {
        Ok(models) => (ProviderStatus::Ready, models),
        Err(err) => (
            ProviderStatus::Error {
                message: err.to_string(),
            },
            Vec::new(),
        ),
    };
    ProviderInstanceDescriptor {
        instance_id: entry.adapter.instance_id().clone(),
        driver: entry.adapter.driver(),
        display_name: entry.display_name,
        enabled: entry.enabled,
        status,
        capabilities: entry.adapter.capabilities(),
        models,
    }
}

/// Low-frequency safety refresh interval for providers that do not emit native compaction signals.
pub const L2_REFRESH_FALLBACK_TURNS: u64 = 20;

#[allow(clippy::too_many_arguments)]
fn should_inject_topic_l2(
    emits_compaction_signal: bool,
    reused_existing: bool,
    open_disposition: Option<cgear_contracts::SessionOpenDisposition>,
    observed_compaction_generation: u64,
    last_injected_compaction_generation: u64,
    turns_since_last_l2_inject: u64,
    has_pending_compaction_note: bool,
    last_injected_topic_revision: Option<u64>,
    topic_rev: u64,
) -> bool {
    let fresh_session = !reused_existing
        && matches!(
            open_disposition,
            Some(
                cgear_contracts::SessionOpenDisposition::Created
                    | cgear_contracts::SessionOpenDisposition::Unconfirmed
            )
        );
    let compacted_since_last_inject =
        observed_compaction_generation > last_injected_compaction_generation;
    let provider_lacks_compaction_signal = !emits_compaction_signal;
    let fallback_refresh_due = provider_lacks_compaction_signal
        && turns_since_last_l2_inject >= L2_REFRESH_FALLBACK_TURNS;

    fresh_session
        || compacted_since_last_inject
        || fallback_refresh_due
        || has_pending_compaction_note
        || last_injected_topic_revision != Some(topic_rev)
}

struct ActiveSession {
    session_id: SessionId,
    session_epoch: u64,
    driver: ProviderDriverKind,
    provider_instance_id: ProviderInstanceId,
    native_thread_id: Option<String>,
    model_selection: ModelSelection,
    runtime_mode: RuntimeMode,
    lead_gating: Option<cgear_contracts::LeadGatingPolicy>,
    cwd: Option<String>,
    extra_mcp_fingerprint: String,
    last_injected_topic_revision: Option<u64>,
    compaction_generation: u64,
    last_injected_compaction_generation: u64,
    turns_since_last_l2_inject: u64,
    pending_topic_snapshot_injection: Option<(RunId, u64, u64)>,
    adapter: Arc<dyn ProviderAdapter>,
    ingestor: JoinHandle<()>,
}

/// Applies Topic L2 injection counters when a turn settles.
///
/// NOTE: We deliberately do NOT infer compaction from `TurnSettled.usage`, because
/// `Antigravity` reports turn-cumulative billing usage on `session/prompt` (so a
/// multi-tool turn followed by a single-call turn looks like a >50% drop without
/// any compaction). Providers without a native `ContextCompacted` event rely on
/// `L2_REFRESH_FALLBACK_TURNS`, `topic_rev` changes, and fresh/unconfirmed sessions.
fn apply_settled_turn_l2_state(
    pending_topic_snapshot_injection: &mut Option<(RunId, u64, u64)>,
    last_injected_topic_revision: &mut Option<u64>,
    last_injected_compaction_generation: &mut u64,
    turns_since_last_l2_inject: &mut u64,
    settled_run_id: &RunId,
    was_interrupted: bool,
) {
    let mut injected_this_turn = false;
    if let Some((pending_rid, topic_rev, observed_gen)) = pending_topic_snapshot_injection.take() {
        if &pending_rid == settled_run_id && !was_interrupted {
            *last_injected_topic_revision = Some(topic_rev);
            *last_injected_compaction_generation =
                (*last_injected_compaction_generation).max(observed_gen);
            *turns_since_last_l2_inject = 0;
            injected_this_turn = true;
        } else if &pending_rid != settled_run_id {
            *pending_topic_snapshot_injection = Some((pending_rid, topic_rev, observed_gen));
        }
    }
    if !injected_this_turn && !was_interrupted {
        *turns_since_last_l2_inject = turns_since_last_l2_inject.saturating_add(1);
    }
}

/// Outcome of resolving and ensuring a provider session via a single transition decision.
#[derive(Clone)]
pub struct SessionAcquisition {
    pub session_id: SessionId,
    pub adapter: Arc<dyn ProviderAdapter>,
    pub transition: ProviderSessionTransition,
    pub is_provider_switch: bool,
    pub previous_provider_instance_id: Option<ProviderInstanceId>,
    pub resume_native_thread_id: Option<String>,
    pub pending_compaction_note: Option<String>,
    pub reused_existing: bool,
    pub open_disposition: Option<cgear_contracts::SessionOpenDisposition>,
    pub last_injected_topic_revision: Option<u64>,
    pub observed_compaction_generation: u64,
    pub last_injected_compaction_generation: u64,
    pub turns_since_last_l2_inject: u64,
}

struct TurnTransitionContext<'a> {
    run_id: &'a RunId,
    fallback_model_selection: &'a ModelSelection,
    fresh_context: bool,
}

enum PersistSessionOutcome {
    Persisted,
    RunNoLongerActive,
}

/// Weakly-held handle allowing `Orchestrator` to interrupt and close live provider
/// sessions during `ThreadDelete` / `ThreadArchive` without creating an `Arc` cycle
/// or enqueuing FK-invalid `effect_outbox` rows for deleted threads.
#[derive(Clone)]
pub(crate) struct ThreadSessionCloser {
    sessions: Weak<AsyncMutex<HashMap<ThreadId, ActiveSession>>>,
    providers: Weak<RwLock<HashMap<ProviderInstanceId, RegistryEntry>>>,
}

impl ThreadSessionCloser {
    pub(crate) fn supports_checkpoint_rewind(&self, instance_id: &ProviderInstanceId) -> bool {
        let Some(providers) = self.providers.upgrade() else {
            return false;
        };
        let map = providers.read().expect("providers lock poisoned");
        map.get(instance_id).is_some_and(|entry| {
            entry.provider.adapter.capabilities().supports_checkpoint_rewind
                && entry.provider.adapter.supports_checkpoint_rewind()
        })
    }

    pub(crate) async fn rewind_adapter(
        &self,
        input: &cgear_contracts::ProviderCheckpointRewind,
    ) -> Result<Arc<dyn ProviderAdapter>> {
        let sessions = self.sessions.upgrade().context("checkpoint rollback refused: worker stopped")?;
        let map = sessions.lock().await;
        let live = map.get(&input.thread_id)
            .filter(|s| s.session_id == input.session_id
                && s.native_thread_id.as_deref() == Some(input.native_thread_id.as_str()))
            .context("checkpoint rollback refused: missing or changed live provider session")?;
        anyhow::ensure!(
            live.adapter.capabilities().supports_checkpoint_rewind
                && live.adapter.supports_checkpoint_rewind(),
            "checkpoint rollback refused: provider does not support native rewind"
        );
        Ok(Arc::clone(&live.adapter))
    }

    pub(crate) async fn interrupt_and_close_thread(
        &self,
        thread_id: &ThreadId,
        interrupt_run_id: Option<&RunId>,
        session_ids: &[SessionId],
        force_close_any: bool,
    ) {
        if !force_close_any && session_ids.is_empty() {
            return;
        }
        let Some(sessions) = self.sessions.upgrade() else {
            return;
        };
        let removed = {
            let mut map = sessions.lock().await;
            let matches = map.get(thread_id).is_some_and(|active| {
                force_close_any || session_ids.iter().any(|id| id == &active.session_id)
            });
            if matches { map.remove(thread_id) } else { None }
        };
        let Some(active) = removed else {
            return;
        };
        if let Some(run_id) = interrupt_run_id {
            match tokio::time::timeout(
                INTERRUPT_TIMEOUT,
                active.adapter.interrupt_turn(ProviderInterruptTurnInput {
                    session_id: active.session_id.clone(),
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                }),
            )
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    warn!(
                        thread_id = %thread_id,
                        run_id = %run_id,
                        session_id = %active.session_id,
                        error = %err,
                        "interrupt_turn failed during thread lifecycle cleanup"
                    );
                }
                Err(_elapsed) => {
                    warn!(
                        thread_id = %thread_id,
                        run_id = %run_id,
                        session_id = %active.session_id,
                        timeout_secs = INTERRUPT_TIMEOUT.as_secs(),
                        "interrupt_turn timed out during thread lifecycle cleanup"
                    );
                }
            }
        }
        match tokio::time::timeout(
            INTERRUPT_TIMEOUT,
            active.adapter.close_session(&active.session_id),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                warn!(
                    thread_id = %thread_id,
                    session_id = %active.session_id,
                    error = %err,
                    "close_session failed during thread lifecycle cleanup"
                );
            }
            Err(_elapsed) => {
                warn!(
                    thread_id = %thread_id,
                    session_id = %active.session_id,
                    timeout_secs = INTERRUPT_TIMEOUT.as_secs(),
                    "close_session timed out during thread lifecycle cleanup"
                );
            }
        }
        active.ingestor.abort();
    }
}

/// Manages active provider sessions per thread and spawns `ProviderEventIngestor`
/// tasks that stream normalized `ProviderEvent`s back into `Orchestrator`.
#[derive(Clone)]
pub struct ProviderSessionManager {
    registry: ProviderRegistry,
    orchestrator: Orchestrator,
    sessions: Arc<AsyncMutex<HashMap<ThreadId, ActiveSession>>>,
}

impl ProviderSessionManager {
    pub fn new(registry: ProviderRegistry, orchestrator: Orchestrator) -> Self {
        Self {
            registry,
            orchestrator,
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
        }
    }

    pub(crate) fn thread_closer(&self) -> ThreadSessionCloser {
        ThreadSessionCloser {
            sessions: Arc::downgrade(&self.sessions),
            providers: self.registry.weak_providers(),
        }
    }

    pub async fn get_active(
        &self,
        thread_id: &ThreadId,
    ) -> Option<(SessionId, Arc<dyn ProviderAdapter>)> {
        let map = self.sessions.lock().await;
        map.get(thread_id)
            .map(|s| (s.session_id.clone(), Arc::clone(&s.adapter)))
    }

    pub async fn record_pending_topic_snapshot_injection(
        &self,
        thread_id: &ThreadId,
        session_id: &SessionId,
        run_id: &RunId,
        topic_revision: u64,
        observed_compaction_generation: u64,
    ) {
        let mut map = self.sessions.lock().await;
        if let Some(active) = map.get_mut(thread_id)
            && &active.session_id == session_id
        {
            active.pending_topic_snapshot_injection =
                Some((run_id.clone(), topic_revision, observed_compaction_generation));
        }
    }

    pub async fn clear_pending_topic_snapshot_injection(
        &self,
        thread_id: &ThreadId,
        session_id: &SessionId,
        run_id: &RunId,
    ) {
        let mut map = self.sessions.lock().await;
        if let Some(active) = map.get_mut(thread_id)
            && &active.session_id == session_id
            && active
                .pending_topic_snapshot_injection
                .as_ref()
                .is_some_and(|(rid, _, _)| rid == run_id)
        {
            active.pending_topic_snapshot_injection = None;
        }
    }

    pub async fn ensure_session(
        &self,
        thread_id: &ThreadId,
        provider_instance_id: &ProviderInstanceId,
        input: ProviderOpenSessionInput,
    ) -> Result<(SessionId, Arc<dyn ProviderAdapter>)> {
        let target_registered = self.registry.get(provider_instance_id);
        let acq = self
            .ensure_session_internal(
                thread_id,
                provider_instance_id,
                target_registered,
                input,
                None,
            )
            .await?
            .ok_or_else(|| anyhow::anyhow!("session setup skipped for thread {thread_id}"))?;
        Ok((acq.session_id, acq.adapter))
    }

    /// Resolves the session transition once against the actual live session (falling back
    /// to the latest persisted session when no live session exists) and the caller's single
    /// registered target snapshot, then reuses, switches in place, or opens a session.
    ///
    /// Returns `Ok(None)` when the run became missing/terminal before session activation.
    pub async fn ensure_session_for_turn(
        &self,
        thread_id: &ThreadId,
        provider_instance_id: &ProviderInstanceId,
        run_id: &RunId,
        fallback_model_selection: &ModelSelection,
        fresh_context: bool,
        target_registered: Option<RegisteredProvider>,
        input: ProviderOpenSessionInput,
    ) -> Result<Option<SessionAcquisition>> {
        self.ensure_session_internal(
            thread_id,
            provider_instance_id,
            target_registered,
            input,
            Some(TurnTransitionContext {
                run_id,
                fallback_model_selection,
                fresh_context,
            }),
        )
        .await
    }

    async fn ensure_session_internal(
        &self,
        thread_id: &ThreadId,
        provider_instance_id: &ProviderInstanceId,
        target_registered: Option<RegisteredProvider>,
        mut input: ProviderOpenSessionInput,
        turn_context: Option<TurnTransitionContext<'_>>,
    ) -> Result<Option<SessionAcquisition>> {
        anyhow::ensure!(
            &input.thread_id == thread_id
                && &input.model_selection.instance_id == provider_instance_id
                && target_registered.as_ref().is_none_or(|reg| reg.adapter.instance_id() == provider_instance_id),
            "session request does not match thread or registered provider"
        );
        let requested_runtime_mode = input.runtime_policy.runtime_mode;
        let requested_lead_gating = input.runtime_policy.lead_gating;
        let requested_cwd = input.runtime_policy.cwd.clone();
        let requested_model_selection = input.model_selection.clone();
        let requested_mcp_fingerprint = extra_mcp_fingerprint(&input.extra_mcp_servers);
        let target_available = target_registered.as_ref().is_some_and(|r| r.enabled);
        let target_driver_hint = target_registered.as_ref().map(|r| r.adapter.driver());

        let (stale, stale_session_id, transition, is_provider_switch, previous_provider_instance_id, resume_native_thread_id, pending_compaction_note, force_fresh, target_driver, current_session_epoch) = {
            let mut map = self.sessions.lock().await;
            let live_exists = map.contains_key(thread_id);
            let (thread_check, current_session_epoch, run_active, latest_db_session, pending_compaction_note) = self.orchestrator.with_read_transaction(|conn| {
                let thread_check = check_thread_accepts_session(conn, thread_id);
                let current_session_epoch = ProjectionStore::get_thread_shell(conn, thread_id)?
                    .map(|t| t.session_epoch)
                    .unwrap_or(1);
                let run_active = match (&thread_check, turn_context.as_ref()) {
                    (Ok(active), Some(ctx)) => active.as_ref() == Some(ctx.run_id)
                        && ProjectionStore::get_run(conn, ctx.run_id)?
                            .is_some_and(|r| &r.thread_id == thread_id && r.status.is_active()),
                    _ => true,
                };
                let latest_db_session = if thread_check.is_ok() && run_active && !live_exists {
                    ProjectionStore::get_latest_provider_session(conn, thread_id)?
                } else {
                    None
                };
                let pending_compaction_note = match (&thread_check, turn_context.as_ref()) {
                    (Ok(_), Some(ctx)) if run_active => {
                        if ProjectionStore::has_unconsumed_system_note_with_prefix(
                            conn,
                            thread_id,
                            crate::orchestrator::COMPACTION_NOTE_PREFIX,
                            ctx.run_id,
                        )? {
                            let items = ProjectionStore::list_context_items(conn, thread_id)?;
                            let runs = ProjectionStore::list_runs(conn, thread_id)?;
                            let completed_starts =
                                crate::orchestrator::list_succeeded_start_turn_run_ids(
                                    conn, thread_id,
                                )?;
                            find_pending_compaction_note(&items, &runs, &completed_starts, ctx.run_id)
                        } else {
                            None
                        }
                    }
                    _ => None,
                };
                Ok((thread_check, current_session_epoch, run_active, latest_db_session, pending_compaction_note))
            })?;
            if let Err(err) = thread_check {
                let stale = map.remove(thread_id);
                drop(map);
                if let Some(stale) = stale {
                    close_and_stop_active_session(&self.orchestrator, stale).await;
                }
                return Err(err);
            }
            if !run_active {
                return Ok(None);
            }

            let has_pending_compaction = pending_compaction_note.is_some();
            let live_epoch_or_gating_changed = map.get(thread_id).is_some_and(|existing| {
                existing.session_epoch != current_session_epoch
                    || existing.lead_gating != requested_lead_gating
            });
            let db_gating_changed = !live_exists
                && latest_db_session
                    .as_ref()
                    .is_some_and(|session| session.lead_gating != requested_lead_gating);
            let force_fresh = has_pending_compaction
                || live_epoch_or_gating_changed
                || db_gating_changed
                || turn_context.as_ref().is_some_and(|ctx| ctx.fresh_context);
            let (transition, is_provider_switch, previous_provider_instance_id, resume_native_thread_id, target_driver) =
                if let Some(existing) = map.get(thread_id) {
                    let driver_for_target = target_driver_hint.unwrap_or(existing.driver);
                    let transition = decide_session_transition(&ProviderSessionTransitionInput {
                        current: Some(ProviderSessionTransitionState {
                            driver: existing.driver,
                            continuation_identity: ProviderContinuationIdentity::new(
                                existing.driver,
                                existing.provider_instance_id.as_str(),
                            ),
                            model_selection: &existing.model_selection,
                            runtime_mode: existing.runtime_mode,
                            cwd: existing.cwd.as_deref(),
                        }),
                        target: ProviderSessionTransitionState {
                            driver: driver_for_target,
                            continuation_identity: ProviderContinuationIdentity::new(
                                driver_for_target,
                                provider_instance_id.as_str(),
                            ),
                            model_selection: &requested_model_selection,
                            runtime_mode: requested_runtime_mode,
                            cwd: requested_cwd.as_deref(),
                        },
                        target_available,
                        supports_model_switch_in_session: existing
                            .adapter
                            .capabilities()
                            .sessions
                            .supports_model_switch_in_session,
                    });
                    let is_provider_switch = transition == ProviderSessionTransition::CreateWithHandoff;
                    let prev_instance = Some(existing.provider_instance_id.clone());
                    let resume_native_thread_id = resolve_resume_native_thread_id_from_parts(
                        existing.driver,
                        &existing.provider_instance_id,
                        existing.native_thread_id.as_deref(),
                        driver_for_target,
                        provider_instance_id,
                        &transition,
                        force_fresh,
                    );
                    (
                        transition,
                        is_provider_switch,
                        prev_instance,
                        resume_native_thread_id,
                        driver_for_target,
                    )
                } else {
                    let driver_for_target = target_driver_hint
                        .or_else(|| latest_db_session.as_ref().map(|s| s.driver))
                        // driver-branch-ok: legacy fallback when neither registry nor session history exists
                        .unwrap_or(ProviderDriverKind::Pi);
                    let supports_model_switch = target_registered.as_ref().is_some_and(|reg| {
                        reg.adapter
                            .capabilities()
                            .sessions
                            .supports_model_switch_in_session
                    });
                    let current_state = match (turn_context.as_ref(), latest_db_session.as_ref()) {
                        (Some(ctx), Some(session)) => Some(ProviderSessionTransitionState {
                            driver: session.driver,
                            continuation_identity: ProviderContinuationIdentity::new(
                                session.driver,
                                session.provider_instance_id.as_str(),
                            ),
                            model_selection: session
                                .model_selection
                                .as_ref()
                                .unwrap_or(ctx.fallback_model_selection),
                            runtime_mode: session.runtime_mode,
                            cwd: session.cwd.as_deref(),
                        }),
                        _ => None,
                    };
                    let transition = decide_session_transition(&ProviderSessionTransitionInput {
                        current: current_state,
                        target: ProviderSessionTransitionState {
                            driver: driver_for_target,
                            continuation_identity: ProviderContinuationIdentity::new(
                                driver_for_target,
                                provider_instance_id.as_str(),
                            ),
                            model_selection: &requested_model_selection,
                            runtime_mode: requested_runtime_mode,
                            cwd: requested_cwd.as_deref(),
                        },
                        target_available,
                        supports_model_switch_in_session: supports_model_switch,
                    });
                    let is_provider_switch = latest_db_session.is_some()
                        && transition == ProviderSessionTransition::CreateWithHandoff;
                    let prev_instance = latest_db_session
                        .as_ref()
                        .map(|s| s.provider_instance_id.clone());
                    let resume_native_thread_id = resolve_resume_native_thread_id(
                        latest_db_session.as_ref(),
                        driver_for_target,
                        provider_instance_id,
                        &transition,
                        force_fresh,
                    );
                    (
                        transition,
                        is_provider_switch,
                        prev_instance,
                        resume_native_thread_id,
                        driver_for_target,
                    )
                };

            let mcp_changed = map
                .get(thread_id)
                .is_some_and(|existing| existing.extra_mcp_fingerprint != requested_mcp_fingerprint);

            match &transition {
                ProviderSessionTransition::Reject { reason } => {
                    anyhow::bail!("{reason}");
                }
                ProviderSessionTransition::Reuse if live_exists && !force_fresh && !mcp_changed => {
                    let existing = map.get(thread_id).expect("live session checked above");
                    return Ok(Some(SessionAcquisition {
                        session_id: existing.session_id.clone(),
                        adapter: Arc::clone(&existing.adapter),
                        transition,
                        is_provider_switch: false,
                        previous_provider_instance_id: None,
                        resume_native_thread_id,
                        pending_compaction_note: None,
                        reused_existing: true,
                        open_disposition: None,
                        last_injected_topic_revision: existing.last_injected_topic_revision,
                        observed_compaction_generation: existing.compaction_generation,
                        last_injected_compaction_generation: existing
                            .last_injected_compaction_generation,
                        turns_since_last_l2_inject: existing.turns_since_last_l2_inject,
                    }));
                }
                ProviderSessionTransition::SwitchModelInSession
                    if live_exists && !force_fresh && !mcp_changed =>
                {
                    let (
                        session_id,
                        adapter,
                        last_injected_topic_revision,
                        observed_compaction_generation,
                        last_injected_compaction_generation,
                        turns_since_last_l2_inject,
                    ) = {
                        let existing = map.get(thread_id).expect("live session checked above");
                        (
                            existing.session_id.clone(),
                            Arc::clone(&existing.adapter),
                            existing.last_injected_topic_revision,
                            existing.compaction_generation,
                            existing.last_injected_compaction_generation,
                            existing.turns_since_last_l2_inject,
                        )
                    };
                    {
                        let mut db = self
                            .orchestrator
                            .db()
                            .lock()
                            .expect("database mutex poisoned");
                        db.transaction(|tx| -> Result<()> {
                            ProjectionStore::update_provider_session_model(
                                tx,
                                &session_id,
                                &requested_model_selection,
                            )
                        })?;
                    }
                    if let Some(existing_mut) = map.get_mut(thread_id) {
                        existing_mut.model_selection = requested_model_selection.clone();
                    }
                    return Ok(Some(SessionAcquisition {
                        session_id,
                        adapter,
                        transition,
                        is_provider_switch: false,
                        previous_provider_instance_id: None,
                        resume_native_thread_id,
                        pending_compaction_note: None,
                        reused_existing: true,
                        open_disposition: None,
                        last_injected_topic_revision,
                        observed_compaction_generation,
                        last_injected_compaction_generation,
                        turns_since_last_l2_inject,
                    }));
                }
                ProviderSessionTransition::Reuse
                | ProviderSessionTransition::SwitchModelInSession
                | ProviderSessionTransition::RestartAndResume
                | ProviderSessionTransition::CreateWithHandoff => {}
            }

            let stale = map.remove(thread_id);
            let stale_session_id = stale.as_ref().map(|s| s.session_id.clone());
            (
                stale,
                stale_session_id,
                transition,
                is_provider_switch,
                previous_provider_instance_id,
                resume_native_thread_id,
                pending_compaction_note,
                force_fresh,
                target_driver,
                current_session_epoch,
            )
        };

        // Close stale session and open the new session without holding self.sessions so
        // concurrent ThreadDelete/ThreadArchive and other threads never block on slow CLIs.
        if let Some(stale) = stale {
            close_and_stop_active_session(&self.orchestrator, stale).await;
        }

        let registered = target_registered
            .ok_or_else(|| anyhow::anyhow!("provider instance {provider_instance_id} not registered"))?;
        if !registered.enabled {
            anyhow::bail!("provider instance {provider_instance_id} is disabled");
        }

        // A persisted handle is meaningful only to an adapter that can resume it.
        // Negotiate workspace-scoped capabilities before deciding whether to discard it
        // (zero-cost default for adapters that do not override `negotiate_capabilities`).
        let mut adapter_caps = registered.adapter.capabilities();
        if resume_native_thread_id.is_some() {
            let probe_cwd = input
                .runtime_policy
                .cwd
                .as_deref()
                .map(std::path::Path::new)
                .unwrap_or_else(|| std::path::Path::new("."));
            adapter_caps = registered
                .adapter
                .negotiate_capabilities(probe_cwd)
                .await?;
        }
        let needs_handoff = resume_native_thread_id.is_some()
            && !adapter_caps.sessions.can_resume_after_restart;
        let is_provider_switch = is_provider_switch || needs_handoff;
        let resume_native_thread_id = if needs_handoff { None } else { resume_native_thread_id };
        let force_fresh_session = force_fresh
            || is_provider_switch
            || matches!(transition, ProviderSessionTransition::CreateWithHandoff);
        if force_fresh_session {
            input.native_thread_id = None;
        } else if turn_context.is_some() {
            input.native_thread_id = resume_native_thread_id.clone();
        }

        let adapter = registered.adapter;
        let session_id = input.session_id.clone();
        let runtime_mode = input.runtime_policy.runtime_mode;
        let interaction_mode = input.runtime_policy.interaction_mode;

        let (tx, rx) = mpsc::unbounded_channel();
        let open_output = adapter.open_session(input, tx).await?;
        let open_disposition = open_output.disposition;
        let native_thread_id = normalize_native_thread_id(Some(open_output.native_thread_id.as_str()));

        let mut map = self.sessions.lock().await;
        if let Some(existing) = map.get(thread_id) {
            let can_adopt = !force_fresh
                && stale_session_id.as_ref() != Some(&existing.session_id)
                && active_session_matches_request(
                    existing,
                    target_driver,
                    provider_instance_id,
                    &requested_model_selection,
                    runtime_mode,
                    requested_lead_gating,
                    current_session_epoch,
                    requested_cwd.as_deref(),
                    &requested_mcp_fingerprint,
                );
            if can_adopt {
                let adopted = SessionAcquisition {
                    session_id: existing.session_id.clone(),
                    adapter: Arc::clone(&existing.adapter),
                    transition,
                    is_provider_switch: false,
                    previous_provider_instance_id: None,
                    resume_native_thread_id: existing.native_thread_id.clone(),
                    pending_compaction_note: None,
                    reused_existing: true,
                    open_disposition: None,
                    last_injected_topic_revision: existing.last_injected_topic_revision,
                    observed_compaction_generation: existing.compaction_generation,
                    last_injected_compaction_generation: existing
                        .last_injected_compaction_generation,
                    turns_since_last_l2_inject: existing.turns_since_last_l2_inject,
                };
                drop(map);
                let _ = tokio::time::timeout(
                    INTERRUPT_TIMEOUT,
                    adapter.close_session(&session_id),
                )
                .await;
                return Ok(Some(adopted));
            }
            drop(map);
            let _ = tokio::time::timeout(
                INTERRUPT_TIMEOUT,
                adapter.close_session(&session_id),
            )
            .await;
            anyhow::bail!(
                "concurrent session transition replaced session for thread {thread_id}"
            );
        }

        let now = IsoDateTime::now();
        let run_id_for_check = turn_context.as_ref().map(|ctx| ctx.run_id);
        let persist_res = {
            let mut db = self
                .orchestrator
                .db()
                .lock()
                .expect("database mutex poisoned");
            db.transaction(|tx| -> Result<PersistSessionOutcome> {
                let Some(thread) = ProjectionStore::get_thread_shell(tx, thread_id)? else {
                    anyhow::bail!("thread {thread_id} was deleted while opening session");
                };
                if thread.archived_at.is_some() {
                    anyhow::bail!("thread {thread_id} was archived while opening session");
                }
                if let Some(run_id) = run_id_for_check {
                    let run_active = thread.active_run_id.as_ref() == Some(run_id)
                        && ProjectionStore::get_run(tx, run_id)?
                            .is_some_and(|r| &r.thread_id == thread_id && r.status.is_active());
                    if !run_active {
                        return Ok(PersistSessionOutcome::RunNoLongerActive);
                    }
                }
                ProjectionStore::upsert_provider_session(
                    tx,
                    &ProviderSessionRecord {
                        session_id: session_id.clone(),
                        thread_id: thread_id.clone(),
                        session_epoch: thread.session_epoch,
                        provider_instance_id: provider_instance_id.clone(),
                        driver: adapter.driver(),
                        native_thread_id: native_thread_id.clone(),
                        status: "ready".to_owned(),
                        runtime_mode,
                        interaction_mode,
                        model_selection: Some(requested_model_selection.clone()),
                        cwd: requested_cwd.clone(),
                        lead_gating: requested_lead_gating,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                        closed_at: None,
                    },
                )?;
                Ok(PersistSessionOutcome::Persisted)
            })
        };
        match persist_res {
            Ok(PersistSessionOutcome::Persisted) => {}
            Ok(PersistSessionOutcome::RunNoLongerActive) => {
                drop(map);
                let _ = tokio::time::timeout(
                    INTERRUPT_TIMEOUT,
                    adapter.close_session(&session_id),
                )
                .await;
                return Ok(None);
            }
            Err(err) => {
                drop(map);
                let _ = tokio::time::timeout(
                    INTERRUPT_TIMEOUT,
                    adapter.close_session(&session_id),
                )
                .await;
                return Err(err);
            }
        }

        let ingestor = ProviderEventIngestor::spawn(
            self.orchestrator.clone(),
            self.registry.clone(),
            Arc::clone(&self.sessions),
            thread_id.clone(),
            session_id.clone(),
            rx,
        );

        map.insert(
            thread_id.clone(),
            ActiveSession {
                session_id: session_id.clone(),
                session_epoch: current_session_epoch,
                driver: adapter.driver(),
                provider_instance_id: provider_instance_id.clone(),
                native_thread_id,
                model_selection: requested_model_selection,
                runtime_mode,
                lead_gating: requested_lead_gating,
                cwd: requested_cwd,
                extra_mcp_fingerprint: requested_mcp_fingerprint,
                last_injected_topic_revision: None,
                compaction_generation: 0,
                last_injected_compaction_generation: 0,
                turns_since_last_l2_inject: 0,
                pending_topic_snapshot_injection: None,
                adapter: Arc::clone(&adapter),
                ingestor,
            },
        );

        Ok(Some(SessionAcquisition {
            session_id,
            adapter,
            transition,
            is_provider_switch,
            previous_provider_instance_id,
            resume_native_thread_id,
            pending_compaction_note,
            reused_existing: false,
            open_disposition: Some(open_disposition),
            last_injected_topic_revision: None,
            observed_compaction_generation: 0,
            last_injected_compaction_generation: 0,
            turns_since_last_l2_inject: 0,
        }))
    }

    pub async fn close_session(&self, thread_id: &ThreadId, session_id: &SessionId) -> Result<()> {
        let removed = {
            let mut map = self.sessions.lock().await;
            match map.get(thread_id) {
                Some(s) if &s.session_id == session_id => map.remove(thread_id),
                _ => None,
            }
        };
        if let Some(active) = removed {
            let _ = active.adapter.close_session(&active.session_id).await;
            active.ingestor.abort();
        }
        mark_session_stopped(&self.orchestrator, session_id);
        Ok(())
    }

    pub async fn force_stop_session(
        &self,
        thread_id: &ThreadId,
        session_id: &SessionId,
    ) -> Result<()> {
        let removed = {
            let mut map = self.sessions.lock().await;
            match map.get(thread_id) {
                Some(s) if &s.session_id == session_id => map.remove(thread_id),
                _ => None,
            }
        };
        if let Some(active) = removed {
            // Abort the event ingestor immediately so stale provider frames cannot race in.
            active.ingestor.abort();
            // Hard-close with a short bound instead of waiting for a soft interrupt grace window.
            let _ = tokio::time::timeout(
                Duration::from_millis(250),
                active.adapter.close_session(&active.session_id),
            )
            .await;
        }
        mark_session_stopped(&self.orchestrator, session_id);
        Ok(())
    }

    pub async fn abort_ingestors(&self) {
        let map = self.sessions.lock().await;
        for active in map.values() {
            active.ingestor.abort();
        }
    }

    pub async fn shutdown_all(&self) {
        let entries: Vec<ActiveSession> = {
            let mut map = self.sessions.lock().await;
            map.drain().map(|(_, v)| v).collect()
        };
        for active in entries {
            active.ingestor.abort();
            let _ = active.adapter.close_session(&active.session_id).await;
            mark_session_stopped(&self.orchestrator, &active.session_id);
        }
    }
}

/// Returns the delegation context to inject for `run` and whether the run is the task's own.
/// A delegated Topic run rebuilds and stores its task's context first; a locked-constraint
/// overflow fails the run. Other runs in a Worker thread get the thread's latest context.
fn refresh_delegation_context(
    orchestrator: &Orchestrator,
    thread_id: &ThreadId,
    run: &cgear_contracts::RunRecord,
) -> Result<Option<(cgear_contracts::DelegationContextRecord, bool)>> {
    let Some(task_id) = run.delegated_task_id.as_ref() else {
        return orchestrator.with_read_connection(|conn| {
            Ok(ProjectionStore::list_delegation_contexts_for_child(conn, thread_id, 1)?
                .pop()
                .map(|context| (context, false)))
        });
    };
    let mut overflow = None;
    let mut assembled = None;
    orchestrator.event_sink().write_internal_with(|tx| {
        let Some(task) = ProjectionStore::get_delegated_task(tx, task_id)? else {
            return Ok(InternalWrite::default());
        };
        let Some(child) = ProjectionStore::get_thread_shell(tx, &task.child_thread_id)? else {
            return Ok(InternalWrite::default());
        };
        let Some(child_project_id) = child.project_id.as_ref() else {
            return Ok(InternalWrite::default());
        };
        let stored = ProjectionStore::get_delegation_context(tx, task_id)?;
        let target = crate::delegation_context::ContextTarget {
            task_id,
            parent_thread_id: &task.parent_thread_id,
            parent_run_id: &task.parent_run_id,
            child_thread_id: &child.id,
            project_id: child_project_id,
            context_policy: child.context_policy,
            run_id: Some(&run.id),
        };
        match crate::delegation_context::assemble(tx, &target, stored.as_ref(), &IsoDateTime::now())?
        {
            None => Ok(InternalWrite::default()),
            Some(crate::delegation_context::Assembly::Overflow(message)) => {
                overflow = Some(message);
                Ok(InternalWrite::default())
            }
            Some(crate::delegation_context::Assembly::Ready(context)) => {
                let changed = stored.as_ref() != Some(&context);
                assembled = Some(context.clone());
                if !changed {
                    return Ok(InternalWrite::default());
                }
                Ok(InternalWrite {
                    events: vec![PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: child.id.to_string(),
                        event: OrchestrationEvent::DelegationContextUpdated { context },
                    }],
                    ..Default::default()
                })
            }
        }
    })?;
    if let Some(message) = overflow {
        anyhow::bail!("{message}");
    }
    Ok(assembled.map(|context| (context, true)))
}

async fn close_and_stop_active_session(orchestrator: &Orchestrator, active: ActiveSession) {
    let _ = tokio::time::timeout(
        INTERRUPT_TIMEOUT,
        active.adapter.close_session(&active.session_id),
    )
    .await;
    active.ingestor.abort();
    mark_session_stopped(orchestrator, &active.session_id);
}

fn check_thread_accepts_session(conn: &rusqlite::Connection, thread_id: &ThreadId) -> Result<Option<RunId>> {
    let Some(thread) = ProjectionStore::get_thread_shell(conn, thread_id)? else {
        anyhow::bail!("thread {thread_id} not found");
    };
    if thread.archived_at.is_some() {
        anyhow::bail!("thread {thread_id} is archived");
    }
    Ok(thread.active_run_id)
}

fn mark_session_stopped(orchestrator: &Orchestrator, session_id: &SessionId) {
    let now = IsoDateTime::now();
    let mut db = orchestrator.db().lock().expect("database mutex poisoned");
    let _ = db.connection_mut().execute(
        "UPDATE provider_sessions SET status = 'stopped', closed_at = ?1, updated_at = ?1 WHERE session_id = ?2",
        params![now.as_str(), session_id.as_str()],
    );
}

/// Background task forwarding normalized `ProviderEvent`s from one provider session
/// into `Orchestrator`.
pub struct ProviderEventIngestor;

impl ProviderEventIngestor {
    fn spawn(
        orchestrator: Orchestrator,
        registry: ProviderRegistry,
        sessions: Arc<AsyncMutex<HashMap<ThreadId, ActiveSession>>>,
        thread_id: ThreadId,
        session_id: SessionId,
        mut rx: mpsc::UnboundedReceiver<ProviderEvent>,
    ) -> JoinHandle<()> {
        tokio::spawn(async move {
            while let Some(event) = rx.recv().await {
                if orchestrator.is_shutting_down() {
                    break;
                }
                let run_to_revoke = match &event {
                    ProviderEvent::TurnSettled { run_id, .. }
                    | ProviderEvent::TurnFailed { run_id, .. } => Some(run_id.clone()),
                    _ => None,
                };
                let failed_retry_candidate = match &event {
                    ProviderEvent::TurnFailed {
                        thread_id,
                        run_id,
                        message,
                        code,
                        ..
                    } => Some((
                        thread_id.clone(),
                        run_id.clone(),
                        message.clone(),
                        code.clone(),
                    )),
                    _ => None,
                };
                let settled_run_info = match &event {
                    ProviderEvent::TurnSettled {
                        run_id, summary, ..
                    } => Some((run_id.clone(), summary.as_deref() == Some("Interrupted"))),
                    _ => None,
                };
                let is_closed = matches!(&event, ProviderEvent::SessionClosed { .. });
                let is_compacted = matches!(&event, ProviderEvent::ContextCompacted { .. });

                if let Err(err) = orchestrator.ingest_provider_event(event).await {
                    error!(
                        thread_id = %thread_id,
                        session_id = %session_id,
                        error = %err,
                        "failed to ingest provider event"
                    );
                }

                if orchestrator.is_shutting_down() {
                    break;
                }

                if is_compacted {
                    let mut map = sessions.lock().await;
                    if let Some(active) = map.get_mut(&thread_id)
                        && active.session_id == session_id
                    {
                        active.compaction_generation =
                            active.compaction_generation.saturating_add(1);
                    }
                }

                if let Some((settled_run_id, was_interrupted)) = settled_run_info {
                    let mut map = sessions.lock().await;
                    if let Some(active) = map.get_mut(&thread_id)
                        && active.session_id == session_id
                    {
                        apply_settled_turn_l2_state(
                            &mut active.pending_topic_snapshot_injection,
                            &mut active.last_injected_topic_revision,
                            &mut active.last_injected_compaction_generation,
                            &mut active.turns_since_last_l2_inject,
                            &settled_run_id,
                            was_interrupted,
                        );
                    }
                }

                if let Some((_, ref failed_rid, _, _)) = failed_retry_candidate {
                    let mut map = sessions.lock().await;
                    if let Some(active) = map.get_mut(&thread_id)
                        && active.session_id == session_id
                    {
                        if active
                            .pending_topic_snapshot_injection
                            .as_ref()
                            .is_some_and(|(rid, _, _)| rid == failed_rid)
                        {
                            active.pending_topic_snapshot_injection = None;
                        }
                        // A failed turn (e.g., Claude async CLI/MCP init failure) may never
                        // have delivered the L2 snapshot; force re-injection on the next turn.
                        active.last_injected_topic_revision = None;
                    }
                }

                if let Some((failed_thread_id, failed_run_id, message, code)) =
                    failed_retry_candidate
                {
                    let (instance_id, adapter_opt) = {
                        let map = sessions.lock().await;
                        match map.get(&thread_id) {
                            Some(active) => (
                                Some(active.provider_instance_id.clone()),
                                Some(Arc::clone(&active.adapter)),
                            ),
                            None => (None, None),
                        }
                    };
                    let mut rate_limit_windows = instance_id
                        .as_ref()
                        .and_then(|id| orchestrator.rate_limits(id));
                    if rate_limit_windows.is_none()
                        && let Some(ref id) = instance_id
                        && let Some(adapter) = adapter_opt
                        && adapter.capabilities().rate_limits
                        && let Ok(Some(fetched)) = adapter.query_rate_limits().await
                    {
                        orchestrator.record_rate_limits(id.clone(), fetched.clone());
                        rate_limit_windows = Some(fetched);
                    }
                    maybe_schedule_usage_limit_retry_with_rate_limits(
                        orchestrator.clone(),
                        failed_thread_id,
                        failed_run_id,
                        message,
                        code,
                        rate_limit_windows.as_deref(),
                    );
                }

                if let Some(run_id) = run_to_revoke
                    && let Some(factory) = registry.mcp_session_factory()
                {
                    factory.revoke_run(&run_id).await;
                }

                if is_closed {
                    let mut map = sessions.lock().await;
                    if let Some(active) = map.get(&thread_id)
                        && active.session_id == session_id
                    {
                        map.remove(&thread_id);
                    }
                    break;
                }
            }
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RecoverySummary {
    pub interrupted_runs: usize,
    pub interrupted_threads: usize,
    pub cancelled_requests: usize,
    pub interrupted_tasks: usize,
    pub settled_effects: usize,
    pub stopped_sessions: usize,
    pub continued_threads: usize,
}

pub const MAX_RESTART_RESENDS: u32 = 3;
pub const MAX_RESTART_RESUME_AGE_SECS: i64 = 300;
const MAX_AUTO_RESUME_GOAL_ITERATIONS: u32 = 20;
const RESTART_INTERRUPTED_REASON: &str = "interrupted by server restart";
const RESTART_CONTINUATION_TEXT: &str = "Note: cgear-server restarted. Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

#[derive(Debug, Clone, Copy)]
enum RecoveryTrigger {
    Shutdown,
    Startup,
}

const MAX_RESTART_NOTE_ENTRIES: usize = 10;

struct RestartContinuationCandidate {
    thread_id: ThreadId,
    goal_objective: Option<String>,
    delegated_task_id: Option<DelegatedTaskId>,
    interrupted_children: Vec<(DelegatedTaskId, String)>,
}

/// Returns true when the parent thread of a delegated child task was manually stopped
/// (as opposed to interrupted by the server restart itself), so the child must not
/// auto-continue on startup.
pub(crate) fn is_delegated_parent_stopped(
    conn: &rusqlite::Connection,
    task: &cgear_contracts::DelegatedTaskRecord,
) -> Result<bool> {
    let Some(parent) = ProjectionStore::get_thread_shell(conn, &task.parent_thread_id)? else {
        return Ok(false);
    };
    if parent.queue_held {
        return Ok(true);
    }
    if parent.status == ThreadStatus::Interrupted
        && parent.last_error.as_deref() != Some(RESTART_INTERRUPTED_REASON)
    {
        return Ok(true);
    }
    if let Some(parent_run) = ProjectionStore::get_run(conn, &task.parent_run_id)?
        && parent_run.status == RunStatus::Interrupted
        && parent_run.error.as_deref() != Some(RESTART_INTERRUPTED_REASON)
    {
        return Ok(true);
    }
    let parent_runs = ProjectionStore::list_runs(conn, &task.parent_thread_id)?;
    if let Some(latest) = parent_runs
        .iter()
        .filter(|r| r.status != RunStatus::Queued)
        .max_by_key(|r| r.ordinal)
        && latest.status == RunStatus::Interrupted
        && latest.error.as_deref() != Some(RESTART_INTERRUPTED_REASON)
    {
        return Ok(true);
    }
    Ok(false)
}

fn build_restart_continuation_text(
    goal_objective: Option<&str>,
    interrupted_children: &[(DelegatedTaskId, String)],
) -> String {
    let mut parts = vec![RESTART_CONTINUATION_TEXT.to_owned()];
    if !interrupted_children.is_empty() {
        let mut lines = vec![
            "Note: the cgear server restarted and these delegated child tasks were interrupted before they finished. Check their status and resume or restart what you still need:".to_owned(),
        ];
        for (task_id, title) in interrupted_children.iter().take(MAX_RESTART_NOTE_ENTRIES) {
            let clean_title = title.split_whitespace().collect::<Vec<_>>().join(" ");
            let label = if clean_title.is_empty() {
                format!("delegated task (task {task_id})")
            } else {
                format!("{clean_title} (task {task_id})")
            };
            lines.push(format!("- {label}"));
        }
        let omitted = interrupted_children
            .len()
            .saturating_sub(MAX_RESTART_NOTE_ENTRIES);
        if omitted > 0 {
            lines.push(format!("- and {omitted} more"));
        }
        parts.push(lines.join("\n"));
    }
    if let Some(objective) = goal_objective {
        parts.push(format!(
            "Active goal: {objective}\n\nContinue working toward the active goal and emit <!-- GOAL_COMPLETE --> once every deliverable is verified."
        ));
    }
    parts.join("\n\n")
}

/// Startup/shutdown recovery service: marks runs, tasks, requests, sessions, and unsettled
/// outbox rows left over from a prior process as interrupted. Only startup recovery
/// enqueues automatic continuation turns for recently interrupted active threads.
pub struct ProviderRuntimeRecoveryService;

impl ProviderRuntimeRecoveryService {
    /// Startup recovery: reconciles interrupted runtime state and enqueues automatic
    /// restart continuations for eligible interrupted threads when
    /// `continue_threads_after_server_update` is enabled.
    pub async fn recover_on_startup(orchestrator: &Orchestrator) -> Result<RecoverySummary> {
        let mut summary = reconcile_interrupted_state(orchestrator, RecoveryTrigger::Startup)?;
        summary.continued_threads = continue_interrupted_threads_on_startup(orchestrator).await?;
        Ok(summary)
    }

    /// Graceful shutdown reconciliation. Records interruption context for the next boot,
    /// but NEVER enqueues continuation messages.
    pub fn recover_on_shutdown(orchestrator: &Orchestrator) -> Result<RecoverySummary> {
        reconcile_interrupted_state(orchestrator, RecoveryTrigger::Shutdown)
    }
}

fn reconcile_interrupted_state(
    orchestrator: &Orchestrator,
    trigger: RecoveryTrigger,
) -> Result<RecoverySummary> {
    tracing::debug!(?trigger, "reconciling interrupted provider runtime state");
    let now = IsoDateTime::now();
    let reason = RESTART_INTERRUPTED_REASON.to_owned();
    let mut summary = RecoverySummary::default();
    let mut interrupted_run_by_thread: HashMap<ThreadId, RunId> = HashMap::new();

    orchestrator.event_sink().write_internal_with(|tx| {
        let mut events = Vec::new();

        // Ordinary user work requires review on restart. Requeue only a start
        // we know was never claimed. A lost acknowledgement is not proof of that.
        let threads = ProjectionStore::list_threads(tx, true)?;
        let shells: HashMap<_, _> = threads.iter().map(|t| (&t.id, t)).collect();
        let mut held = std::collections::HashSet::new();
        let mut unconfirmed = std::collections::HashSet::new();
        for mut run in ProjectionStore::list_active_runs(tx)? {
            let Some(thread) = shells.get(&run.thread_id) else { continue };
            let ordinary = thread.goal.is_none()
                && thread.archived_at.is_none()
                && !is_handoff_locked(thread)
                && run.created_by == Actor::User;
            if run.status == RunStatus::Queued {
                let wake = run.created_by == Actor::Agent && run.creation_source == CreationSource::Server
                    && thread.archived_at.is_none()
                    && matches!(ProjectionStore::run_input_origin(tx, &run.thread_id, &run.id)?.1,
                        Some(cgear_contracts::DelegatedNotification::DelegatedTask { .. }));
                if thread.active_run_id.as_ref() != Some(&run.id) {
                    if ordinary || wake {
                        held.insert(run.thread_id.clone());
                    }
                    continue;
                }
                if (ordinary || wake) && run.started_at.is_none() && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM effect_outbox
                     WHERE thread_id = ?1 AND effect_type = 'startTurn'
                       AND json_extract(payload_json, '$.runId') = ?2
                       AND status = 'pending' AND attempt_count = 0)",
                    params![run.thread_id.as_str(), run.id.as_str()],
                    |row| row.get::<_, bool>(0),
                )? {
                    held.insert(run.thread_id.clone());
                    run.queue_order = Some(0);
                    events.push(PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: run.thread_id.to_string(),
                        event: OrchestrationEvent::RunUpdated { run },
                    });
                    continue;
                }
            }
            // A process can die after writing to the adapter but before recording
            // acceptance. Do not authorize replay, even on a goal thread.
            if run.created_by == Actor::Agent && run.creation_source == CreationSource::Server
                && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM effect_outbox
                     WHERE thread_id = ?1 AND effect_type = 'startTurn'
                       AND json_extract(payload_json, '$.runId') = ?2 AND status = 'running')",
                    params![run.thread_id.as_str(), run.id.as_str()],
                    |row| row.get::<_, bool>(0),
                )?
                && matches!(ProjectionStore::run_input_origin(tx, &run.thread_id, &run.id)?.1,
                    Some(cgear_contracts::DelegatedNotification::DelegatedTask { .. }))
            {
                unconfirmed.insert(run.thread_id.clone());
            }
            run.status = RunStatus::Interrupted;
            run.completed_at = Some(now.clone());
            run.error = Some(reason.clone());
            ProjectionStore::record_restart_interruption(
                tx,
                &run.thread_id,
                Some(&run.id),
                &now,
            )?;
            interrupted_run_by_thread.insert(run.thread_id.clone(), run.id.clone());
            events.push(PendingEvent {
                aggregate_kind: AggregateKind::Thread,
                stream_id: run.thread_id.to_string(),
                event: OrchestrationEvent::RunUpdated { run: run.clone() },
            });
            crate::topic_asks::settle_target_run_failed_tx(
                tx,
                &run.id,
                crate::topic_asks::TopicAskFailureKind::Restart,
                &now,
                &mut events,
            )?;
            crate::topic_handoffs::settle_target_run_failed_tx(
                tx,
                &run.id,
                crate::topic_handoffs::TopicHandoffFailureKind::Restart,
                &now,
                &mut events,
            )?;
            summary.interrupted_runs += 1;
        }

        // 2. Mark threads that were running/waiting_approval or holding active_run_id.
        for mut thread in threads {
            let pending_reqs = ProjectionStore::list_pending_requests(tx, &thread.id)?;
            for mut req in pending_reqs {
                req.status = RequestStatus::Cancelled;
                req.resolved_at = Some(now.clone());
                events.push(PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread.id.to_string(),
                    event: OrchestrationEvent::RuntimeRequestUpdated { request: req },
                });
                summary.cancelled_requests += 1;
            }

            let tasks = ProjectionStore::list_delegated_tasks(tx, &thread.id)?;
            for mut task in tasks {
                if task.status.is_active() {
                    task.status = RunStatus::Interrupted;
                    task.work_state = DelegatedTaskWorkState::Failed;
                    task.summary = Some(reason.clone());
                    task.has_pending_approval = false;
                    task.has_pending_question = false;
                    task.updated_at = now.clone();
                    task.completed_at = Some(now.clone());
                    events.push(PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: task.parent_thread_id.to_string(),
                        event: OrchestrationEvent::DelegatedTaskUpdated { task },
                    });
                    summary.interrupted_tasks += 1;
                }
            }

            if thread.active_run_id.is_some()
                || matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                )
                || thread.pending_request_count > 0
            {
                if !interrupted_run_by_thread.contains_key(&thread.id) {
                    let interrupted_run_id = thread
                        .active_run_id
                        .clone()
                        .or_else(|| thread.latest_run_id.clone());
                    ProjectionStore::record_restart_interruption(
                        tx,
                        &thread.id,
                        interrupted_run_id.as_ref(),
                        &now,
                    )?;
                }
                thread.queue_held |= held.contains(&thread.id);
                thread.active_run_id = None;
                thread.pending_request_count = 0;
                thread.status = ThreadStatus::Interrupted;
                thread.last_error = Some(if unconfirmed.contains(&thread.id) {
                    "Delegated delivery unconfirmed after interruption. Check the child result before sending again.".into()
                } else {
                    reason.clone()
                });
                thread.updated_at = now.clone();
                events.push(PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread.id.to_string(),
                    event: OrchestrationEvent::ThreadUpdated { thread },
                });
                summary.interrupted_threads += 1;
            }
        }

        // 3. Settle unsettled process-bound outbox rows as failed; preserve durable effects
        //    (resetting any in-flight 'running' durable effect back to 'pending' so it retries).
        let affected_effects = tx.execute(
            "UPDATE effect_outbox
             SET status = 'failed', completed_at = ?1, updated_at = ?1, last_error = ?2
             WHERE status IN ('pending', 'running')
               AND effect_type IN ('startTurn', 'steerTurn', 'interruptTurn', 'respondRuntimeRequest', 'closeSession')",
            params![now.as_str(), reason],
        )?;
        tx.execute(
            "UPDATE effect_outbox
             SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?1
             WHERE status = 'running'
               AND effect_type IN ('deliverDelegatedResult', 'notifyDelegatedQuestion', 'captureCheckpoint')",
            params![now.as_str()],
        )?;
        // Reset orphaned in-flight delegated result and question claims so retried effects can deliver them.
        tx.execute(
            "UPDATE notification_mailbox
             SET status = 'pending'
             WHERE status = 'claimed'
               AND source_kind IN ('delegated_task', 'delegated_question')
               AND EXISTS (
                   SELECT 1 FROM effect_outbox e
                   WHERE e.thread_id = notification_mailbox.thread_id
                     AND e.status IN ('pending', 'running')
                     AND ((notification_mailbox.source_kind = 'delegated_task'
                           AND e.effect_type = 'deliverDelegatedResult'
                           AND json_extract(e.payload_json, '$.taskId') = notification_mailbox.source_id)
                       OR (notification_mailbox.source_kind = 'delegated_question'
                           AND e.effect_type = 'notifyDelegatedQuestion'
                           AND json_extract(e.payload_json, '$.requestId') = notification_mailbox.source_id))
               )",
            [],
        )?;
        summary.settled_effects = affected_effects;

        // 4. Mark any non-closed provider sessions as stopped.
        let affected_sessions = tx.execute(
            "UPDATE provider_sessions
             SET status = 'stopped', closed_at = ?1, updated_at = ?1
             WHERE status IN ('starting', 'ready', 'running', 'waiting')",
            params![now.as_str()],
        )?;
        summary.stopped_sessions = affected_sessions;

        Ok(InternalWrite {
            events,
            ..Default::default()
        })
    })?;

    Ok(summary)
}

async fn continue_interrupted_threads_on_startup(orchestrator: &Orchestrator) -> Result<usize> {
    let candidates = orchestrator.with_read_transaction(|conn| {
        let settings = SettingsStore::get_server_settings(conn)?;
        if !settings.continue_threads_after_server_update {
            return Ok(Vec::new());
        }
        let states = ProjectionStore::list_restart_recovery_states(conn)?;
        let mut candidates = Vec::new();
        for state in states {
            if state.continuation_count >= MAX_RESTART_RESENDS {
                continue;
            }
            if let Some(ref run_id) = state.interrupted_run_id
                && (crate::result_reports::is_result_recovery_run(conn, &state.thread_id, run_id)?
                    || crate::topic_asks::is_topic_ask_run(conn, &state.thread_id, run_id)?
                    || crate::topic_handoffs::is_topic_handoff_or_reply_run(
                        conn,
                        &state.thread_id,
                        run_id,
                    )?)
            {
                continue;
            }
            if !state
                .interrupted_at
                .is_within_age_secs(MAX_RESTART_RESUME_AGE_SECS)
            {
                continue;
            }
            let Some(thread) = ProjectionStore::get_thread_shell(conn, &state.thread_id)? else {
                continue;
            };
            if thread.archived_at.is_some() {
                continue;
            }
            if ProjectionStore::get_topic_by_lead_thread_id(conn, &thread.id)?
                .is_some_and(|t| t.automation_paused)
            {
                continue;
            }
            if !thread.side_chat
                && let Some(ref parent_id) = thread.lineage.parent_thread_id
                && ProjectionStore::get_topic_by_lead_thread_id(conn, parent_id)?
                    .is_some_and(|t| t.automation_paused)
            {
                continue;
            }
            if let Some(ref topic_id) = thread.attached_topic_id
                && ProjectionStore::get_topic_shell(conn, topic_id)?
                    .is_some_and(|t| t.automation_paused)
            {
                continue;
            }
            if let Some(handoff) = thread.handoff.as_ref()
                && matches!(
                    handoff.status,
                    ThreadHandoffStatus::Offered
                        | ThreadHandoffStatus::Transferring
                        | ThreadHandoffStatus::Released
                )
            {
                continue;
            }
            if thread.status != ThreadStatus::Interrupted
                || thread.queue_held
                || thread.last_error.as_deref() != Some(RESTART_INTERRUPTED_REASON)
                || thread.active_run_id.is_some()
            {
                continue;
            }
            if let Some(goal) = thread.goal.as_ref()
                && (goal.status != ThreadGoalStatus::Active
                    || goal.iterations >= MAX_AUTO_RESUME_GOAL_ITERATIONS)
            {
                continue;
            }
            let delegated_task_id = match ProjectionStore::find_delegated_task_by_child_thread(
                conn,
                &thread.id,
            )? {
                Some(task) => {
                    if matches!(task.status, RunStatus::Cancelled | RunStatus::Completed)
                        || matches!(
                            task.work_state,
                            DelegatedTaskWorkState::Cancelled
                                | DelegatedTaskWorkState::Completed
                                | DelegatedTaskWorkState::ResultAvailable
                        )
                    {
                        continue;
                    }
                    if is_delegated_parent_stopped(conn, &task)? {
                        continue;
                    }
                    Some(task.task_id)
                }
                None => None,
            };
            let interrupted_children = ProjectionStore::list_delegated_tasks(conn, &thread.id)?
                .into_iter()
                .filter(|task| {
                    (task.status == RunStatus::Interrupted
                        || task.work_state == DelegatedTaskWorkState::Failed)
                        && task.summary.as_deref() == Some(RESTART_INTERRUPTED_REASON)
                })
                .map(|task| (task.task_id, task.title))
                .collect::<Vec<_>>();
            candidates.push(RestartContinuationCandidate {
                thread_id: thread.id,
                goal_objective: thread
                    .goal
                    .as_ref()
                    .filter(|goal| goal.status == ThreadGoalStatus::Active)
                    .map(|goal| goal.objective.clone()),
                delegated_task_id,
                interrupted_children,
            });
        }
        Ok(candidates)
    })?;

    let mut continued = 0usize;
    for candidate in candidates {
        let text = build_restart_continuation_text(
            candidate.goal_objective.as_deref(),
            &candidate.interrupted_children,
        );
        let run_id = RunId::generate();
        match orchestrator
            .enqueue_restart_continuation(
                candidate.thread_id.clone(),
                run_id,
                text,
                candidate.delegated_task_id.clone(),
            )
            .await
        {
            Ok(receipt) if receipt.status == CommandReceiptStatus::Accepted => {
                continued += 1;
            }
            Ok(receipt) => {
                warn!(
                    thread_id = %candidate.thread_id,
                    error = receipt.error.as_deref().unwrap_or("rejected"),
                    "skipped automatic restart continuation"
                );
            }
            Err(err) => {
                warn!(
                    thread_id = %candidate.thread_id,
                    error = %err,
                    "failed to enqueue automatic restart continuation"
                );
            }
        }
    }
    Ok(continued)
}

/// Handle used by server shutdown hooks to stop lanes and freeze/abort provider event
/// ingestion BEFORE Axum drains HTTP/WS connections or provider child processes exit.
#[derive(Clone)]
pub struct EffectWorkerShutdownHandle {
    orchestrator: Orchestrator,
    shutdown_tx: tokio::sync::watch::Sender<bool>,
    lane_handles: Arc<AsyncMutex<Vec<JoinHandle<()>>>>,
    session_manager: ProviderSessionManager,
}

impl EffectWorkerShutdownHandle {
    /// Freezes provider event ingestion, stops worker lanes and the limit-recovery loop
    /// from claiming new work, and aborts active event ingestors so late callbacks cannot
    /// overwrite active runs before shutdown reconciliation commits.
    pub async fn prepare_for_shutdown(&self) {
        self.orchestrator.begin_shutdown();
        let _ = self.shutdown_tx.send(true);
        let handles: Vec<JoinHandle<()>> = {
            let mut guard = self.lane_handles.lock().await;
            guard.drain(..).collect()
        };
        for handle in handles {
            let _ = handle.await;
        }
        self.session_manager.abort_ingestors().await;
        self.orchestrator.flush_tools_on_shutdown().await;
    }
}

/// Lane-separated outbox executor.
///
/// Runs independent worker loops for `TurnStart`, `Control`, and `Notification` so a
/// hung turn start never blocks `InterruptTurn`, `RespondRuntimeRequest`, or `CloseSession`.
/// Within each lane, at most one effect per thread runs at a time to preserve ordering.
pub struct EffectWorker {
    orchestrator: Orchestrator,
    shutdown_tx: tokio::sync::watch::Sender<bool>,
    lane_handles: Arc<AsyncMutex<Vec<JoinHandle<()>>>>,
    session_manager: ProviderSessionManager,
}

impl EffectWorker {
    pub fn start(orchestrator: Orchestrator, registry: ProviderRegistry) -> Self {
        let session_manager = ProviderSessionManager::new(registry.clone(), orchestrator.clone());
        orchestrator.set_session_closer(session_manager.thread_closer());
        orchestrator.set_provider_registry(registry.clone());
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let busy_threads = Arc::new(StdMutex::new(HashMap::<EffectLane, Vec<ThreadId>>::new()));

        let lanes = [
            EffectLane::TurnStart,
            EffectLane::Control,
            EffectLane::Notification,
        ];
        let mut lane_handles = Vec::with_capacity(lanes.len() + 1);
        for lane in lanes {
            let worker_id = format!("worker_{lane:?}_{}", Uuid::new_v4());
            let orch = orchestrator.clone();
            let reg = registry.clone();
            let sm = session_manager.clone();
            let busy = Arc::clone(&busy_threads);
            let rx = shutdown_rx.clone();

            lane_handles.push(tokio::spawn(async move {
                run_lane_loop(lane, worker_id, orch, reg, sm, busy, rx).await;
            }));
        }

        let recovery_orch = orchestrator.clone();
        let recovery_rx = shutdown_rx.clone();
        lane_handles.push(tokio::spawn(async move {
            run_limit_recovery_loop(recovery_orch, recovery_rx).await;
        }));

        Self {
            orchestrator,
            shutdown_tx,
            lane_handles: Arc::new(AsyncMutex::new(lane_handles)),
            session_manager,
        }
    }

    pub fn session_manager(&self) -> &ProviderSessionManager {
        &self.session_manager
    }

    pub fn shutdown_handle(&self) -> EffectWorkerShutdownHandle {
        EffectWorkerShutdownHandle {
            orchestrator: self.orchestrator.clone(),
            shutdown_tx: self.shutdown_tx.clone(),
            lane_handles: Arc::clone(&self.lane_handles),
            session_manager: self.session_manager.clone(),
        }
    }

    /// Freezes provider event ingestion, stops worker lanes, and aborts active event
    /// ingestors without closing provider child sessions yet.
    pub async fn prepare_for_shutdown(&self) {
        self.shutdown_handle().prepare_for_shutdown().await;
    }

    /// Graceful shutdown in upstream T3 order:
    /// 1. `prepare_for_shutdown()` (freeze event ingestion, stop lanes, abort ingestors).
    /// 2. `ProviderRuntimeRecoveryService::recover_on_shutdown()` (commit interrupted state).
    /// 3. `session_manager.shutdown_all()` (close provider child sessions).
    pub async fn shutdown_with_recovery(self) -> Result<RecoverySummary> {
        self.prepare_for_shutdown().await;
        let summary = ProviderRuntimeRecoveryService::recover_on_shutdown(&self.orchestrator);
        self.session_manager.shutdown_all().await;
        summary
    }

    /// Stops lanes, aborts ingestors, and closes provider sessions without running
    /// shutdown reconciliation (for callers/tests that invoke recovery separately or
    /// simulate an ungraceful process termination).
    pub async fn shutdown(self) {
        self.prepare_for_shutdown().await;
        self.session_manager.shutdown_all().await;
    }
}

async fn run_lane_loop(
    lane: EffectLane,
    worker_id: String,
    orchestrator: Orchestrator,
    registry: ProviderRegistry,
    session_manager: ProviderSessionManager,
    busy_threads: Arc<StdMutex<HashMap<EffectLane, Vec<ThreadId>>>>,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) {
    let notifier = orchestrator.hub().lane_notifier(lane);

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        // Register notification future before claiming so wakeups between DB read and await aren't lost.
        let notified = notifier.notified();
        tokio::pin!(notified);

        let now = IsoDateTime::now();
        let claimed = {
            let busy_list = {
                let map = busy_threads.lock().expect("busy_threads mutex poisoned");
                map.get(&lane).cloned().unwrap_or_default()
            };
            let mut db = orchestrator.db().lock().expect("database mutex poisoned");
            db.transaction(|tx| -> Result<Option<StoredOutboxEffect>> {
                ProjectionStore::claim_next_outbox_effect(tx, lane, &worker_id, &busy_list, &now)
            })
        };

        let effect = match claimed {
            Ok(Some(eff)) => eff,
            Ok(None) => {
                // Already-due rows were skipped only for busy threads. Their
                // completion notifies us, so only future rows need a timer.
                let delay = match orchestrator.with_read_connection(|conn| {
                    ProjectionStore::next_outbox_deadline(conn, lane, &now)
                }) {
                    Ok(deadline) => deadline.map(|at| {
                        (at - chrono::Utc::now()).to_std().unwrap_or_default()
                    }),
                    Err(err) => {
                        error!(?lane, %err, "failed to read outbox deadline");
                        Some(WORKER_CLAIM_ERROR_BACKOFF)
                    }
                };
                tokio::select! {
                    _ = &mut notified => {}
                    _ = async {
                        match delay {
                            Some(delay) => tokio::time::sleep(delay).await,
                            None => std::future::pending().await,
                        }
                    } => {}
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                }
                continue;
            }
            Err(err) => {
                error!(lane = ?lane, error = %err, "failed to claim outbox effect");
                tokio::time::sleep(WORKER_CLAIM_ERROR_BACKOFF).await;
                continue;
            }
        };

        let thread_id = effect.thread_id.clone();
        {
            let mut map = busy_threads.lock().expect("busy_threads mutex poisoned");
            map.entry(lane).or_default().push(thread_id.clone());
        }

        let orch_exec = orchestrator.clone();
        let reg_exec = registry.clone();
        let sm_exec = session_manager.clone();
        let busy_exec = Arc::clone(&busy_threads);

        // Spawn execution per claimed effect so multiple threads in the same lane run concurrently
        // while same-thread effects stay serialized within the lane.
        let notify_done = Arc::clone(&notifier);
        tokio::spawn(async move {
            let res = execute_effect(&orch_exec, &reg_exec, &sm_exec, &effect).await;
            let now = IsoDateTime::now();
            let err_msg = match &res {
                Ok(EffectOutcome::Completed | EffectOutcome::CompletionAccepted(..)) => None,
                Ok(EffectOutcome::AlreadySettled) => Some("Delegated delivery deferred".to_owned()),
                Ok(EffectOutcome::StartSkipped) => Some("Run stopped before provider delivery".to_owned()),
                Err(err) => Some(err.to_string()),
            };
            if let Err(ref e) = res {
                warn!(
                    lane = ?lane,
                    effect_id = %effect.effect_id,
                    thread_id = %effect.thread_id,
                    error = %e,
                    "outbox effect execution failed"
                );
            } else {
                debug!(
                    lane = ?lane,
                    effect_id = %effect.effect_id,
                    thread_id = %effect.thread_id,
                    delivered = err_msg.is_none(),
                    "outbox effect settled"
                );
            }

            if matches!(&res, Ok(EffectOutcome::AlreadySettled)) {
                // The effect was held for review or rescheduled behind a handoff.
            } else if let Ok(EffectOutcome::CompletionAccepted(run_id, ids)) = &res {
                if let Err(error) = orch_exec.settle_completion_delivery(
                    &effect.effect_id, &effect.thread_id, run_id, ids, &now,
                ).await {
                    warn!(%error, effect_id = %effect.effect_id, "failed to settle delegated delivery");
                }
            } else {
                let mut db = orch_exec.db().lock().expect("database mutex poisoned");
                let _ = db.transaction(|tx| -> Result<()> {
                    ProjectionStore::settle_outbox_effect(
                        tx,
                        &effect.effect_id,
                        err_msg.is_none(),
                        err_msg.as_deref(),
                        &now,
                    )
                });
            }

            {
                let mut map = busy_exec.lock().expect("busy_threads mutex poisoned");
                if let Some(list) = map.get_mut(&lane)
                    && let Some(pos) = list.iter().position(|t| t == &thread_id)
                {
                    list.swap_remove(pos);
                }
            }
            notify_done.notify_waiters();
        });
    }
}

// Only a delivered StartTurn may consume a compaction summary. Skipped starts
// settle unsuccessfully without emitting a second failure for a terminal run.
enum EffectOutcome {
    AlreadySettled,
    CompletionAccepted(RunId, Vec<DelegatedTaskId>),
    Completed,
    StartSkipped,
}

async fn execute_effect(
    orchestrator: &Orchestrator,
    registry: &ProviderRegistry,
    session_manager: &ProviderSessionManager,
    stored: &StoredOutboxEffect,
) -> Result<EffectOutcome> {
    match &stored.effect {
        OutboxEffect::StartTurn {
            thread_id,
            run_id,
            prompt,
        } => {
            let (sender_thread_id, notification) = orchestrator.with_read_connection(|conn| {
                ProjectionStore::run_input_origin(conn, thread_id, run_id)
            })?;
            let delegated_wake = matches!(&notification, Some(cgear_contracts::DelegatedNotification::DelegatedTask { .. }));
            let is_topic_ask_turn = matches!(&notification, Some(cgear_contracts::DelegatedNotification::TopicAsk { .. }));
            let start_result = async {
                if let Some(setup) = orchestrator.worktree_setup() {
                    setup.prepare(thread_id).await?;
                }
                // Read fresh state after setup. A waiting run may have been cancelled or archived.
                let Some((
                    thread,
                    run,
                    project,
                    custom_instructions,
                    worker_role,
                    mut extra_mcp_servers,
                    lead_topic_context,
                )) = orchestrator.with_read_transaction(|conn| {
                    let Some(thread) = ProjectionStore::get_thread_shell(conn, thread_id)? else {
                        return Ok(None);
                    };
                    let Some(run) = ProjectionStore::get_run(conn, run_id)? else {
                        return Ok(None);
                    };
                    let project = match thread.project_id.as_ref() {
                        Some(pid) => ProjectionStore::get_project_shell(conn, pid)?,
                        None => None,
                    };
                    let custom_instructions = SettingsStore::get_server_settings(conn)
                        .ok()
                        .and_then(|s| s.custom_instructions);
                    let worker_role =
                        ProjectionStore::find_delegated_task_by_child_run_id(conn, run_id)?
                            .and_then(|task| task.preset);
                    let extra_mcp_servers = SettingsStore::list_mcp_servers(conn)
                        .map(|servers| {
                            servers
                                .into_iter()
                                .filter(|server| server.enabled)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    let lead_topic_context =
                        if let Some(topic_shell) =
                            ProjectionStore::get_topic_by_lead_thread_id(conn, thread_id)?
                        {
                            let detail =
                                ProjectionStore::get_topic_detail(conn, &topic_shell.id)?;
                            detail.map(|detail| {
                                let bound_projects = detail
                                    .topic
                                    .projects
                                    .iter()
                                    .map(|binding| {
                                        let name = ProjectionStore::get_project_shell(
                                            conn,
                                            &binding.project_id,
                                        )
                                        .ok()
                                        .flatten()
                                        .map(|p| p.title)
                                        .unwrap_or_else(|| binding.project_id.as_str().to_owned());
                                        crate::topic_prompt::LeadPromptProjectSummary {
                                            project_id: binding.project_id.clone(),
                                            name,
                                            is_primary: binding.is_primary,
                                        }
                                    })
                                    .collect::<Vec<_>>();
                                let full_mode_cwd =
                                    ProjectionStore::resolve_effective_project(conn, &thread)
                                        .ok()
                                        .flatten()
                                        .map(|p| p.workspace_root)
                                        .filter(|root| !root.trim().is_empty());
                                (detail, bound_projects, full_mode_cwd)
                            })
                        } else {
                            None
                        };
                    Ok(Some((
                        thread,
                        run,
                        project,
                        custom_instructions,
                        worker_role,
                        extra_mcp_servers,
                        lead_topic_context,
                    )))
                })? else {
                    return Ok(EffectOutcome::StartSkipped);
                };

                if thread.archived_at.is_some() || thread.active_run_id.as_ref() != Some(run_id)
                    || &run.thread_id != thread_id || run.status.is_terminal()
                {
                    return Ok(EffectOutcome::StartSkipped);
                }

                // Capture the target registry snapshot once so decision, open_session, and
                // start_turn cannot observe conflicting provider refreshes.
                let target_registered = registry.get(&run.provider_instance_id);
                let target_enabled = target_registered.as_ref().is_some_and(|reg| reg.enabled);

                // Topic Lead enforcement check (covers startup, switch, resume, rollover).
                // Incoming cross-Topic ask runs ALWAYS force enforced read-only gating and
                // external MCP isolation regardless of the target Topic's `lead_mode`.
                let requested_lead_mode = lead_topic_context
                    .as_ref()
                    .map(|(detail, _, _)| detail.topic.lead_mode);
                let enforcement_level = target_registered
                    .as_ref()
                    .map(|reg| reg.adapter.capabilities().lead_enforcement)
                    .unwrap_or(cgear_contracts::LeadEnforcementLevel::Unsupported);
                let assembled_lead_prompt = if let Some((ref detail, ref bound_projects, _)) =
                    lead_topic_context
                {
                    let effective_lead_mode = if is_topic_ask_turn {
                        cgear_contracts::TopicLeadMode::ReadOnly
                    } else {
                        detail.topic.lead_mode
                    };
                    let effective_strict_enforcement =
                        is_topic_ask_turn || detail.topic.strict_enforcement;
                    if effective_lead_mode == cgear_contracts::TopicLeadMode::ReadOnly {
                        if enforcement_level == cgear_contracts::LeadEnforcementLevel::Unsupported {
                            anyhow::bail!(
                                "Provider `{}` does not support Topic Lead coordination mode",
                                run.provider_instance_id
                            );
                        }
                        if effective_strict_enforcement
                            && enforcement_level != cgear_contracts::LeadEnforcementLevel::Enforced
                        {
                            anyhow::bail!(
                                "Topic `{}` requires strict {}, but provider `{}` only supports {:?} mode",
                                detail.topic.title,
                                if is_topic_ask_turn {
                                    "read-only enforcement for incoming cross-Topic asks"
                                } else {
                                    "Lead enforcement"
                                },
                                run.provider_instance_id,
                                enforcement_level
                            );
                        }
                        // Read-only Lead and incoming ask sessions never mount external MCP servers.
                        extra_mcp_servers.clear();
                    }
                    let facts = crate::topic_prompt::LeadPromptFacts {
                        topic_id: detail.topic.id.clone(),
                        topic_title: detail.topic.title.clone(),
                        topic_revision: detail.topic.revision,
                        lead_mode: effective_lead_mode,
                        strict_enforcement: effective_strict_enforcement,
                        enforcement_level,
                        brief_markdown: detail.topic.brief_md.clone(),
                        bound_projects: bound_projects.clone(),
                        memory_entries: detail.memory_entries.clone(),
                        custom_instructions: custom_instructions.clone(),
                        budgets: crate::topic_prompt::LeadPromptBudgets::default(),
                    };
                    Some((
                        detail.topic.revision,
                        crate::topic_prompt::assemble_lead_prompt(&facts),
                    ))
                } else {
                    if is_topic_ask_turn {
                        if enforcement_level != cgear_contracts::LeadEnforcementLevel::Enforced {
                            anyhow::bail!(
                                "Incoming cross-Topic ask requires enforced read-only gating, but provider `{}` only supports {:?} mode",
                                run.provider_instance_id,
                                enforcement_level
                            );
                        }
                        extra_mcp_servers.clear();
                    } else if thread.context_policy == cgear_contracts::ThreadContextPolicy::Blind {
                        // Blind context-policy Workers never mount external user-configured MCP servers.
                        extra_mcp_servers.clear();
                    }
                    None
                };

                let mut env = BTreeMap::new();
                if target_enabled
                    && let Some(factory) = registry.mcp_session_factory()
                {
                    match factory.prepare_run(thread_id, run_id).await {
                        Ok(injection) => {
                            env.extend(injection.env);
                        }
                        Err(err) => {
                            warn!(run_id = %run_id, error = %err, "mcp prepare_run failed");
                        }
                    }
                }

                let is_topic_lead = lead_topic_context.is_some();
                let is_read_only_lead =
                    is_topic_ask_turn
                        || requested_lead_mode == Some(cgear_contracts::TopicLeadMode::ReadOnly);
                let is_full_lead =
                    !is_read_only_lead
                        && requested_lead_mode == Some(cgear_contracts::TopicLeadMode::Full);
                let runtime_topic_cwd = if is_topic_lead {
                    lead_topic_context.as_ref().map(|(detail, _, _)| {
                        let dir = orchestrator.topic_runtime_cwd(&detail.topic.id);
                        let _ = crate::persistence::ensure_private_dir(&dir);
                        dir.to_string_lossy().into_owned()
                    })
                } else {
                    None
                };
                let uses_thread_workspace = !is_topic_lead
                    || (is_full_lead
                        && lead_topic_context
                            .as_ref()
                            .and_then(|(_, _, full_cwd)| full_cwd.as_ref())
                            .is_none());
                if uses_thread_workspace
                    && let Some(ws) = thread.workspace.as_ref()
                    && ws.mode == cgear_contracts::WorkspaceMode::Worktree
                    && ws.backend == cgear_contracts::WorkspaceBackendKind::Layerfs
                {
                    let Some(backend) = orchestrator.workspace_backend() else {
                        anyhow::bail!(
                            "workspace_backend_unavailable: LayerFS workspace backend is not configured"
                        );
                    };
                    let ws_clone = ws.clone();
                    let ready = tokio::task::spawn_blocking(move || backend.ensure_ready(&ws_clone))
                        .await
                        .map_err(|err| anyhow::anyhow!("workspace readiness check failed: {err}"))?;
                    if let Err(err) = ready {
                        anyhow::bail!("{}: {err}", err.code());
                    }
                    // Cargo prioritizes an explicit CARGO_TARGET_DIR (including provider
                    // settings) over this build.target-dir default.
                    if std::env::var_os("CARGO_BUILD_TARGET_DIR").is_none() {
                        env.entry("CARGO_BUILD_TARGET_DIR".to_owned()).or_insert_with(|| {
                            layerfs_cargo_target_dir(&ws.root_path, run.runtime_mode)
                                .to_string_lossy()
                                .into_owned()
                        });
                    }
                }

                let cwd = if is_full_lead {
                    lead_topic_context
                        .as_ref()
                        .and_then(|(_, _, full_cwd)| full_cwd.clone())
                        .or_else(|| {
                            thread
                                .workspace
                                .as_ref()
                                .map(|ws| ws.root_path.clone())
                                .filter(|p| !p.trim().is_empty())
                        })
                        .or(runtime_topic_cwd)
                } else if is_topic_lead {
                    runtime_topic_cwd
                } else {
                    thread
                        .workspace
                        .as_ref()
                        .map(|ws| ws.root_path.clone())
                        .filter(|p| !p.trim().is_empty())
                        .or_else(|| project.map(|p| p.workspace_root))
                        .or_else(|| {
                            let dir = orchestrator.standalone_runtime_cwd(thread_id);
                            let _ = crate::persistence::ensure_private_dir(&dir);
                            Some(dir.to_string_lossy().into_owned())
                        })
                };

                let policy = ProviderRuntimePolicy {
                    runtime_mode: run.runtime_mode,
                    interaction_mode: run.interaction_mode,
                    cwd,
                    max_runtime_mode: Some(orchestrator.config().host_max_runtime_mode),
                    env,
                    lead_gating: if is_read_only_lead {
                        Some(cgear_contracts::LeadGatingPolicy::CoordinatorReadOnly)
                    } else {
                        None
                    },
                    isolate_external_mcp: is_read_only_lead
                        || thread.context_policy == cgear_contracts::ThreadContextPolicy::Blind,
                };

                let is_child_thread = thread.lineage.parent_thread_id.is_some()
                    && thread.lineage.relationship_to_parent != Some(ThreadRelationship::Fork);
                let developer_instructions = if let Some((_, ref assembled)) = assembled_lead_prompt {
                    Some(assembled.static_instructions.clone())
                } else {
                    Some(build_orchestration_instructions(
                        is_child_thread,
                        custom_instructions.as_deref(),
                        worker_role.as_deref(),
                    ))
                };

                if target_enabled
                    && !is_topic_lead
                    && thread.project_id.is_some()
                    && let Some(ref root_path) = policy.cwd
                    && let Some(engine) = registry
                        .checkpoint_engine()
                        .or_else(|| orchestrator.checkpoint_engine())
                {
                    let has_existing_checkpoints = orchestrator
                        .with_read_connection(|conn| {
                            ProjectionStore::has_any_checkpoint(conn, thread_id)
                        })
                        .unwrap_or(false);
                    if !has_existing_checkpoints {
                        let _ = engine.capture_baseline(root_path, thread_id).await;
                    }
                }

                // Topic Workers: rebuild the delegation context from stored records before the
                // session opens, so a retry or restart uses current requirements.
                let delegation_context = refresh_delegation_context(&orchestrator, thread_id, &run)?;

                let open_input = ProviderOpenSessionInput {
                    session_id: SessionId::generate(),
                    thread_id: thread_id.clone(),
                    model_selection: run.model_selection.clone(),
                    runtime_policy: policy.clone(),
                    native_thread_id: None,
                    extra_mcp_servers,
                    developer_instructions,
                };

                let attachments = crate::attachments::AttachmentStore::hydrate_attachments(
                    orchestrator.attachment_store().as_deref(),
                    policy.cwd.as_deref(),
                    &run.attachments,
                )?;
                let Some(acquisition) = session_manager
                    .ensure_session_for_turn(
                        thread_id,
                        &run.provider_instance_id,
                        run_id,
                        &thread.model_selection,
                        run.fresh_context || is_topic_ask_turn,
                        target_registered,
                        open_input,
                    )
                    .await?
                else {
                    return Ok::<_, anyhow::Error>(EffectOutcome::StartSkipped);
                };

                let needs_first_turn_check = acquisition.resume_native_thread_id.is_none()
                    && (thread.side_chat
                        || thread.lineage.relationship_to_parent
                            == Some(ThreadRelationship::Fork));
                let has_prior_completed_run = if needs_first_turn_check {
                    orchestrator.with_read_connection(|conn| {
                        ProjectionStore::has_prior_completed_started_run(conn, thread_id, run_id)
                    })?
                } else {
                    true
                };
                let is_side_chat_first_turn = thread.side_chat
                    && acquisition.resume_native_thread_id.is_none()
                    && !has_prior_completed_run;
                let is_fork_first_turn = !thread.side_chat
                    && thread.lineage.relationship_to_parent == Some(ThreadRelationship::Fork)
                    && acquisition.resume_native_thread_id.is_none()
                    && !has_prior_completed_run;

                let pending_compaction_note = acquisition
                    .pending_compaction_note
                    .filter(|_| acquisition.resume_native_thread_id.is_none());

                let expanded_prompt =
                    crate::assistant_citations::expand_assistant_citations_for_provider(prompt);
                let include_side_chat_context =
                    is_side_chat_first_turn && !crate::side_chat::is_bare_slash_command(prompt);

                let (digest, side_chat_context, pending_merge_fork_note, handoff_provider_pair) = {
                    let db = orchestrator.db().lock().expect("database mutex poisoned");
                    let conn = db.connection();
                    let need_context_items = acquisition.is_provider_switch
                        || is_fork_first_turn
                        || ProjectionStore::has_pending_import_items(conn, thread_id)?
                        || ProjectionStore::has_unconsumed_system_note_with_prefix(
                            conn,
                            thread_id,
                            crate::orchestrator::MERGE_FORK_NOTE_PREFIX,
                            run_id,
                        )?;
                    let (all_items, imported) = if need_context_items {
                        let all_items = ProjectionStore::list_context_items(conn, thread_id)?;
                        let imported = ProjectionStore::bind_import_items(
                            conn, thread_id, &stored.effect_id, &all_items,
                        )?;
                        (all_items, imported)
                    } else {
                        (Vec::new(), Vec::new())
                    };
                    // Provider switches and first fork turns already include imported history.
                    let (digest, handoff_provider_pair) = if acquisition.is_provider_switch {
                        let prior_items: Vec<TurnItem> = all_items
                            .iter()
                            .filter(|item| turn_item_run_id(item) != Some(run_id))
                            .cloned()
                            .collect();
                        let from_provider = acquisition
                            .previous_provider_instance_id
                            .as_ref()
                            .map(ProviderInstanceId::as_str)
                            .unwrap_or("previous");
                        let to_provider = run.provider_instance_id.as_str();
                        let handoff = crate::context_handoff::build_context_handoff(
                            from_provider,
                            to_provider,
                            &prior_items,
                            crate::context_handoff::DEFAULT_HANDOFF_MAX_CHARS,
                        );
                        let pair = acquisition
                            .previous_provider_instance_id
                            .as_ref()
                            .filter(|prev| *prev != &run.provider_instance_id)
                            .map(|prev| (prev.as_str().to_owned(), to_provider.to_owned()));
                        (handoff.map(|h| h.full_thread_summary), pair)
                    } else if is_fork_first_turn {
                        let prior_items: Vec<TurnItem> = all_items
                            .iter()
                            .filter(|item| turn_item_run_id(item) != Some(run_id))
                            .cloned()
                            .collect();
                        (
                            Orchestrator::format_portable_context_digest(
                                &prior_items,
                                PORTABLE_HANDOFF_MAX_BYTES,
                            ),
                            None,
                        )
                    } else if is_side_chat_first_turn {
                        (None, None)
                    } else {
                        (
                            Orchestrator::format_portable_context_digest(
                                &imported,
                                PORTABLE_HANDOFF_MAX_BYTES,
                            ),
                            None,
                        )
                    };

                    let side_chat_context = if include_side_chat_context {
                        thread.lineage.parent_thread_id.as_ref().map(|parent_id| {
                            let parent_runs =
                                ProjectionStore::list_runs(conn, parent_id).unwrap_or_default();
                            let queued_run_ids: std::collections::HashSet<RunId> = parent_runs
                                .into_iter()
                                .filter(|r| r.status == RunStatus::Queued)
                                .map(|r| r.id)
                                .collect();
                            let parent_items: Vec<TurnItem> =
                                ProjectionStore::list_context_items(conn, parent_id)
                                    .unwrap_or_default()
                                    .into_iter()
                                    .filter(|item| {
                                        turn_item_run_id(item)
                                            .is_none_or(|rid| !queued_run_ids.contains(rid))
                                    })
                                    .collect();
                            crate::side_chat::make_side_chat_context(parent_id, &parent_items)
                        })
                    } else {
                        None
                    };
                    let pending_merge_fork_note = if all_items.iter().any(|item| {
                        matches!(
                            item,
                            TurnItem::SystemNote { message, .. }
                                if message.starts_with(crate::orchestrator::MERGE_FORK_NOTE_PREFIX)
                        )
                    }) {
                        let prior_runs = ProjectionStore::list_runs(conn, thread_id)?;
                        let completed_starts =
                            crate::orchestrator::list_succeeded_start_turn_run_ids(
                                conn, thread_id,
                            )?;
                        crate::orchestrator::find_pending_merge_fork_note(
                            &all_items,
                            &prior_runs,
                            &completed_starts,
                            Some(run_id),
                        )
                    } else {
                        None
                    };
                    (digest, side_chat_context, pending_merge_fork_note, handoff_provider_pair)
                };

                if let Some((from_provider, to_provider)) = handoff_provider_pair
                    && digest.is_some()
                {
                    let note_message = crate::context_handoff::format_provider_switch_note(
                        &from_provider,
                        &to_provider,
                    );
                    let run_id_clone = run_id.clone();
                    let thread_id_clone = thread_id.clone();
                    let _ = orchestrator.event_sink().write_internal_with(|tx| {
                        let Some(mut thread_shell) =
                            ProjectionStore::get_thread_shell(tx, &thread_id_clone)?
                        else {
                            return Ok(InternalWrite::default());
                        };
                        if thread_shell.archived_at.is_some()
                            || thread_shell.active_run_id.as_ref() != Some(&run_id_clone)
                        {
                            return Ok(InternalWrite::default());
                        }
                        let existing_items =
                            ProjectionStore::list_context_items(tx, &thread_id_clone)?;
                        let already_recorded = existing_items.iter().any(|item| {
                            matches!(
                                item,
                                TurnItem::SystemNote { run_id: note_run_id, message, .. }
                                    if note_run_id.as_ref() == Some(&run_id_clone)
                                        && crate::context_handoff::is_provider_switch_note(message)
                            )
                        });
                        if already_recorded {
                            return Ok(InternalWrite::default());
                        }
                        let now = IsoDateTime::now();
                        let note = TurnItem::SystemNote {
                            id: TurnItemId::generate(),
                            thread_id: thread_id_clone.clone(),
                            run_id: Some(run_id_clone),
                            message: note_message,
                            level: SystemNoteLevel::Info,
                            created_at: now.clone(),
                        };
                        ProjectionStore::upsert_turn_item(tx, &note)?;
                        thread_shell.item_count =
                            ProjectionStore::count_turn_items(tx, &thread_id_clone)?;
                        thread_shell.updated_at = now;
                        ProjectionStore::upsert_thread(tx, &thread_shell)?;
                        Ok(InternalWrite {
                            events: vec![
                                PendingEvent {
                                    aggregate_kind: AggregateKind::Thread,
                                    stream_id: thread_id_clone.to_string(),
                                    event: OrchestrationEvent::TurnItemUpserted { item: note },
                                },
                                PendingEvent {
                                    aggregate_kind: AggregateKind::Thread,
                                    stream_id: thread_id_clone.to_string(),
                                    event: OrchestrationEvent::ThreadUpdated {
                                        thread: thread_shell,
                                    },
                                },
                            ],
                            ..Default::default()
                        })
                    });
                }

                let mut sections: Vec<String> = Vec::new();
                let mut has_labeled_context = false;
                let mut injected_topic_revision: Option<u64> = None;
                let observed_compaction_gen = acquisition.observed_compaction_generation;
                if let Some((ref context, delegated_run)) = delegation_context {
                    // Every delegated run carries its task's context. A later run in the same
                    // Worker thread re-sends it only when a new native session lost it.
                    let fresh_session = !acquisition.reused_existing
                        && matches!(
                            acquisition.open_disposition,
                            Some(
                                cgear_contracts::SessionOpenDisposition::Created
                                    | cgear_contracts::SessionOpenDisposition::Unconfirmed
                            )
                        );
                    if delegated_run || fresh_session {
                        sections.push(crate::delegation_context::render(context, !delegated_run));
                        has_labeled_context = true;
                    }
                }
                if let Some((topic_rev, ref assembled)) = assembled_lead_prompt {
                    let should_inject_l2 = should_inject_topic_l2(
                        acquisition.adapter.capabilities().emits_compaction_signal,
                        acquisition.reused_existing,
                        acquisition.open_disposition,
                        acquisition.observed_compaction_generation,
                        acquisition.last_injected_compaction_generation,
                        acquisition.turns_since_last_l2_inject,
                        pending_compaction_note.is_some(),
                        acquisition.last_injected_topic_revision,
                        topic_rev,
                    );
                    if should_inject_l2 {
                        sections.push(assembled.authoritative_snapshot.clone());
                        has_labeled_context = true;
                        injected_topic_revision = Some(topic_rev);
                    }
                }
                if let Some(context) = side_chat_context {
                    sections.push(context);
                }
                // When a Topic Lead opens a fresh session (rollover, lead_mode toggle, cwd/provider
                // change, or restart fallback), inject structured handoff context (<identifiers> +
                // bounded recent turns + omitted itemId pointers) whenever prior turns exist.
                let rollover_handoff = if assembled_lead_prompt.is_some()
                    && !acquisition.reused_existing
                    && !matches!(
                        acquisition.open_disposition,
                        Some(cgear_contracts::SessionOpenDisposition::Resumed)
                    )
                {
                    let (prior_items, delegated_tasks) = orchestrator.with_read_transaction(|conn| {
                        // Bounded SQLite read of the latest 80 non-rewound items (chronological).
                        let mut stmt = conn.prepare_cached(
                            "SELECT i.payload_json FROM turn_items i
                             LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
                             WHERE i.thread_id = ?1 AND b.rewound_to IS NULL
                             ORDER BY i.ordinal DESC
                             LIMIT 80",
                        )?;
                        let mut items: Vec<cgear_contracts::TurnItem> = stmt
                            .query_map([thread_id.as_str()], |row| row.get::<_, String>(0))?
                            .filter_map(|r| r.ok())
                            .filter_map(|s| serde_json::from_str::<cgear_contracts::TurnItem>(&s).ok())
                            .filter(|item| match item {
                                cgear_contracts::TurnItem::UserMessage { run_id: rid, .. }
                                | cgear_contracts::TurnItem::AssistantMessage {
                                    run_id: rid, ..
                                } => rid.as_ref() != Some(run_id),
                                _ => true,
                            })
                            .collect();
                        items.reverse();
                        // Bounded read of non-terminal / unacknowledged delegated tasks only.
                        let tasks = ProjectionStore::list_delegated_tasks(conn, thread_id)?
                            .into_iter()
                            .filter(|t| {
                                !matches!(
                                    t.work_state,
                                    cgear_contracts::DelegatedTaskWorkState::Completed
                                        | cgear_contracts::DelegatedTaskWorkState::Cancelled
                                ) || matches!(
                                    t.status,
                                    cgear_contracts::RunStatus::Queued
                                        | cgear_contracts::RunStatus::Running
                                )
                            })
                            .take(50)
                            .collect::<Vec<_>>();
                        Ok((items, tasks))
                    })?;
                    let built = crate::rollover_handoff::build_rollover_handoff_context(
                        &prior_items,
                        &delegated_tasks,
                        crate::rollover_handoff::MAX_ROLLOVER_HANDOFF_BYTES,
                    );
                    if built.is_empty() { None } else { Some(built) }
                } else {
                    None
                };
                if let Some(handoff) = rollover_handoff {
                    sections.push(handoff);
                    has_labeled_context = true;
                } else if let Some(digest) = digest {
                    let header = if acquisition.is_provider_switch {
                        "[Context handoff from previous provider session]"
                    } else if is_fork_first_turn {
                        "[Forked conversation history]"
                    } else {
                        "[Conversation from previous environment]"
                    };
                    sections.push(format!("{header}\n{digest}"));
                    has_labeled_context = true;
                }
                if let Some(compaction_note) = pending_compaction_note {
                    sections.push(format!(
                        "[Context summary from previous compaction]\n{compaction_note}"
                    ));
                    has_labeled_context = true;
                }
                if let Some(merge_note) = pending_merge_fork_note {
                    sections.push(format!(
                        "[Context handoff from merged fork]\n{merge_note}"
                    ));
                    has_labeled_context = true;
                }
                let output_note = run
                    .output_schema
                    .as_ref()
                    .map(crate::run_output::output_instructions);
                let effective_prompt = if sections.is_empty() && output_note.is_none() {
                    expanded_prompt
                } else {
                    if has_labeled_context {
                        let request_header = if is_fork_first_turn && !acquisition.is_provider_switch {
                            "[New request]"
                        } else {
                            "[Current request]"
                        };
                        sections.push(format!("{request_header}\n{expanded_prompt}"));
                    } else {
                        sections.push(expanded_prompt);
                    }
                    if let Some(note) = output_note {
                        sections.push(note);
                    }
                    sections.join("\n\n")
                };

                // Re-check thread, run, Topic pause, lead_mode, and enforcement state after async
                // session startup so a delete, archive, interrupt, pause, lead_mode switch, or
                // strict_enforcement toggle arriving before start_turn cannot be bypassed.
                let (thread_open, run_active, paused_auto_run, strict_violation) = {
                    let db = orchestrator.db().lock().expect("database mutex poisoned");
                    let conn = db.connection();
                    let thread = ProjectionStore::get_thread_shell(conn, thread_id)?;
                    let thread_open = thread.as_ref().is_some_and(|t| t.archived_at.is_none());
                    let run_active = thread.as_ref().and_then(|t| t.active_run_id.as_ref())
                        == Some(run_id)
                        && ProjectionStore::get_run(conn, run_id)?
                            .is_some_and(|r| &r.thread_id == thread_id && r.status.is_active());
                    let paused_auto_run = if thread_open
                        && run_active
                        && run.created_by == cgear_contracts::Actor::Agent
                    {
                        let lead_paused =
                            ProjectionStore::get_topic_by_lead_thread_id(conn, thread_id)?
                                .is_some_and(|t| t.automation_paused);
                        let parent_paused = thread
                            .as_ref()
                            .filter(|t| !t.side_chat)
                            .and_then(|t| t.lineage.parent_thread_id.as_ref())
                            .map(|pid| ProjectionStore::get_topic_by_lead_thread_id(conn, pid))
                            .transpose()?
                            .flatten()
                            .is_some_and(|t| t.automation_paused);
                        let attached_paused = thread
                            .as_ref()
                            .and_then(|t| t.attached_topic_id.as_ref())
                            .map(|tid| ProjectionStore::get_topic_shell(conn, tid))
                            .transpose()?
                            .flatten()
                            .is_some_and(|t| t.automation_paused);
                        lead_paused || parent_paused || attached_paused
                    } else {
                        false
                    };
                    let strict_violation = if thread_open && run_active && !paused_auto_run {
                        if let Some(latest_topic) =
                            ProjectionStore::get_topic_by_lead_thread_id(conn, thread_id)?
                        {
                            if let Some(expected_mode) = requested_lead_mode
                                && latest_topic.lead_mode != expected_mode
                            {
                                Some(format!(
                                    "Topic `{}` lead mode changed from {} to {} while opening session",
                                    latest_topic.title,
                                    expected_mode.as_str(),
                                    latest_topic.lead_mode.as_str()
                                ))
                            } else if latest_topic.lead_mode
                                == cgear_contracts::TopicLeadMode::ReadOnly
                            {
                                let level = acquisition.adapter.capabilities().lead_enforcement;
                                if level == cgear_contracts::LeadEnforcementLevel::Unsupported {
                                    Some(format!(
                                        "Provider `{}` does not support Topic Lead coordination mode",
                                        run.provider_instance_id
                                    ))
                                } else if latest_topic.strict_enforcement
                                    && level != cgear_contracts::LeadEnforcementLevel::Enforced
                                {
                                    Some(format!(
                                        "Topic `{}` requires strict Lead enforcement, but provider `{}` only supports {:?} mode",
                                        latest_topic.title, run.provider_instance_id, level
                                    ))
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    if thread_open && run_active && !paused_auto_run && strict_violation.is_none() {
                        conn.execute(
                            "INSERT INTO provider_turn_bindings(run_id, session_id) VALUES (?1, ?2)
                             ON CONFLICT(run_id) DO NOTHING",
                            params![run_id.as_str(), acquisition.session_id.as_str()],
                        )?;
                    }
                    (thread_open, run_active, paused_auto_run, strict_violation)
                };
                if let Some(reason) = strict_violation {
                    let _ = session_manager
                        .close_session(thread_id, &acquisition.session_id)
                        .await;
                    anyhow::bail!("{reason}");
                }
                if !thread_open {
                    let _ = session_manager
                        .close_session(thread_id, &acquisition.session_id)
                        .await;
                    return Ok::<_, anyhow::Error>(EffectOutcome::StartSkipped);
                }
                if paused_auto_run {
                    if orchestrator
                        .requeue_paused_auto_run(thread_id, run_id)
                        .await?
                    {
                        return Ok::<_, anyhow::Error>(EffectOutcome::StartSkipped);
                    }
                    // Topic was resumed before requeue acquired command_lock: re-verify run
                    // eligibility and record provider_turn_bindings before starting the turn.
                    let still_eligible = {
                        let db = orchestrator.db().lock().expect("database mutex poisoned");
                        let conn = db.connection();
                        let thread = ProjectionStore::get_thread_shell(conn, thread_id)?;
                        let open = thread.as_ref().is_some_and(|t| t.archived_at.is_none());
                        let active = thread.as_ref().and_then(|t| t.active_run_id.as_ref())
                            == Some(run_id)
                            && ProjectionStore::get_run(conn, run_id)?
                                .is_some_and(|r| &r.thread_id == thread_id && r.status.is_active());
                        if open && active {
                            conn.execute(
                                "INSERT INTO provider_turn_bindings(run_id, session_id) VALUES (?1, ?2)
                                 ON CONFLICT(run_id) DO NOTHING",
                                params![run_id.as_str(), acquisition.session_id.as_str()],
                            )?;
                        }
                        open && active
                    };
                    if !still_eligible {
                        return Ok::<_, anyhow::Error>(EffectOutcome::StartSkipped);
                    }
                }
                if !run_active {
                    return Ok::<_, anyhow::Error>(EffectOutcome::StartSkipped);
                }

                let session_id_for_mark = acquisition.session_id.clone();
                if let Some(topic_rev) = injected_topic_revision {
                    session_manager
                        .record_pending_topic_snapshot_injection(
                            thread_id,
                            &session_id_for_mark,
                            run_id,
                            topic_rev,
                            observed_compaction_gen,
                        )
                        .await;
                }
                let start_input = ProviderStartTurnInput {
                    session_id: acquisition.session_id,
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                    model_selection: run.model_selection.clone(),
                    runtime_policy: policy,
                    message: ProviderTurnMessage {
                        text: effective_prompt,
                        sender_thread_id,
                        created_by: run.created_by,
                        creation_source: run.creation_source,
                    },
                    attachments,
                };
                if let Err(err) = acquisition.adapter.start_turn(start_input).await {
                    if injected_topic_revision.is_some() {
                        session_manager
                            .clear_pending_topic_snapshot_injection(
                                thread_id,
                                &session_id_for_mark,
                                run_id,
                            )
                            .await;
                    }
                    return Err(err.into());
                }
                if let Some(cgear_contracts::DelegatedNotification::DelegatedTask { task_ids, .. }) = notification {
                    return Ok(EffectOutcome::CompletionAccepted(run_id.clone(), task_ids));
                }
                Ok::<_, anyhow::Error>(EffectOutcome::Completed)
            }
            .await;

            if let Err(err) = start_result {
                if delegated_wake && orchestrator.hold_unstarted_completion(
                    &stored.effect_id, thread_id, run_id, &err.to_string(),
                ).await? {
                    return Ok(EffectOutcome::AlreadySettled);
                }
                let still_eligible = orchestrator.with_read_transaction(|conn| {
                    let thread_open = ProjectionStore::get_thread_shell(conn, thread_id)
                        .ok()
                        .flatten()
                        .is_some_and(|t| t.archived_at.is_none());
                    let run_active = ProjectionStore::get_run(conn, run_id)
                        .ok()
                        .flatten()
                        .is_some_and(|r| !r.status.is_terminal());
                    Ok(thread_open && run_active)
                })?;
                if !still_eligible {
                    return Ok(EffectOutcome::StartSkipped);
                }
                let _ = orchestrator
                    .ingest_provider_event(ProviderEvent::TurnFailed {
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                        native_turn_id: None,
                        message: err.to_string(),
                        code: Some("turn_start_failed".to_owned()),
                        retryable: false,
                        failed_at: IsoDateTime::now(),
                    })
                    .await;
                return Err(err);
            }
            start_result
        }
        OutboxEffect::SteerTurn {
            thread_id,
            run_id,
            item_id,
            session_id: expected_session,
        } => {
            // A steer can come from a different actor than the run it interrupts.
            let item = orchestrator.with_read_connection(|conn| {
                ProjectionStore::get_turn_item_for_thread(conn, thread_id, item_id)
            })?;
            let Some(TurnItem::UserMessage {
                run_id: Some(owner), text, sender_thread_id, created_by, creation_source, notification, ..
            }) = item else {
                anyhow::bail!("steer input {item_id} missing on thread {thread_id}");
            };
            anyhow::ensure!(&owner == run_id, "steer input {item_id} belongs to another run");
            let is_still_active_run = orchestrator.with_read_connection(|conn| {
                Ok(ProjectionStore::get_thread_shell(conn, thread_id)?
                    .and_then(|t| t.active_run_id)
                    .as_ref()
                    == Some(run_id))
            })?;
            let steer_result = if !is_still_active_run {
                Err(anyhow::anyhow!(
                    "target run {run_id} is no longer the active running turn"
                ))
            } else {
                match session_manager.get_active(thread_id).await {
                    None => Err(anyhow::anyhow!("no active session for thread {thread_id}")),
                    Some((session_id, adapter)) => {
                        if &session_id != expected_session {
                            Err(anyhow::anyhow!("steer session changed for thread {thread_id}"))
                        } else if !adapter.capabilities().turns.supports_active_steering {
                            Err(anyhow::anyhow!(
                                "provider adapter for thread {thread_id} does not support active steering"
                            ))
                        } else {
                            adapter
                                .steer_turn(ProviderSteerTurnInput {
                                    session_id,
                                    thread_id: thread_id.clone(),
                                    run_id: run_id.clone(),
                                    message: ProviderTurnMessage {
                                        text: text.clone(),
                                        sender_thread_id: sender_thread_id.clone(),
                                        created_by,
                                        creation_source,
                                    },
                                })
                                .await
                                .map_err(Into::into)
                        }
                    }
                }
            };
            if let Err(err) = steer_result {
                let (is_topic_worker_agent_steer, fallback_max_mode, fallback_grant) =
                    orchestrator.with_read_transaction(|conn| {
                    let thread = ProjectionStore::get_thread_shell(conn, thread_id)?;
                    let target_run = ProjectionStore::get_run(conn, run_id)?;
                    let is_topic_worker = thread
                        .as_ref()
                        .filter(|t| !t.side_chat)
                        .and_then(|t| t.lineage.parent_thread_id.as_ref())
                        .and_then(|pid| {
                            ProjectionStore::get_topic_by_lead_thread_id(conn, pid)
                                .ok()
                                .flatten()
                        })
                        .is_some();
                    let grant = target_run.as_ref().and_then(|r| r.delegation_grant.clone());
                    let max_mode = grant
                        .as_ref()
                        .map(|g| g.runtime_ceiling)
                        .or_else(|| target_run.as_ref().map(|r| r.runtime_mode))
                        .or_else(|| thread.as_ref().map(|t| t.runtime_mode))
                        .unwrap_or(RuntimeMode::ApprovalRequired);
                    Ok((is_topic_worker && created_by == Actor::Agent, max_mode, grant))
                })?;
                if is_topic_worker_agent_steer {
                    warn!(
                        thread_id = %thread_id,
                        run_id = %run_id,
                        error = %err,
                        "lightweight steer to Topic Worker failed; refusing to fall back to untracked plain Run"
                    );
                    return Ok(EffectOutcome::Completed);
                }
                warn!(
                    thread_id = %thread_id,
                    run_id = %run_id,
                    error = %err,
                    "steer failed or unsupported; falling back to queued follow-up turn with preserved delegation grant"
                );
                let receipt = orchestrator
                    .dispatch_steer_fallback(
                        OrchestrationCommand::RunSendMessage {
                            command_id: cgear_contracts::CommandId::new(format!(
                                "steer-fallback:{item_id}"
                            )),
                            thread_id: thread_id.clone(),
                            run_id: RunId::generate(),
                            text,
                            created_by,
                            creation_source: CreationSource::Server,
                            sender_thread_id,
                            model_selection: None,
                            queue_if_running: true,
                            fresh_context: false,
                            restart_active: false,
                            attachments: Vec::new(),
                            output_schema: None,
                        },
                        fallback_max_mode,
                        fallback_grant,
                        notification,
                        run_id,
                    )
                    .await?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    anyhow::bail!(
                        "steer fallback enqueue failed: {}",
                        receipt.error.unwrap_or_else(|| "rejected".to_owned())
                    );
                }
            } else if let Some(cgear_contracts::DelegatedNotification::DelegatedTask { task_ids, .. }) = notification {
                return Ok(EffectOutcome::CompletionAccepted(run_id.clone(), task_ids));
            }
            Ok(EffectOutcome::Completed)
        }
        OutboxEffect::InterruptTurn {
            thread_id, run_id, ..
        } => {
            let Some((session_id, adapter)) = session_manager.get_active(thread_id).await else {
                // Session already closed; treat as interrupted.
                return Ok(EffectOutcome::Completed);
            };
            let interrupt_res = tokio::time::timeout(
                INTERRUPT_TIMEOUT,
                adapter.interrupt_turn(ProviderInterruptTurnInput {
                    session_id: session_id.clone(),
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                }),
            )
            .await;
            match interrupt_res {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    warn!(
                        thread_id = %thread_id,
                        run_id = %run_id,
                        session_id = %session_id,
                        error = %err,
                        "interrupt_turn failed; force-closing provider session"
                    );
                    let _ = session_manager.close_session(thread_id, &session_id).await;
                }
                Err(_elapsed) => {
                    warn!(
                        thread_id = %thread_id,
                        run_id = %run_id,
                        session_id = %session_id,
                        timeout_secs = INTERRUPT_TIMEOUT.as_secs(),
                        "interrupt_turn timed out; force-closing provider session"
                    );
                    let _ = session_manager.close_session(thread_id, &session_id).await;
                }
            }
            Ok(EffectOutcome::Completed)
        }
        OutboxEffect::RespondRuntimeRequest {
            session_id,
            thread_id,
            request_id,
            decision,
            feedback,
            answers,
        } => {
            // Always consume and discard any in-memory secret answers upfront so a missing
            // or replaced session never leaves plaintext retained in memory.
            let live_secret_answers = orchestrator.take_secret_answers(request_id);
            let failure = match session_manager.get_active(thread_id).await {
                None => Some((
                    format!(
                        "no active provider session for thread {thread_id}; response to runtime request {request_id} was not delivered"
                    ),
                    false,
                    false,
                )),
                Some((active_session_id, _)) if active_session_id != *session_id => Some((
                    format!(
                        "active provider session {active_session_id} no longer matches expected session {session_id}; response to runtime request {request_id} was not delivered"
                    ),
                    false,
                    false,
                )),
                Some((active_session_id, adapter)) => {
                    let (native_request_id, missing_secret) =
                        orchestrator.with_read_connection(|conn| {
                            let req = ProjectionStore::get_runtime_request(conn, request_id)?;
                            let missing = live_secret_answers.is_none()
                                && req.as_ref().is_some_and(|r| {
                                    let secret_ids: Vec<&str> = r
                                        .questions
                                        .iter()
                                        .filter(|q| q.is_secret == Some(true))
                                        .map(|q| q.id.as_str())
                                        .collect();
                                    if secret_ids.is_empty() {
                                        return false;
                                    }
                                    answers.as_ref().is_some_and(|persisted| match persisted.as_object() {
                                        Some(map) => secret_ids.iter().any(|id| map.contains_key(*id)),
                                        None => true,
                                    })
                                });
                            Ok((req.and_then(|r| r.native_request_id), missing))
                        })?;
                    if missing_secret {
                        Some((
                            format!(
                                "in-memory secret answer for runtime request {request_id} expired or is unavailable; re-enter your secret answer to respond"
                            ),
                            true,
                            true,
                        ))
                    } else {
                        let live_answers = live_secret_answers.or_else(|| answers.clone());
                        match adapter
                            .respond_to_request(ProviderRespondRequestInput {
                                session_id: active_session_id,
                                request_id: request_id.clone(),
                                native_request_id,
                                decision: *decision,
                                feedback: feedback.clone(),
                                answers: live_answers,
                            })
                            .await
                        {
                            Ok(()) => None,
                            Err(err) => {
                                let can_retry = match &err {
                                    cgear_contracts::ProviderAdapterError::SessionClosed(_) => false,
                                    cgear_contracts::ProviderAdapterError::RequestResponseFailed(
                                        detail,
                                    ) => {
                                        let lower = detail.to_ascii_lowercase();
                                        !lower.contains("no pending")
                                            && !lower.contains("unsupported")
                                            && !lower.contains("not found")
                                            && !lower.contains("already resolved")
                                            && !lower.contains("session closed")
                                    }
                                    _ => true,
                                };
                                let has_active_session = session_manager
                                    .get_active(thread_id)
                                    .await
                                    .is_some_and(|(sid, _)| sid == *session_id);
                                Some((
                                    format!(
                                        "provider rejected response for runtime request {request_id}: {err}"
                                    ),
                                    can_retry,
                                    has_active_session,
                                ))
                            }
                        }
                    }
                }
            };
            if let Some((msg, can_retry, has_active_session)) = failure {
                if let Err(record_err) = orchestrator
                    .record_runtime_request_delivery_failure(
                        thread_id,
                        request_id,
                        Some(session_id),
                        *decision,
                        feedback.as_deref(),
                        answers.as_ref(),
                        &msg,
                        can_retry,
                        has_active_session,
                    )
                    .await
                {
                    warn!(
                        thread_id = %thread_id,
                        request_id = %request_id,
                        error = %record_err,
                        "failed to record runtime request delivery failure"
                    );
                }
                return Err(anyhow::anyhow!(msg));
            }
            Ok(EffectOutcome::Completed)
        }
        OutboxEffect::CloseSession {
            session_id,
            thread_id,
        } => session_manager.close_session(thread_id, session_id).await.map(|_| EffectOutcome::Completed),
        OutboxEffect::ForceStopSession {
            session_id,
            thread_id,
        } => session_manager
            .force_stop_session(thread_id, session_id)
            .await
            .map(|_| EffectOutcome::Completed),
        OutboxEffect::DeliverDelegatedResult {
            parent_thread_id,
            task_id,
            ..
        } => {
            const MAX_SNAPSHOT_CAPTURE_DEFERRALS: u32 = 20;
            let pending_snapshot_capture = orchestrator.with_read_transaction(|conn| {
                Ok(match ProjectionStore::get_delegated_task(conn, task_id)? {
                    Some(task) => match task.child_run_id.as_ref() {
                        Some(child_run_id) => {
                            let child_is_layerfs =
                                ProjectionStore::get_thread_shell(conn, &task.child_thread_id)?
                                    .and_then(|t| t.workspace)
                                    .is_some_and(|w| {
                                        w.backend == cgear_contracts::WorkspaceBackendKind::Layerfs
                                    });
                            child_is_layerfs
                                && ProjectionStore::is_run_layerfs_capture_pending(
                                    conn,
                                    &task.child_thread_id,
                                    child_run_id,
                                )?
                        }
                        None => false,
                    },
                    None => false,
                })
            })?;
            if pending_snapshot_capture && stored.attempt_count < MAX_SNAPSHOT_CAPTURE_DEFERRALS {
                let next = (chrono::Utc::now() + chrono::Duration::milliseconds(150))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<()> {
                    tx.execute(
                        "UPDATE effect_outbox SET status = 'pending', available_at = ?1,
                         updated_at = ?2, lease_owner = NULL, lease_expires_at = NULL
                         WHERE effect_id = ?3 AND status = 'running' AND attempt_count = ?4",
                        params![next, IsoDateTime::now().as_str(), stored.effect_id, stored.attempt_count],
                    )?;
                    Ok(())
                })?;
                return Ok(EffectOutcome::AlreadySettled);
            }
            let steerable_session_id = session_manager
                .get_active(parent_thread_id)
                .await
                .and_then(|(sid, adapter)| {
                    adapter
                        .capabilities()
                        .turns
                        .supports_active_steering
                        .then_some(sid)
                });
            let outcome = orchestrator
                .deliver_delegated_result(
                    parent_thread_id,
                    task_id,
                    steerable_session_id.as_ref(),
                )
                .await?;
            if outcome == crate::orchestrator::DelegatedResultDeliveryOutcome::Deferred {
                // Only transient handoff locks qualify. No provider was called.
                let delay_ms = 250_i64 << stored.attempt_count.saturating_sub(1).min(7);
                let next = (chrono::Utc::now() + chrono::Duration::milliseconds(delay_ms))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<()> {
                    tx.execute(
                        "UPDATE effect_outbox SET status = 'pending', available_at = ?1,
                         updated_at = ?2, lease_owner = NULL, lease_expires_at = NULL
                         WHERE effect_id = ?3 AND status = 'running' AND attempt_count = ?4",
                        params![next, IsoDateTime::now().as_str(), stored.effect_id, stored.attempt_count],
                    )?;
                    Ok(())
                })?;
                return Ok(EffectOutcome::AlreadySettled);
            }
            Ok(EffectOutcome::Completed)
        }
        OutboxEffect::NotifyDelegatedQuestion {
            parent_thread_id,
            task_id,
            request_id,
        } => {
            let claimed = {
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<_> {
                    ProjectionStore::claim_notification_for_source(
                        tx,
                        parent_thread_id,
                        "delegated_question",
                        request_id.as_str(),
                    )
                })?
            };
            let Some(entry) = claimed else {
                return Ok(EffectOutcome::Completed);
            };

            let (request, task) = orchestrator.with_read_transaction(|conn| {
                Ok((
                    ProjectionStore::get_runtime_request(conn, request_id)?,
                    ProjectionStore::get_delegated_task(conn, task_id)?,
                ))
            })?;

            if let Some(req) = request.filter(|r| r.status == RequestStatus::Pending)
                && task.as_ref().is_none_or(|t| !t.status.is_terminal())
            {
                let wake_text = format_delegated_question_wake(&req, task.as_ref(), task_id);
                let sender_thread_id = task
                    .as_ref()
                    .map(|t| t.child_thread_id.clone())
                    .or_else(|| Some(req.thread_id.clone()));
                let notification = Some(cgear_contracts::DelegatedNotification::DelegatedQuestion {
                    title: task.as_ref().map(|t| t.title.clone()).unwrap_or_default(),
                    task_id: task_id.clone(),
                    request_id: request_id.clone(),
                    request_kind: req.kind,
                });
                let receipt = orchestrator
                    .dispatch_worker_message(OrchestrationCommand::RunSendMessage {
                        command_id: cgear_contracts::CommandId::new(format!(
                            "message:delegated-task-question:{parent_thread_id}:{request_id}"
                        )),
                        thread_id: parent_thread_id.clone(),
                        run_id: RunId::generate(),
                        text: wake_text,
                        created_by: Actor::Agent,
                        creation_source: CreationSource::Server,
                        sender_thread_id,
                        model_selection: None,
                        queue_if_running: true,
                        fresh_context: false,
                        restart_active: false,
                        attachments: Vec::new(),
                        output_schema: None,
                    }, notification)
                    .await?;
                anyhow::ensure!(receipt.status == CommandReceiptStatus::Accepted,
                    "delegated question enqueue rejected for {request_id}");
            }

            let now = IsoDateTime::now();
            let mut db = orchestrator.db().lock().expect("database mutex poisoned");
            db.transaction(|tx| -> Result<()> {
                ProjectionStore::mark_notification_delivered(tx, &entry.id, &now)
            })?;
            Ok(EffectOutcome::Completed)
        }
        OutboxEffect::CaptureCheckpoint { thread_id, run_id } => {
            let Some(engine) = registry
                .checkpoint_engine()
                .or_else(|| orchestrator.checkpoint_engine())
            else {
                debug!(
                    thread_id = %thread_id,
                    run_id = %run_id,
                    "captureCheckpoint skipped; no CheckpointEngine registered"
                );
                orchestrator
                    .record_delegated_evidence(
                        run_id,
                        EvidenceLookup::Unavailable("no checkpoint engine is configured".to_owned()),
                    )
                    .await?;
                return Ok(EffectOutcome::Completed);
            };

            let checkpoint_input = orchestrator.with_read_transaction(|conn| {
                let Some(thread) = ProjectionStore::get_thread_shell(conn, thread_id)? else {
                    return Ok(None);
                };
                let project = match thread.project_id.as_ref() {
                    Some(pid) => ProjectionStore::get_project_shell(conn, pid)?,
                    None => None,
                };
                let existing = ProjectionStore::list_checkpoints(conn, thread_id)?
                    .into_iter()
                    .rev()
                    .find(|cp| cp.run_id == *run_id);
                let existing_layerfs_commit = match existing.as_ref() {
                    Some(cp) => ProjectionStore::get_checkpoint_layerfs_commit(conn, &cp.id)?,
                    None => None,
                };
                let root_path = thread
                    .workspace
                    .as_ref()
                    .map(|ws| ws.root_path.clone())
                    .filter(|p| !p.trim().is_empty())
                    .or_else(|| project.map(|p| p.workspace_root));
                let layerfs_commit_target = match thread.workspace.as_ref() {
                    Some(ws) if ws.backend == cgear_contracts::WorkspaceBackendKind::Layerfs => {
                        let caller = ProjectionStore::layerfs_caller_for_thread(conn, &thread)
                            .unwrap_or_else(|_| format!("thread:{}", thread_id.as_str()));
                        Some((ws.clone(), caller))
                    }
                    _ => None,
                };
                Ok(Some((existing, existing_layerfs_commit, root_path, layerfs_commit_target)))
            })?;
            let Some((existing_cp, existing_layerfs_commit, root_path, layerfs_commit_target)) = checkpoint_input else {
                return Ok(EffectOutcome::Completed);
            };

            if let Some(cp) = existing_cp
                .as_ref()
                .filter(|cp| cp.status == CheckpointStatus::Captured)
            {
                // A retry after capture still owes the evidence check and/or paired LayerFS commit.
                if let (Some(root), Some(tree_sha)) = (root_path.as_deref(), cp.tree_sha.clone()) {
                    record_checkpoint_evidence(orchestrator, engine.as_ref(), root, &cp.git_ref, tree_sha, run_id)
                        .await?;
                }
                if existing_layerfs_commit.is_none()
                    && let Some((ws, caller)) = layerfs_commit_target
                {
                    return commit_layerfs_checkpoint(
                        orchestrator,
                        stored,
                        &cp.id,
                        thread_id,
                        run_id,
                        &ws,
                        &caller,
                    )
                    .await;
                }
                return Ok(EffectOutcome::Completed);
            }

            let mut checkpoint = existing_cp.unwrap_or_else(|| CheckpointRecord {
                id: format!("cp_{run_id}"),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                git_ref: String::new(),
                tree_sha: None,
                layerfs_commit_id: None,
                status: CheckpointStatus::Pending,
                error: None,
                created_at: IsoDateTime::now(),
            });

            let Some(root_path) = root_path else {
                checkpoint.status = CheckpointStatus::Failed;
                checkpoint.error = Some("no workspace root path available for checkpoint".to_owned());
                {
                    let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                    db.transaction(|tx| -> Result<()> {
                        ProjectionStore::upsert_checkpoint(tx, &checkpoint)
                    })?;
                }
                orchestrator
                    .record_delegated_evidence(
                        run_id,
                        EvidenceLookup::Unavailable("the workspace has no root path".to_owned()),
                    )
                    .await?;
                anyhow::bail!("no workspace root path available for checkpoint");
            };

            match engine.capture(&root_path, thread_id, run_id).await {
                Ok((git_ref, tree_sha)) => {
                    checkpoint.git_ref = git_ref.clone();
                    checkpoint.tree_sha = Some(tree_sha.clone());
                    checkpoint.status = CheckpointStatus::Captured;
                    checkpoint.error = None;
                    {
                        let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                        db.transaction(|tx| -> Result<()> {
                            ProjectionStore::upsert_checkpoint(tx, &checkpoint)
                        })?;
                    }
                    record_checkpoint_evidence(orchestrator, engine.as_ref(), &root_path, &git_ref, tree_sha, run_id)
                        .await?;
                    if existing_layerfs_commit.is_none()
                        && let Some((ws, caller)) = layerfs_commit_target
                    {
                        return commit_layerfs_checkpoint(
                            orchestrator,
                            stored,
                            &checkpoint.id,
                            thread_id,
                            run_id,
                            &ws,
                            &caller,
                        )
                        .await;
                    }
                    Ok(EffectOutcome::Completed)
                }
                Err(err) => {
                    checkpoint.status = CheckpointStatus::Failed;
                    checkpoint.error = Some(err.to_string());
                    {
                        let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                        db.transaction(|tx| -> Result<()> {
                            ProjectionStore::upsert_checkpoint(tx, &checkpoint)
                        })?;
                    }
                    orchestrator
                        .record_delegated_evidence(
                            run_id,
                            EvidenceLookup::Unavailable(format!("checkpoint capture failed: {err:#}")),
                        )
                        .await?;
                    Err(err)
                }
            }
        }
    }
}

// LayerFS 2.0.2 commits even gitignored files. Keep each mount's Cargo cache
// outside its snapshot and use the writable temp area for sandboxed runs.
fn layerfs_cargo_target_dir(root: &str, mode: RuntimeMode) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};

    let key = hex::encode(&Sha256::digest(root)[..16]);
    if mode == RuntimeMode::FullAccess {
        std::path::Path::new(root)
            .with_file_name(".cargo-targets")
            .join(key)
    } else {
        std::env::temp_dir().join(format!("cgear-cargo-{key}"))
    }
}

const LAYERFS_CHECKPOINT_MAX_ATTEMPTS: u32 = 4;

fn is_transient_layerfs_commit_error(err: &cgear_contracts::WorkspaceBackendError) -> bool {
    matches!(
        err,
        cgear_contracts::WorkspaceBackendError::MountUnavailable { .. }
            | cgear_contracts::WorkspaceBackendError::Unavailable { .. }
            | cgear_contracts::WorkspaceBackendError::Io(_)
            | cgear_contracts::WorkspaceBackendError::CommandFailed(_)
    )
}

fn is_layerfs_checkpoint_run_superseded(
    conn: &rusqlite::Connection,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> Result<bool> {
    use rusqlite::OptionalExtension;
    let Some(thread) = ProjectionStore::get_thread_shell(conn, thread_id)? else {
        return Ok(true);
    };
    let current_started_at: Option<Option<String>> = conn
        .query_row(
            "SELECT started_at FROM runs WHERE id = ?1 AND thread_id = ?2",
            params![run_id.as_str(), thread_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
    let Some(current_started_at) = current_started_at else {
        return Ok(true);
    };
    let active_other = thread
        .active_run_id
        .as_ref()
        .map(RunId::as_str)
        .filter(|active| *active != run_id.as_str())
        .unwrap_or("");
    let newer_started_run: Option<i64> = match current_started_at.as_deref() {
        Some(started_at) => conn
            .query_row(
                "SELECT 1 FROM runs
                 WHERE thread_id = ?1
                   AND id != ?2
                   AND started_at IS NOT NULL
                   AND (started_at > ?3 OR (?4 != '' AND id = ?4))
                 LIMIT 1",
                params![thread_id.as_str(), run_id.as_str(), started_at, active_other],
                |row| row.get(0),
            )
            .optional()?,
        None => {
            if active_other.is_empty() {
                None
            } else {
                conn.query_row(
                    "SELECT 1 FROM runs
                     WHERE thread_id = ?1
                       AND id = ?2
                       AND started_at IS NOT NULL
                     LIMIT 1",
                    params![thread_id.as_str(), active_other],
                    |row| row.get(0),
                )
                .optional()?
            }
        }
    };
    Ok(newer_started_run.is_some())
}

async fn commit_layerfs_checkpoint(
    orchestrator: &Orchestrator,
    stored: &StoredOutboxEffect,
    checkpoint_id: &str,
    thread_id: &ThreadId,
    run_id: &RunId,
    ws: &cgear_contracts::WorkspaceBinding,
    caller: &str,
) -> Result<EffectOutcome> {
    let Some(backend) = orchestrator.workspace_backend() else {
        return Ok(EffectOutcome::Completed);
    };
    let superseded = orchestrator.with_read_connection(|conn| {
        is_layerfs_checkpoint_run_superseded(conn, thread_id, run_id)
    })?;
    if superseded {
        tracing::warn!(
            thread_id = %thread_id,
            run_id = %run_id,
            checkpoint_id = %checkpoint_id,
            "skipping LayerFS turn-boundary commit because a newer run superseded this checkpoint"
        );
        return Ok(EffectOutcome::Completed);
    }
    let message = format!("cgear: turn {run_id} checkpoint");
    match backend.commit_workspace_state(ws, &message, caller).await {
        Ok(Some(commit_id)) => {
            let expected_handle = ws.layerfs.as_ref().map(|m| m.workspace_handle.clone());
            let mut db = orchestrator.db().lock().expect("database mutex poisoned");
            db.transaction(|tx| -> Result<()> {
                ProjectionStore::record_checkpoint_layerfs_commit(
                    tx,
                    checkpoint_id,
                    thread_id,
                    expected_handle.as_deref(),
                    &commit_id,
                )
            })?;
            Ok(EffectOutcome::Completed)
        }
        Ok(None) => Ok(EffectOutcome::Completed),
        Err(err) => {
            let should_retry = is_transient_layerfs_commit_error(&err)
                && stored.attempt_count < LAYERFS_CHECKPOINT_MAX_ATTEMPTS;
            if should_retry {
                let delay_ms = 250_i64 << stored.attempt_count.saturating_sub(1).min(7);
                let next = (chrono::Utc::now() + chrono::Duration::milliseconds(delay_ms))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                let err_text = err.to_string();
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<()> {
                    tx.execute(
                        "UPDATE effect_outbox SET status = 'pending', available_at = ?1,
                         updated_at = ?2, lease_owner = NULL, lease_expires_at = NULL, last_error = ?3
                         WHERE effect_id = ?4 AND status = 'running' AND attempt_count = ?5",
                        params![
                            next,
                            IsoDateTime::now().as_str(),
                            err_text,
                            stored.effect_id,
                            stored.attempt_count,
                        ],
                    )?;
                    Ok(())
                })?;
                tracing::warn!(
                    thread_id = %thread_id,
                    run_id = %run_id,
                    attempt = stored.attempt_count,
                    delay_ms,
                    error = %err,
                    "transient LayerFS turn-boundary commit failed; scheduled outbox retry without redoing Git capture"
                );
                return Ok(EffectOutcome::AlreadySettled);
            }
            tracing::warn!(
                thread_id = %thread_id,
                run_id = %run_id,
                attempt = stored.attempt_count,
                error = %err,
                "LayerFS turn-boundary commit failed after Git checkpoint capture; giving up on outbox retries"
            );
            Err(anyhow::anyhow!("LayerFS turn-boundary commit failed: {err}"))
        }
    }
}

/// Checks a delegated Worker run's evidence against its captured checkpoint, when owed.
async fn record_checkpoint_evidence(
    orchestrator: &Orchestrator,
    engine: &dyn CheckpointEngine,
    root_path: &str,
    git_ref: &str,
    tree_sha: String,
    run_id: &RunId,
) -> Result<()> {
    let Some((paths, commits)) = orchestrator.delegated_evidence_request(run_id)? else {
        return Ok(());
    };
    let lookup = match engine.inspect_evidence(root_path, git_ref, &paths, &commits).await {
        Ok((paths, commits)) => EvidenceLookup::Checked { revision: tree_sha, paths, commits },
        Err(err) => EvidenceLookup::Unavailable(format!("{err:#}")),
    };
    orchestrator.record_delegated_evidence(run_id, lookup).await
}

fn format_delegated_question_wake(
    req: &RuntimeRequest,
    task: Option<&DelegatedTaskRecord>,
    task_id: &DelegatedTaskId,
) -> String {
    let title = task
        .map(|t| t.title.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty());
    let child_thread_id = task
        .map(|t| t.child_thread_id.as_str())
        .unwrap_or_else(|| req.thread_id.as_str());
    let kind_label = match req.kind {
        cgear_contracts::RuntimeRequestKind::UserInput => "question",
        cgear_contracts::RuntimeRequestKind::Command => "command approval",
        cgear_contracts::RuntimeRequestKind::FileRead => "file read approval",
        cgear_contracts::RuntimeRequestKind::FileChange => "file change approval",
        cgear_contracts::RuntimeRequestKind::McpElicitation => "MCP elicitation",
        cgear_contracts::RuntimeRequestKind::Permission => "permission approval",
    };
    let header = match title {
        Some(t) => format!(
            "Delegated task \"{t}\" (taskId: {task_id}, childThreadId: {child_thread_id}) has a pending {kind_label} (requestId: {}).",
            req.id
        ),
        None => format!(
            "Delegated task {task_id} (childThreadId: {child_thread_id}) has a pending {kind_label} (requestId: {}).",
            req.id
        ),
    };
    let mut details = Vec::new();
    if let Some(prompt) = req.prompt.as_deref().filter(|s| !s.trim().is_empty()) {
        details.push(format!("Prompt: {prompt}"));
    }
    if let Some(reason) = req.reason.as_deref().filter(|s| !s.trim().is_empty()) {
        details.push(format!("Reason: {reason}"));
    }
    if let Some(tool_name) = req.tool_name.as_deref().filter(|s| !s.trim().is_empty()) {
        details.push(format!("Tool: {tool_name}"));
    }
    if !req.questions.is_empty() {
        let qs = req
            .questions
            .iter()
            .map(|q| format!("- [{}] {}: {}", q.id, q.header, q.question))
            .collect::<Vec<_>>()
            .join("\n");
        details.push(format!("Questions:\n{qs}"));
    }
    let body = if details.is_empty() {
        String::new()
    } else {
        format!("\n{}", details.join("\n"))
    };
    if req.kind == cgear_contracts::RuntimeRequestKind::UserInput {
        format!(
            "{header}{body}\nInspect with cgear_pending_request_list {{\"threadId\":\"{child_thread_id}\"}} and answer clarifying questions with cgear_pending_request_respond {{\"threadId\":\"{child_thread_id}\",\"requestId\":\"{}\",\"answers\":{{...}}}} (or `feedback`). If it is no longer pending, it was already answered or cancelled.",
            req.id
        )
    } else {
        format!(
            "{header}{body}\nThis request requires human approval in the UI (agents cannot approve high-risk runtime requests). Inspect with cgear_pending_request_list {{\"threadId\":\"{child_thread_id}\"}}.",
        )
    }
}

fn is_handoff_locked(thread: &cgear_contracts::ThreadShell) -> bool {
    thread.handoff.as_ref().is_some_and(|handoff| {
        matches!(
            handoff.status,
            ThreadHandoffStatus::Offered
                | ThreadHandoffStatus::Transferring
                | ThreadHandoffStatus::Released
        )
    })
}

pub(crate) fn usage_limit_resume_command_id(
    thread_id: &ThreadId,
    failed_run_id: &RunId,
) -> cgear_contracts::CommandId {
    cgear_contracts::CommandId::new(format!("limit-resume:{thread_id}:{failed_run_id}"))
}

pub(crate) fn is_usage_limit_retry_eligible(
    conn: &rusqlite::Connection,
    thread_id: &ThreadId,
    failed_run_id: &RunId,
) -> Result<bool> {
    let command_id = usage_limit_resume_command_id(thread_id, failed_run_id);
    if ProjectionStore::get_command_receipt(conn, &command_id)?.is_some() {
        return Ok(false);
    }
    let Some(thread) = ProjectionStore::get_thread_shell(conn, thread_id)? else {
        return Ok(false);
    };
    if thread.archived_at.is_some()
        || thread.settled_override == Some(cgear_contracts::SettlementOverride::Settled)
        || is_handoff_locked(&thread)
        || thread.queue_held
        || thread.active_run_id.is_some()
        || thread.pending_request_count > 0
        || thread.status != ThreadStatus::Error
        || thread.latest_run_id.as_ref() != Some(failed_run_id)
    {
        return Ok(false);
    }
    if ProjectionStore::count_pending_requests(conn, thread_id)? > 0 {
        return Ok(false);
    }
    let runs = ProjectionStore::list_runs(conn, thread_id)?;
    let Some(failed_run) = runs.iter().find(|r| r.id == *failed_run_id) else {
        return Ok(false);
    };
    if failed_run.thread_id != *thread_id
        || failed_run.status != RunStatus::Failed
        || thread.provider_instance_id != failed_run.provider_instance_id
        || crate::result_reports::is_result_recovery_run(conn, thread_id, failed_run_id)?
        || crate::topic_asks::is_topic_ask_run(conn, thread_id, failed_run_id)?
        || crate::topic_handoffs::is_topic_handoff_or_reply_run(conn, thread_id, failed_run_id)?
    {
        return Ok(false);
    }
    // Never bypass A45: block when any other run is running, queued, or came after
    // the failed run (including manually cancelled queued replacements).
    let blocked_by_other_run = runs.iter().any(|r| {
        if r.id == *failed_run_id {
            return false;
        }
        matches!(r.status, RunStatus::Running | RunStatus::Queued)
            || r.ordinal > failed_run.ordinal
    });
    if blocked_by_other_run {
        return Ok(false);
    }
    if thread.lineage.relationship_to_parent == Some(ThreadRelationship::Subagent)
        && let Some(parent_id) = thread.lineage.parent_thread_id.as_ref()
    {
        let Some(parent) = ProjectionStore::get_thread_shell(conn, parent_id)? else {
            return Ok(false);
        };
        if parent.archived_at.is_some() {
            return Ok(false);
        }
    }
    let delegated_task = match failed_run.delegated_task_id.as_ref() {
        Some(task_id) => ProjectionStore::get_delegated_task(conn, task_id)?,
        None => ProjectionStore::find_delegated_task_by_child_thread(conn, thread_id)?,
    };
    if let Some(task) = delegated_task
        && (matches!(task.status, RunStatus::Cancelled | RunStatus::Completed)
            || matches!(
                task.work_state,
                DelegatedTaskWorkState::Cancelled
                    | DelegatedTaskWorkState::Completed
                    | DelegatedTaskWorkState::ResultAvailable
            ))
    {
        return Ok(false);
    }
    Ok(true)
}

const LIMIT_RECOVERY_POLL_INTERVAL: Duration = Duration::from_millis(500);

async fn run_limit_recovery_loop(
    orchestrator: Orchestrator,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) {
    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        let now = IsoDateTime::now();
        if let Err(err) = orchestrator.process_due_limit_recoveries(&now).await {
            warn!(error = %err, "failed to process due usage-limit recoveries");
        }
        tokio::select! {
            _ = tokio::time::sleep(LIMIT_RECOVERY_POLL_INTERVAL) => {}
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }
}

#[allow(dead_code)]
fn maybe_schedule_usage_limit_retry(
    orchestrator: Orchestrator,
    thread_id: ThreadId,
    failed_run_id: RunId,
    message: String,
    code: Option<String>,
) {
    maybe_schedule_usage_limit_retry_with_rate_limits(
        orchestrator,
        thread_id,
        failed_run_id,
        message,
        code,
        None,
    );
}

fn maybe_schedule_usage_limit_retry_with_rate_limits(
    orchestrator: Orchestrator,
    thread_id: ThreadId,
    failed_run_id: RunId,
    message: String,
    code: Option<String>,
    rate_limit_windows: Option<&[ProviderRateLimitWindow]>,
) {
    let now_epoch_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let Some(retry_secs) = classify_usage_limit_retry_secs_with_rate_limits(
        &message,
        code.as_deref(),
        rate_limit_windows,
        now_epoch_secs,
    ) else {
        return;
    };

    let recorded = orchestrator.event_sink().write_internal_with(|tx| {
        if !is_usage_limit_retry_eligible(tx, &thread_id, &failed_run_id)? {
            return Ok(InternalWrite::default());
        }
        let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
            return Ok(InternalWrite::default());
        };
        if thread
            .limit_recovery
            .as_ref()
            .is_some_and(|r| r.failed_run_id == failed_run_id)
        {
            return Ok(InternalWrite::default());
        }
        let items = ProjectionStore::list_context_items(tx, &thread_id)?;
        let already_scheduled_for_run = items.iter().any(|item| {
            matches!(
                item,
                TurnItem::SystemNote { run_id, message, .. }
                    if run_id.as_ref() == Some(&failed_run_id)
                        && message.starts_with(USAGE_LIMIT_RETRY_NOTE_PREFIX)
            )
        });
        if already_scheduled_for_run {
            return Ok(InternalWrite::default());
        }
        let retry_count = items
            .iter()
            .filter(|item| {
                matches!(
                    item,
                    TurnItem::SystemNote { message, .. }
                        if message.starts_with(USAGE_LIMIT_RETRY_NOTE_PREFIX)
                )
            })
            .count() as u32;
        if retry_count >= MAX_USAGE_LIMIT_RETRIES {
            return Ok(InternalWrite::default());
        }
        let now = IsoDateTime::now();
        let resume_at = IsoDateTime::new(
            (chrono::Utc::now() + chrono::Duration::seconds(retry_secs as i64))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        );
        thread.limit_recovery = Some(cgear_contracts::LimitRecoveryState {
            failed_run_id: failed_run_id.clone(),
            resume_at,
            retry_count: retry_count.saturating_add(1),
            reason: message.clone(),
        });
        let note = TurnItem::SystemNote {
            id: TurnItemId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(failed_run_id.clone()),
            message: format!("{USAGE_LIMIT_RETRY_NOTE_PREFIX}{retry_secs}s…"),
            level: SystemNoteLevel::Warning,
            created_at: now.clone(),
        };
        ProjectionStore::upsert_turn_item(tx, &note)?;
        thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
        thread.updated_at = now;
        ProjectionStore::upsert_thread(tx, &thread)?;
        Ok(InternalWrite {
            events: vec![
                PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread_id.to_string(),
                    event: OrchestrationEvent::TurnItemUpserted { item: note },
                },
                PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread_id.to_string(),
                    event: OrchestrationEvent::ThreadUpdated { thread },
                },
            ],
            ..Default::default()
        })
    });

    if let Err(err) = recorded {
        warn!(
            thread_id = %thread_id,
            run_id = %failed_run_id,
            error = %err,
            "failed to persist usage-limit recovery state"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::SessionOpenDisposition;

    #[test]
    fn layerfs_cargo_cache_is_stable_per_mount_and_outside_the_snapshot() {
        let root = "/data/layerfs-mounts/worker";
        for mode in [RuntimeMode::FullAccess, RuntimeMode::Auto] {
            let target = layerfs_cargo_target_dir(root, mode);
            assert!(!target.starts_with(root));
            assert_eq!(target, layerfs_cargo_target_dir(root, mode));
            assert_ne!(target, layerfs_cargo_target_dir("/data/layerfs-mounts/peer", mode));
        }
        assert!(layerfs_cargo_target_dir(root, RuntimeMode::Auto).starts_with(std::env::temp_dir()));
    }

    #[test]
    fn providers_without_compaction_signal_use_turn_count_fallback_refresh() {
        let emits_compaction_signal = false;
        // Reused session, unchanged revision, no compaction, turns 0..19 -> skip L2.
        for turns in 0..L2_REFRESH_FALLBACK_TURNS {
            assert!(
                !should_inject_topic_l2(
                    emits_compaction_signal,
                    true,
                    None,
                    0,
                    0,
                    turns,
                    false,
                    Some(7),
                    7
                ),
                "provider without compaction signal should skip L2 at turn {turns}"
            );
        }
        // At fallback interval (20 turns) -> refresh L2.
        assert!(should_inject_topic_l2(
            emits_compaction_signal,
            true,
            None,
            0,
            0,
            L2_REFRESH_FALLBACK_TURNS,
            false,
            Some(7),
            7,
        ));
        // Immediate triggers override fallback skip.
        assert!(should_inject_topic_l2(
            emits_compaction_signal,
            false,
            Some(SessionOpenDisposition::Created),
            0,
            0,
            0,
            false,
            Some(7),
            7,
        ));
        assert!(should_inject_topic_l2(
            emits_compaction_signal,
            false,
            Some(SessionOpenDisposition::Unconfirmed),
            0,
            0,
            0,
            false,
            Some(7),
            7,
        ));
        assert!(should_inject_topic_l2(
            emits_compaction_signal,
            true,
            None,
            1,
            0,
            0,
            false,
            Some(7),
            7,
        ));
        assert!(should_inject_topic_l2(
            emits_compaction_signal,
            true,
            None,
            0,
            0,
            0,
            true,
            Some(7),
            7,
        ));
        assert!(should_inject_topic_l2(
            emits_compaction_signal,
            true,
            None,
            0,
            0,
            0,
            false,
            Some(7),
            8,
        ));
        assert!(should_inject_topic_l2(
            emits_compaction_signal,
            true,
            None,
            0,
            0,
            0,
            false,
            None,
            7,
        ));

        // Providers with native compaction signals do not run turn-count fallback refresh.
        let native_emits_compaction_signal = true;
        assert!(
            !should_inject_topic_l2(
                native_emits_compaction_signal,
                true,
                None,
                0,
                0,
                L2_REFRESH_FALLBACK_TURNS + 5,
                false,
                Some(7),
                7,
            ),
            "provider with native compaction signal must skip fallback refresh"
        );
        assert!(should_inject_topic_l2(
            native_emits_compaction_signal,
            true,
            None,
            1,
            0,
            0,
            false,
            Some(7),
            7,
        ));
    }

    #[test]
    fn turn_settled_tracking_resets_and_increments_without_usage_false_positives() {
        let mut last_rev = None;
        let mut last_injected_gen = 0;
        let mut turns_since_inject = 5;

        // Turn 1: confirmed L2 inject resets turns_since_last_l2_inject to 0.
        let r1 = RunId::generate();
        let mut pending = Some((r1.clone(), 3, 1));
        apply_settled_turn_l2_state(
            &mut pending,
            &mut last_rev,
            &mut last_injected_gen,
            &mut turns_since_inject,
            &r1,
            false,
        );
        assert_eq!(last_rev, Some(3));
        assert_eq!(last_injected_gen, 1);
        assert_eq!(turns_since_inject, 0);
        assert!(pending.is_none());

        // Turn 2: skipped L2 increments turns_since_last_l2_inject by 1.
        let r2 = RunId::generate();
        apply_settled_turn_l2_state(
            &mut pending,
            &mut last_rev,
            &mut last_injected_gen,
            &mut turns_since_inject,
            &r2,
            false,
        );
        assert_eq!(turns_since_inject, 1);

        // Turn 3: interrupted turn leaves counter unchanged and preserves pending for another run.
        let other = RunId::generate();
        let r3 = RunId::generate();
        pending = Some((other.clone(), 4, 2));
        apply_settled_turn_l2_state(
            &mut pending,
            &mut last_rev,
            &mut last_injected_gen,
            &mut turns_since_inject,
            &r3,
            true,
        );
        assert_eq!(turns_since_inject, 1);
        assert_eq!(last_rev, Some(3));
        assert_eq!(last_injected_gen, 1);
        assert_eq!(pending, Some((other.clone(), 4, 2)));

        // Turn 4: settling the matching run resets counter and catches up compaction generation.
        apply_settled_turn_l2_state(
            &mut pending,
            &mut last_rev,
            &mut last_injected_gen,
            &mut turns_since_inject,
            &other,
            false,
        );
        assert_eq!(turns_since_inject, 0);
        assert_eq!(last_rev, Some(4));
        assert_eq!(last_injected_gen, 2);
        assert!(pending.is_none());
    }

    #[test]
    fn topic_handoff_and_reply_runs_are_ineligible_for_usage_limit_retry() {
        let mut db = crate::Database::open_in_memory().unwrap();
        let now = IsoDateTime::now();
        let model = cgear_contracts::ModelSelection {
            instance_id: cgear_contracts::ProviderInstanceId::new("pi"),
            model: "test-model".to_owned(),
            options: Vec::new(),
        };
        db.transaction(|tx| {
            let make_case = |tx: &rusqlite::Transaction<'_>,
                             notification: cgear_contracts::DelegatedNotification|
             -> Result<(ThreadId, RunId)> {
                let tid = ThreadId::generate();
                let rid = RunId::generate();
                let thread = cgear_contracts::ThreadShell {
                    id: tid.clone(),
                    project_id: None,
                    title: "Handoff Thread".to_owned(),
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Server,
                    provider_instance_id: model.instance_id.clone(),
                    model_selection: model.clone(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: cgear_contracts::InteractionMode::Default,
                    lineage: cgear_contracts::ThreadLineage::root(tid.clone()),
                    forked_from_thread_id: None,
                    forked_from_run_id: None,
                    status: ThreadStatus::Error,
                    active_activity: None,
                    active_run_id: None,
                    latest_run_id: Some(rid.clone()),
                    active_provider_thread_id: None,
                    pending_request_count: 0,
                    item_count: 1,
                    last_error: Some("429 rate limit exceeded".to_owned()),
                    latest_message_preview: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    archived_at: None,
                    pinned_at: None,
                    settled_override: None,
                    settled_at: None,
                    unsettled_at: None,
                    snoozed_until: None,
                    last_visited_at: None,
                    last_activity_at: Some(now.clone()),
                    unread_override: false,
                    tags: Vec::new(),
                    group: None,
                    workspace: None,
                    link_origin: None,
                    handoff: None,
                    goal: None,
                    side_chat: false,
                    queue_held: false,
                    limit_recovery: None,
                    issues: Vec::new(),
                    pull_requests: Vec::new(),
                    session_epoch: 1,
                    attached_topic_id: None,
                    context_policy: cgear_contracts::ThreadContextPolicy::default(),
                };
                ProjectionStore::upsert_thread(tx, &thread)?;
                let run = cgear_contracts::RunRecord {
                    id: rid.clone(),
                    thread_id: tid.clone(),
                    ordinal: 1,
                    status: RunStatus::Failed,
                    provider_instance_id: model.instance_id.clone(),
                    model_selection: model.clone(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: cgear_contracts::InteractionMode::Default,
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Server,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: Some(now.clone()),
                    completed_at: Some(now.clone()),
                    error: Some("429 rate limit exceeded".to_owned()),
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: None,
                    follows_thread_selection: true,
                    fresh_context: false,
                    output_schema: None,
                    structured_output: None,
                    delegation_grant: None,
                };
                ProjectionStore::upsert_run(tx, &run)?;
                let item = TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: tid.clone(),
                    run_id: Some(rid.clone()),
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Server,
                    sender_thread_id: None,
                    notification: Some(notification),
                    text: "handoff".to_owned(),
                    attachments: Vec::new(),
                    created_at: now.clone(),
                };
                ProjectionStore::upsert_turn_item(tx, &item)?;
                Ok((tid, rid))
            };

            let hid = cgear_contracts::TopicHandoffId::new("tqh_limit_test");
            let (in_tid, in_rid) = make_case(
                tx,
                cgear_contracts::DelegatedNotification::TopicHandoffIncoming {
                    handoff_id: hid.clone(),
                    source_topic_id: cgear_contracts::TopicId::new("topic_a"),
                    source_topic_title: "A".to_owned(),
                    target_topic_id: cgear_contracts::TopicId::new("topic_b"),
                    target_topic_title: "B".to_owned(),
                    sender_agent: "Lead".to_owned(),
                    task_brief: "Do work".to_owned(),
                    expected_output: "Result".to_owned(),
                    hop_depth: 1,
                    root_handoff_id: hid.clone(),
                    created_at: now.clone(),
                },
            )?;
            let (rep_tid, rep_rid) = make_case(
                tx,
                cgear_contracts::DelegatedNotification::TopicHandoffReply {
                    handoff_id: hid,
                    source_topic_id: cgear_contracts::TopicId::new("topic_a"),
                    source_topic_title: "A".to_owned(),
                    target_topic_id: cgear_contracts::TopicId::new("topic_b"),
                    target_topic_title: "B".to_owned(),
                    reply_summary: "Done".to_owned(),
                    deliverables: Vec::new(),
                    truncated: false,
                    total_bytes: Some(4),
                    reply_item_id: None,
                    replied_at: now.clone(),
                    acceptance_required: true,
                },
            )?;

            assert!(!is_usage_limit_retry_eligible(tx, &in_tid, &in_rid)?);
            assert!(!is_usage_limit_retry_eligible(tx, &rep_tid, &rep_rid)?);
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }
}
