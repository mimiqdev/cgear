//! Pure protocol mapping helpers for standard ACP v1 and `_meta.lody` v1 extensions.

use std::collections::BTreeMap;

use chrono::{DateTime, TimeZone, Utc};
use cgear_contracts::adapter::{
    LeadGatingPolicy, ProviderEvent, ProviderRateLimitWindow, SessionActivityState,
    SubagentEventKind,
};
use cgear_contracts::ids::{ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{ApprovalDecision, TokenUsage};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::{ProviderModelInfo, ProviderModelOption, ProviderOptionValue};
use serde_json::{Value, json};

use cgear_acp_rpc::json_str;

pub const ACP_DEFAULT_MODEL: &str = "acp-default";
pub const ACP_CANONICAL_THINKING_OPTION_ID: &str = "thought_level";
pub const ORIGIN_PROJECT_PATH_ENV: &str = "CGEAR_ORIGIN_PROJECT_PATH";

/// Returns `true` when `params.sessionId` is absent or matches `expected_session_id`.
pub fn session_id_matches_params(expected_session_id: &str, params: &Value) -> bool {
    match params.get("sessionId").and_then(Value::as_str) {
        Some(sid) => sid == expected_session_id,
        None => true,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDisposition {
    Allow,
    Ask,
    Deny,
}

/// Evaluates whether an incoming `session/request_permission` should be auto-allowed, denied, or
/// surfaced to the user.
pub fn permission_disposition(
    runtime_mode: RuntimeMode,
    interaction_mode: InteractionMode,
    lead_gating: Option<LeadGatingPolicy>,
    request_params: &Value,
) -> PermissionDisposition {
    let tool_call = request_params.get("toolCall").unwrap_or(&Value::Null);
    let kind = request_params
        .get("subject")
        .and_then(|s| json_str(s, "type"))
        .and_then(|t| if t == "command" { Some("execute") } else { None })
        .or_else(|| json_str(tool_call, "kind"))
        .unwrap_or("other");

    if matches!(kind, "read" | "search" | "think") {
        return PermissionDisposition::Allow;
    }

    if lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly) {
        return PermissionDisposition::Deny;
    }

    if interaction_mode == InteractionMode::Plan {
        return PermissionDisposition::Ask;
    }

    match runtime_mode {
        RuntimeMode::FullAccess => PermissionDisposition::Allow,
        RuntimeMode::AutoAcceptEdits => {
            if matches!(kind, "edit" | "delete" | "move") {
                PermissionDisposition::Allow
            } else {
                PermissionDisposition::Ask
            }
        }
        RuntimeMode::Auto | RuntimeMode::ApprovalRequired => PermissionDisposition::Ask,
    }
}

pub fn option_id_for_kind(options: &[Value], kind: &str) -> Option<String> {
    options.iter().find_map(|entry| {
        if json_str(entry, "kind") == Some(kind) {
            let id = json_str(entry, "optionId")?.trim();
            if !id.is_empty() {
                return Some(id.to_owned());
            }
        }
        None
    })
}

pub fn permission_response_for_decision(options: &[Value], decision: ApprovalDecision) -> Value {
    let selected = match decision {
        ApprovalDecision::Accept | ApprovalDecision::AcceptForSession => {
            option_id_for_kind(options, "allow_once")
        }
        ApprovalDecision::AcceptAlways => option_id_for_kind(options, "allow_always")
            .or_else(|| option_id_for_kind(options, "allow_once")),
        ApprovalDecision::Decline => option_id_for_kind(options, "reject_once"),
        ApprovalDecision::Cancel => None,
    };

    match selected {
        Some(option_id) => json!({
            "outcome": {
                "outcome": "selected",
                "optionId": option_id,
            }
        }),
        None => json!({
            "outcome": {
                "outcome": "cancelled",
            }
        }),
    }
}

pub fn extract_origin_project_path(
    configured: Option<&str>,
    env: &BTreeMap<String, String>,
) -> Option<String> {
    configured
        .or_else(|| env.get(ORIGIN_PROJECT_PATH_ENV).map(String::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub fn is_mode_config_option(option: &Value) -> bool {
    (json_str(option, "category") == Some("mode") || json_str(option, "id") == Some("mode"))
        && json_str(option, "type") == Some("select")
}

pub fn parse_available_modes(session_response: &Value) -> Vec<String> {
    if let Some(modes) = session_response
        .get("modes")
        .and_then(|m| m.get("availableModes"))
        .and_then(Value::as_array)
    {
        return modes
            .iter()
            .filter_map(|entry| json_str(entry, "id").map(ToOwned::to_owned))
            .filter(|s| !s.is_empty())
            .collect();
    }

    if let Some(config_options) = session_response
        .get("configOptions")
        .and_then(Value::as_array)
    {
        for option in config_options {
            if is_mode_config_option(option) {
                return flatten_select_option_values(option)
                    .into_iter()
                    .map(|(value, _, _)| value)
                    .collect();
            }
        }
    }

    Vec::new()
}

pub fn find_mode_config_option_id(config_options: &[Value]) -> Option<String> {
    config_options.iter().find_map(|option| {
        if is_mode_config_option(option) {
            json_str(option, "id").map(ToOwned::to_owned)
        } else {
            None
        }
    })
}

pub fn find_model_config_option_id(config_options: &[Value]) -> Option<String> {
    config_options.iter().find_map(|option| {
        if (json_str(option, "id") == Some("model")
            || json_str(option, "category") == Some("model"))
            && json_str(option, "type") == Some("select")
        {
            json_str(option, "id").map(ToOwned::to_owned)
        } else {
            None
        }
    })
}

pub fn find_thinking_config_option(config_options: &[Value]) -> Option<(String, &Value)> {
    config_options
        .iter()
        .find_map(|option| {
            if json_str(option, "category") == Some("thought_level")
                && json_str(option, "type") == Some("select")
            {
                let id = json_str(option, "id")?.to_owned();
                Some((id, option))
            } else {
                None
            }
        })
        .or_else(|| {
            config_options.iter().find_map(|option| {
                if matches!(json_str(option, "id"), Some("thought_level" | "thinking"))
                    && json_str(option, "type") == Some("select")
                {
                    let id = json_str(option, "id")?.to_owned();
                    Some((id, option))
                } else {
                    None
                }
            })
        })
}

pub fn flatten_select_option_values(
    option: &Value,
) -> Vec<(String, Option<String>, Option<String>)> {
    let mut out = Vec::new();
    let Some(entries) = option.get("options").and_then(Value::as_array) else {
        return out;
    };
    for entry in entries {
        if let Some(value) = json_str(entry, "value") {
            let label = json_str(entry, "name")
                .or_else(|| json_str(entry, "label"))
                .map(ToOwned::to_owned);
            let desc = json_str(entry, "description").map(ToOwned::to_owned);
            out.push((value.to_owned(), label, desc));
        } else if let Some(group) = entry.get("options").and_then(Value::as_array) {
            for sub in group {
                if let Some(value) = json_str(sub, "value") {
                    let label = json_str(sub, "name")
                        .or_else(|| json_str(sub, "label"))
                        .map(ToOwned::to_owned);
                    let desc = json_str(sub, "description").map(ToOwned::to_owned);
                    out.push((value.to_owned(), label, desc));
                }
            }
        }
    }
    out
}

pub fn default_model_catalog(default_model: Option<&str>) -> Vec<ProviderModelInfo> {
    let id = default_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(ACP_DEFAULT_MODEL);
    vec![ProviderModelInfo {
        id: id.to_owned(),
        label: Some(if id == ACP_DEFAULT_MODEL {
            "ACP default".to_owned()
        } else {
            id.to_owned()
        }),
        description: Some("Use the ACP agent's configured default model".to_owned()),
        options: Vec::new(),
        context_window: None,
        is_default: Some(true),
    }]
}

pub fn extract_model_catalog(
    session_response: &Value,
    configured_default: Option<&str>,
) -> Vec<ProviderModelInfo> {
    let config_options = session_response
        .get("configOptions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let thinking_option = find_thinking_config_option(config_options).map(|(_, opt)| {
        let values = flatten_select_option_values(opt)
            .into_iter()
            .map(|(v, _, _)| ProviderOptionValue::String(v))
            .collect::<Vec<_>>();
        let default =
            json_str(opt, "currentValue").map(|v| ProviderOptionValue::String(v.to_owned()));
        ProviderModelOption {
            id: ACP_CANONICAL_THINKING_OPTION_ID.to_owned(),
            values,
            default,
        }
    });

    let mut advertised: Vec<(String, Option<String>, Option<String>)> = Vec::new();
    let mut current_model: Option<String> = None;

    if let Some(model_opt) = config_options.iter().find(|option| {
        (json_str(option, "id") == Some("model")
            || json_str(option, "category") == Some("model"))
            && json_str(option, "type") == Some("select")
    }) {
        current_model = json_str(model_opt, "currentValue").map(ToOwned::to_owned);
        advertised = flatten_select_option_values(model_opt);
    }

    if advertised.is_empty()
        && let Some(models_obj) = session_response.get("models")
    {
        current_model = json_str(models_obj, "currentModelId").map(ToOwned::to_owned);
        if let Some(list) = models_obj.get("availableModels").and_then(Value::as_array) {
            for entry in list {
                if let Some(id) = json_str(entry, "modelId").or_else(|| json_str(entry, "id")) {
                    let label = json_str(entry, "name").map(ToOwned::to_owned);
                    let desc = json_str(entry, "description").map(ToOwned::to_owned);
                    advertised.push((id.to_owned(), label, desc));
                }
            }
        }
    }

    let preferred_default = configured_default
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut catalog = Vec::with_capacity(advertised.len() + 1);
    let default_id = preferred_default.unwrap_or(ACP_DEFAULT_MODEL);
    if !advertised.iter().any(|(id, _, _)| id == default_id) {
        catalog.push(ProviderModelInfo {
            id: default_id.to_owned(),
            label: Some(if default_id == ACP_DEFAULT_MODEL {
                "ACP default".to_owned()
            } else {
                default_id.to_owned()
            }),
            description: Some(match &current_model {
                Some(m) => format!("Use ACP agent default model ({m})"),
                None => "Use ACP agent configured default model".to_owned(),
            }),
            options: thinking_option.clone().into_iter().collect(),
            context_window: None,
            is_default: Some(true),
        });
    }

    for (id, label, description) in advertised {
        let is_default = preferred_default.is_some_and(|pref| pref == id);
        catalog.push(ProviderModelInfo {
            id: id.clone(),
            label: label.or(Some(id)),
            description,
            options: thinking_option.clone().into_iter().collect(),
            context_window: None,
            is_default: Some(is_default),
        });
    }

    catalog
}

fn usage_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_f64().filter(|v| *v >= 0.0).map(|v| v as u64))
}

/// Parses both standard ACP `{ used, size }` usage snapshots and token-count objects,
/// preserving #241 `context_tokens` separation.
pub fn parse_usage_object(value: &Value) -> Option<TokenUsage> {
    let obj = value.as_object()?;
    let read = |keys: &[&str]| -> Option<u64> {
        keys.iter()
            .find_map(|key| obj.get(*key).and_then(usage_u64))
    };

    let used = read(&["used", "contextUsed", "context_used"]);
    let explicit_context = read(&["contextTokens", "context_tokens"]);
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
    let reasoning_output = read(&["reasoningOutputTokens", "reasoning_output_tokens"]);
    let total = read(&["totalTokens", "total_tokens", "total"]);

    if used.is_none()
        && explicit_context.is_none()
        && input.is_none()
        && output.is_none()
        && cache_read.is_none()
        && cache_write.is_none()
        && reasoning_output.is_none()
        && total.is_none()
    {
        return None;
    }

    let input_tokens = input.unwrap_or(0);
    let output_tokens = output.unwrap_or(0);
    let cache_read_tokens = cache_read.unwrap_or(0);
    let cache_write_tokens = cache_write.unwrap_or(0);
    let reasoning_tokens = reasoning_output.unwrap_or(0);
    let has_cumulative = input.is_some()
        || output.is_some()
        || cache_read.is_some()
        || cache_write.is_some()
        || reasoning_output.is_some()
        || total.is_some();
    let total_tokens = total.unwrap_or(if has_cumulative {
        input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + reasoning_tokens
    } else {
        0
    });
    let context_tokens = explicit_context.or(used);

    Some(TokenUsage {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
        context_tokens,
    })
}

pub fn parse_usage(value: &Value) -> Option<TokenUsage> {
    if let Some(usage) = value.get("usage").and_then(parse_usage_object) {
        return Some(usage);
    }
    parse_usage_object(value)
}

/// Parses `_lody/session/activity_update` into a full-replacement `SessionActivityChanged`.
pub fn parse_lody_activity_update(
    session_id: SessionId,
    thread_id: ThreadId,
    params: &Value,
) -> Option<ProviderEvent> {
    let raw_state = json_str(params, "state")
        .or_else(|| json_str(params, "activity"))
        .or_else(|| json_str(params, "status"))?;
    let state = match raw_state {
        "idle" => SessionActivityState::Idle,
        "running" | "working" | "busy" => SessionActivityState::Running,
        "requires_action" | "requiresAction" | "awaiting_input" | "waiting_for_approval" => {
            SessionActivityState::RequiresAction
        }
        _ => return None,
    };
    let background_task_count = params
        .get("backgroundTaskCount")
        .or_else(|| params.get("background_task_count"))
        .or_else(|| params.get("backgroundTasks"))
        .and_then(|v| match v {
            Value::Number(_) => v.as_u64().and_then(|n| u32::try_from(n).ok()),
            Value::Array(arr) => u32::try_from(arr.len()).ok(),
            _ => None,
        })
        .unwrap_or(0);

    Some(ProviderEvent::SessionActivityChanged {
        session_id,
        thread_id,
        state,
        background_task_count,
    })
}

/// Parses `_lody/session/usage_update` including optional `modelUsage`, `delta`, and `scopeId`.
pub fn parse_lody_usage_update(
    session_id: SessionId,
    thread_id: ThreadId,
    active_run_id: Option<RunId>,
    params: &Value,
) -> Option<ProviderEvent> {
    let usage = parse_usage(params)?;
    let model_usage = params
        .get("modelUsage")
        .or_else(|| params.get("model_usage"))
        .and_then(Value::as_object)
        .map(|map| {
            let mut out = BTreeMap::new();
            for (model, val) in map {
                if let Some(parsed) = parse_usage_object(val) {
                    out.insert(model.clone(), parsed);
                }
            }
            out
        })
        .filter(|m| !m.is_empty());
    let delta = params.get("delta").and_then(|d| {
        d.get("usage")
            .and_then(parse_usage_object)
            .or_else(|| parse_usage_object(d))
    });
    let scope_id = params
        .pointer("/_meta/lody/usageScopeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 256)
        .map(ToOwned::to_owned);
    let run_id = json_str(params, "runId")
        .or_else(|| json_str(params, "run_id"))
        .map(RunId::new)
        .or(active_run_id);

    Some(ProviderEvent::UsageUpdated {
        session_id,
        thread_id,
        run_id,
        usage,
        model_usage,
        delta,
        scope_id,
    })
}

fn parse_reset_timestamp(value: &Value) -> Option<DateTime<Utc>> {
    match value {
        Value::String(s) => DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.with_timezone(&Utc)),
        Value::Number(n) => {
            let raw = n.as_i64()?;
            if raw > 1_000_000_000_000 {
                Utc.timestamp_millis_opt(raw).single()
            } else {
                Utc.timestamp_opt(raw, 0).single()
            }
        }
        _ => None,
    }
}

fn format_window_duration(seconds: u64) -> String {
    if seconds.is_multiple_of(86_400) {
        format!("{}d", seconds / 86_400)
    } else if seconds.is_multiple_of(3_600) {
        format!("{}h", seconds / 3_600)
    } else if seconds.is_multiple_of(60) {
        format!("{}m", seconds / 60)
    } else {
        format!("{seconds}s")
    }
}

/// Parses `_lody/rate_limits/update` (`rateLimits[].windows[]`) per `acp-extension-core/src/rate-limits.ts`.
pub fn parse_lody_rate_limits_windows(params: &Value) -> Option<Vec<ProviderRateLimitWindow>> {
    let rate_limits = params.get("rateLimits")?.as_array()?;
    let mut windows = Vec::new();
    for limit in rate_limits {
        let Some(limit_obj) = limit.as_object() else {
            continue;
        };
        let Some(limit_id) = limit_obj
            .get("limitId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let scope_prefix = limit_obj
            .get("scope")
            .and_then(Value::as_object)
            .map(|s| {
                let mut parts = Vec::with_capacity(3);
                for key in ["providerId", "accountId", "modelId"] {
                    if let Some(val) = s.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()) {
                        parts.push(val);
                    }
                }
                parts.join(":")
            })
            .filter(|s| !s.is_empty());

        let Some(entries) = limit_obj.get("windows").and_then(Value::as_array) else {
            continue;
        };
        for (idx, entry) in entries.iter().enumerate() {
            let Some(used_percent) = entry.get("usedPercent").and_then(Value::as_f64) else {
                continue;
            };
            let label = json_str(entry, "label")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let duration_secs = entry.get("windowDurationSeconds").and_then(Value::as_u64);
            let resets_at = entry
                .get("resetsAtEpochSeconds")
                .and_then(parse_reset_timestamp);

            let suffix = match (&label, duration_secs) {
                (Some(lbl), Some(secs)) => format!("{lbl}:{}", format_window_duration(secs)),
                (Some(lbl), None) => lbl.clone(),
                (None, Some(secs)) => format_window_duration(secs),
                (None, None) => idx.to_string(),
            };
            let window_id = match &scope_prefix {
                Some(scope) => format!("{scope}:{limit_id}:{suffix}:{idx}"),
                None => format!("{limit_id}:{suffix}:{idx}"),
            };
            let display_label = label
                .or_else(|| duration_secs.map(format_window_duration))
                .or_else(|| json_str(limit, "limitName").map(ToOwned::to_owned));

            windows.push(ProviderRateLimitWindow {
                window_id,
                label: display_label,
                used_percent: Some(used_percent),
                remaining: None,
                limit: None,
                resets_at,
                status: None,
            });
        }
    }
    Some(windows)
}

pub fn parse_lody_rate_limits_update(
    instance_id: ProviderInstanceId,
    params: &Value,
) -> Option<(Vec<ProviderRateLimitWindow>, ProviderEvent)> {
    let windows = parse_lody_rate_limits_windows(params)?;
    let event = ProviderEvent::RateLimitsUpdated {
        instance_id,
        windows: windows.clone(),
    };
    Some((windows, event))
}

/// Parses `_lody/subagents/event` (version 1) per `acp-extension-core/src/subagent-events.ts`.
pub fn parse_lody_subagent_event(
    session_id: SessionId,
    thread_id: ThreadId,
    params: &Value,
) -> Option<ProviderEvent> {
    let obj = params.as_object()?;
    if !obj
        .get("version")
        .is_some_and(|v| v.is_u64() && v.as_u64() == Some(1))
    {
        return None;
    }
    let _payload_session_id = obj
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let run_id = obj
        .get("runId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();

    match obj.get("type").and_then(Value::as_str)? {
        "snapshot" => {
            let snap = obj.get("snapshot")?.as_object()?;
            let status = snap
                .get("state")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)?;
            let label = snap
                .get("name")
                .or_else(|| snap.get("description"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let summary = snap
                .get("summary")
                .and_then(Value::as_str)
                .or_else(|| {
                    snap.get("reason")
                        .and_then(Value::as_object)
                        .and_then(|r| r.get("message"))
                        .and_then(Value::as_str)
                })
                .map(ToOwned::to_owned);
            Some(ProviderEvent::SubagentEvent {
                session_id,
                thread_id,
                run_id,
                kind: SubagentEventKind::Snapshot,
                label,
                status: Some(status),
                summary,
                output: None,
            })
        }
        "progress" => {
            let progress = obj.get("progress")?.as_object()?;
            let label = progress
                .get("lastToolName")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let summary = progress
                .get("summary")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            Some(ProviderEvent::SubagentEvent {
                session_id,
                thread_id,
                run_id,
                kind: SubagentEventKind::Progress,
                label,
                status: None,
                summary,
                output: None,
            })
        }
        "output" => {
            let update = obj.get("update")?.as_object()?;
            let session_update = update.get("sessionUpdate").and_then(Value::as_str)?;
            let (label, status, summary, output) = match session_update {
                "agent_message_chunk" | "agent_thought_chunk" => {
                    let text = update.get("content").and_then(|c| {
                        c.get("text").and_then(Value::as_str).or_else(|| c.as_str())
                    });
                    (None, None, None, text.map(ToOwned::to_owned))
                }
                "tool_call" | "tool_call_update" => {
                    let lbl = update
                        .get("title")
                        .or_else(|| update.get("name"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let st = update
                        .get("status")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let out = update.get("content").map(ToOwned::to_owned).map(|v| v.to_string());
                    (lbl, st, None, out)
                }
                "plan" => {
                    let out = update.get("entries").map(|v| v.to_string());
                    (None, None, Some("plan".to_owned()), out)
                }
                _ => return None,
            };
            Some(ProviderEvent::SubagentEvent {
                session_id,
                thread_id,
                run_id,
                kind: SubagentEventKind::Output,
                label,
                status,
                summary,
                output,
            })
        }
        _ => None,
    }
}

/// Inspects an ACP tool call update's `status` and `_meta.lody.activity` for a completed
/// `context_compaction` lifecycle event per `ContextCompactionMeta.ts` and `pi-connection.ts`.
pub fn extract_compaction_reason(params_or_update: &Value) -> Option<Option<String>> {
    let update = params_or_update.get("update").unwrap_or(params_or_update);
    let kind_update = json_str(update, "sessionUpdate")?;
    if !matches!(kind_update, "tool_call" | "tool_call_update") {
        return None;
    }
    if json_str(update, "status") != Some("completed") {
        return None;
    }
    let activity = update
        .pointer("/_meta/lody/activity")
        .or_else(|| params_or_update.pointer("/_meta/lody/activity"))?;
    let obj = activity.as_object()?;
    if !obj
        .get("version")
        .is_some_and(|v| v.is_u64() && v.as_u64() == Some(1))
    {
        return None;
    }
    if obj.get("kind").and_then(Value::as_str) != Some("context_compaction") {
        return None;
    }
    if obj
        .get("failureReason")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    let reason = match obj.get("automatic").and_then(Value::as_bool) {
        Some(true) => Some("automatic".to_owned()),
        Some(false) => Some("manual".to_owned()),
        None => None,
    };
    Some(reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_usage_preserves_context_tokens_separation() {
        let std_used = parse_usage(&json!({ "used": 12345, "size": 200000 })).unwrap();
        assert_eq!(std_used.context_tokens, Some(12345));
        assert_eq!(std_used.total_tokens, 0);

        let token_counts = parse_usage(&json!({
            "inputTokens": 100,
            "outputTokens": 50,
            "cachedReadTokens": 20,
            "cacheWriteTokens": 5,
            "totalTokens": 175
        }))
        .unwrap();
        assert_eq!(token_counts.input_tokens, 100);
        assert_eq!(token_counts.output_tokens, 50);
        assert_eq!(token_counts.cache_read_tokens, 20);
        assert_eq!(token_counts.cache_write_tokens, 5);
        assert_eq!(token_counts.total_tokens, 175);
        assert_eq!(token_counts.context_tokens, None);

        let both = parse_usage(&json!({
            "used": 4200,
            "inputTokens": 100,
            "outputTokens": 25,
            "totalTokens": 125
        }))
        .unwrap();
        assert_eq!(both.total_tokens, 125);
        assert_eq!(both.context_tokens, Some(4200));

        let lody_delta = parse_lody_usage_update(
            SessionId::new("s"),
            ThreadId::new("t"),
            None,
            &json!({
                "sessionId": "sess-1",
                "usage": {
                    "inputTokens": 300,
                    "outputTokens": 70,
                    "cacheReadInputTokens": 50,
                    "cacheCreationInputTokens": 10,
                    "reasoningOutputTokens": 20
                },
                "modelUsage": {
                    "claude-sonnet-4": {
                        "inputTokens": 300,
                        "outputTokens": 70,
                        "cacheReadInputTokens": 50,
                        "cacheCreationInputTokens": 10,
                        "reasoningOutputTokens": 20
                    }
                },
                "delta": {
                    "usage": {
                        "inputTokens": 100,
                        "outputTokens": 20,
                        "cacheReadInputTokens": 0
                    },
                    "modelUsage": {
                        "claude-sonnet-4": {
                            "inputTokens": 100,
                            "outputTokens": 20,
                            "cacheReadInputTokens": 0
                        }
                    }
                },
                "_meta": { "lody": { "usageScopeId": "scope-uuid-1" } }
            }),
        )
        .unwrap();
        match lody_delta {
            ProviderEvent::UsageUpdated {
                usage,
                delta,
                scope_id,
                ..
            } => {
                assert_eq!(usage.total_tokens, 450);
                assert_eq!(usage.context_tokens, None);
                let d = delta.unwrap();
                assert_eq!(d.total_tokens, 120);
                assert_eq!(d.context_tokens, None);
                assert_eq!(scope_id.as_deref(), Some("scope-uuid-1"));
            }
            other => panic!("expected UsageUpdated, got {other:?}"),
        }
    }

    #[test]
    fn extract_compaction_reason_only_fires_on_completed_compaction() {
        // in_progress must NOT emit ContextCompacted.
        assert_eq!(
            extract_compaction_reason(&json!({
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "compact-1",
                    "title": "Compact context",
                    "kind": "other",
                    "status": "in_progress",
                    "_meta": {
                        "lody": {
                            "activity": {
                                "version": 1,
                                "kind": "context_compaction",
                                "automatic": true
                            }
                        }
                    }
                }
            })),
            None
        );
        // failed must NOT emit ContextCompacted.
        assert_eq!(
            extract_compaction_reason(&json!({
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "compact-1",
                    "status": "failed",
                    "_meta": {
                        "lody": {
                            "activity": {
                                "version": 1,
                                "kind": "context_compaction",
                                "automatic": true,
                                "failureReason": "timeout"
                            }
                        }
                    }
                }
            })),
            None
        );
        // completed WITHOUT inner phase MUST emit ContextCompacted (matches ContextCompactionMeta.ts).
        assert_eq!(
            extract_compaction_reason(&json!({
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "compact-1",
                    "status": "completed",
                    "_meta": {
                        "lody": {
                            "activity": {
                                "version": 1,
                                "kind": "context_compaction",
                                "automatic": true,
                                "usedTokensBefore": 90000,
                                "usedTokensAfter": 12000
                            }
                        }
                    }
                }
            })),
            Some(Some("automatic".to_owned()))
        );
    }

    #[test]
    fn parse_lody_rate_limits_decodes_scoped_windows_without_dedup() {
        let windows = parse_lody_rate_limits_windows(&json!({
            "rateLimits": [
                {
                    "limitId": "quota-main",
                    "scope": { "providerId": "openai", "accountId": "acct-1", "modelId": "gpt-5" },
                    "windows": [
                        {
                            "label": "Fable",
                            "usedPercent": 42.5,
                            "windowDurationSeconds": 18000,
                            "resetsAtEpochSeconds": 1798815600
                        },
                        {
                            "label": "Standard",
                            "usedPercent": 10.0,
                            "windowDurationSeconds": 18000,
                            "resetsAtEpochSeconds": 1798815600
                        }
                    ]
                }
            ],
            "fetchedAtEpochSeconds": 1798800000
        }))
        .unwrap();
        assert_eq!(windows.len(), 2);
        assert_ne!(windows[0].window_id, windows[1].window_id);
        assert!(windows[0].window_id.contains("openai:acct-1:gpt-5:quota-main"));
        assert_eq!(windows[0].label.as_deref(), Some("Fable"));
        assert_eq!(windows[0].used_percent, Some(42.5));
        assert!(windows[0].resets_at.is_some());
    }

    #[test]
    fn parse_lody_subagent_event_decodes_v1_variants() {
        let sid = SessionId::new("s");
        let tid = ThreadId::new("t");

        let snap = parse_lody_subagent_event(
            sid.clone(),
            tid.clone(),
            &json!({
                "version": 1,
                "sessionId": "acp-s1",
                "runId": "sub-1",
                "type": "snapshot",
                "snapshot": {
                    "state": "running",
                    "name": "researcher",
                    "summary": "starting",
                    "support": { "stream": ["text"], "progress": true, "outputRead": "live_tail", "cancel": true }
                }
            }),
        )
        .unwrap();
        assert!(matches!(
            snap,
            ProviderEvent::SubagentEvent {
                kind: SubagentEventKind::Snapshot,
                label: Some(ref l),
                status: Some(ref st),
                ..
            } if l == "researcher" && st == "running"
        ));

        let prog = parse_lody_subagent_event(
            sid.clone(),
            tid.clone(),
            &json!({
                "version": 1,
                "sessionId": "acp-s1",
                "runId": "sub-1",
                "type": "progress",
                "progress": {
                    "summary": "scanning",
                    "lastToolName": "grep"
                }
            }),
        )
        .unwrap();
        assert!(matches!(
            prog,
            ProviderEvent::SubagentEvent {
                kind: SubagentEventKind::Progress,
                label: Some(ref l),
                summary: Some(ref s),
                ..
            } if l == "grep" && s == "scanning"
        ));

        let out = parse_lody_subagent_event(
            sid,
            tid,
            &json!({
                "version": 1,
                "sessionId": "acp-s1",
                "runId": "sub-1",
                "type": "output",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "found 3 matches" }
                }
            }),
        )
        .unwrap();
        assert!(matches!(
            out,
            ProviderEvent::SubagentEvent {
                kind: SubagentEventKind::Output,
                output: Some(ref o),
                ..
            } if o == "found 3 matches"
        ));
    }

    #[test]
    fn extract_model_catalog_uses_canonical_thought_level_id() {
        let catalog = extract_model_catalog(
            &json!({
                "configOptions": [
                    {
                        "id": "model",
                        "category": "model",
                        "type": "select",
                        "currentValue": "m1",
                        "options": [{"value": "m1"}, {"value": "m2"}]
                    },
                    {
                        "id": "reasoningEffort",
                        "category": "thought_level",
                        "type": "select",
                        "currentValue": "medium",
                        "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}]
                    }
                ]
            }),
            None,
        );
        assert!(!catalog.is_empty());
        for model in catalog {
            assert_eq!(model.options.len(), 1);
            assert_eq!(model.options[0].id, ACP_CANONICAL_THINKING_OPTION_ID);
            assert_eq!(
                model.options[0].default,
                Some(ProviderOptionValue::String("medium".to_owned()))
            );
        }
    }

    #[test]
    fn accept_for_session_maps_to_allow_once_never_allow_always() {
        let options = vec![
            json!({ "optionId": "once_id", "kind": "allow_once" }),
            json!({ "optionId": "always_id", "kind": "allow_always" }),
            json!({ "optionId": "reject_id", "kind": "reject_once" }),
        ];

        assert_eq!(
            permission_response_for_decision(&options, ApprovalDecision::AcceptForSession),
            json!({ "outcome": { "outcome": "selected", "optionId": "once_id" } })
        );
        assert_eq!(
            permission_response_for_decision(&options, ApprovalDecision::Accept),
            json!({ "outcome": { "outcome": "selected", "optionId": "once_id" } })
        );
        assert_eq!(
            permission_response_for_decision(&options, ApprovalDecision::AcceptAlways),
            json!({ "outcome": { "outcome": "selected", "optionId": "always_id" } })
        );
        assert_eq!(
            permission_response_for_decision(&options, ApprovalDecision::Decline),
            json!({ "outcome": { "outcome": "selected", "optionId": "reject_id" } })
        );

        let only_reject_always = vec![
            json!({ "optionId": "once_id", "kind": "allow_once" }),
            json!({ "optionId": "reject_always_id", "kind": "reject_always" }),
        ];
        assert_eq!(
            permission_response_for_decision(&only_reject_always, ApprovalDecision::Decline),
            json!({ "outcome": { "outcome": "cancelled" } })
        );
    }

    #[test]
    fn plan_interaction_mode_never_auto_approves_edits_or_commands() {
        let edit_req = json!({ "toolCall": { "kind": "edit", "title": "write" } });
        let cmd_req = json!({ "toolCall": { "kind": "execute", "title": "bash" } });
        let read_req = json!({ "toolCall": { "kind": "read", "title": "read" } });

        assert_eq!(
            permission_disposition(RuntimeMode::FullAccess, InteractionMode::Plan, None, &edit_req),
            PermissionDisposition::Ask
        );
        assert_eq!(
            permission_disposition(RuntimeMode::FullAccess, InteractionMode::Plan, None, &cmd_req),
            PermissionDisposition::Ask
        );
        assert_eq!(
            permission_disposition(
                RuntimeMode::AutoAcceptEdits,
                InteractionMode::Plan,
                None,
                &edit_req
            ),
            PermissionDisposition::Ask
        );
        assert_eq!(
            permission_disposition(RuntimeMode::FullAccess, InteractionMode::Plan, None, &read_req),
            PermissionDisposition::Allow
        );
        assert_eq!(
            permission_disposition(
                RuntimeMode::FullAccess,
                InteractionMode::Plan,
                Some(LeadGatingPolicy::CoordinatorReadOnly),
                &edit_req
            ),
            PermissionDisposition::Deny
        );
    }
}
