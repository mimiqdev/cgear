use std::collections::HashSet;

use cgear_contracts::provider::{
    LeadEnforcementLevel, ProviderApprovalCapabilities, ProviderCapabilities, ProviderModelInfo,
    ProviderModelOption, ProviderOptionValue, ProviderSessionCapabilities,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities,
    RuntimePolicyEnforcement,
};
use serde_json::Value;

pub const CODEX_DEFAULT_MODEL: &str = "default";

/// Honest capability declaration for the Codex `app-server` provider adapter.
pub fn codex_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: true,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: true,
            steering_applied_ack: false,
            supports_queued_messages: true,
            emits_turn_started: true,
            emits_turn_completed: true,
        },
        streaming: ProviderStreamingCapabilities {
            streams_assistant_text: true,
            streams_reasoning: true,
            streams_tool_output: true,
        },
        tools: ProviderToolCapabilities {
            emits_tool_started: true,
            emits_tool_completed: true,
            supports_mcp_tools: true,
        },
        approvals: ProviderApprovalCapabilities {
            supports_command_approval: true,
            supports_file_change_approval: true,
            supports_structured_questions: true,
        },
        runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
        lead_enforcement: LeadEnforcementLevel::Enforced,
        emits_compaction_signal: true,
        supports_checkpoint_rewind: true,
        session_activity: false,
        structured_usage: true,
        rate_limits: true,
        subagent_events: false,
        native_fork_at_turn: false,
        source: Some(cgear_contracts::ProviderCapabilitiesSource::Static),
    }
}

/// Returns the fallback catalog containing only the inherit-default model entry.
pub fn default_model_entry(is_default: bool) -> ProviderModelInfo {
    ProviderModelInfo {
        id: CODEX_DEFAULT_MODEL.to_owned(),
        label: Some("Codex default".to_owned()),
        description: Some("Inherit Codex's configured default model".to_owned()),
        options: Vec::new(),
        context_window: None,
        is_default: if is_default { Some(true) } else { None },
    }
}

/// Parses a `model/list` JSON-RPC result into normalized `ProviderModelInfo` entries.
pub fn parse_model_list_response(response: &Value) -> Vec<ProviderModelInfo> {
    let Some(data) = response
        .as_object()
        .and_then(|obj| obj.get("data"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };

    let mut seen = HashSet::new();
    let mut models = Vec::with_capacity(data.len());

    for entry in data {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        if obj.get("hidden").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(id) = obj
            .get("model")
            .and_then(Value::as_str)
            .or_else(|| obj.get("id").and_then(Value::as_str))
            .or_else(|| obj.get("slug").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(id.to_owned()) {
            continue;
        }

        let label = obj
            .get("displayName")
            .and_then(Value::as_str)
            .or_else(|| obj.get("name").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| Some(id.to_owned()));

        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let is_default = obj
            .get("isDefault")
            .and_then(Value::as_bool)
            .filter(|&v| v);

        let options = parse_reasoning_effort_options(obj);

        models.push(ProviderModelInfo {
            id: id.to_owned(),
            label,
            description,
            options,
            context_window: obj
                .get("contextWindow")
                .and_then(Value::as_u64)
                .or_else(|| obj.get("context_window").and_then(Value::as_u64)),
            is_default,
        });
    }

    models
}

/// Builds the full catalog, prepending `CODEX_DEFAULT_MODEL` if not already present.
pub fn build_catalog(reported: Vec<ProviderModelInfo>) -> Vec<ProviderModelInfo> {
    let has_default_entry = reported.iter().any(|m| m.id == CODEX_DEFAULT_MODEL);
    if has_default_entry {
        return reported;
    }
    let any_marked_default = reported.iter().any(|m| m.is_default == Some(true));
    let mut catalog = Vec::with_capacity(reported.len() + 1);
    catalog.push(default_model_entry(!any_marked_default));
    catalog.extend(reported);
    catalog
}

fn parse_reasoning_effort_options(
    obj: &serde_json::Map<String, Value>,
) -> Vec<ProviderModelOption> {
    let Some(efforts) = obj
        .get("supportedReasoningEfforts")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };

    let mut seen = HashSet::new();
    let mut values = Vec::with_capacity(efforts.len());
    for item in efforts {
        let effort = item
            .as_object()
            .and_then(|m| m.get("reasoningEffort"))
            .and_then(Value::as_str)
            .or_else(|| item.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(effort) = effort
            && seen.insert(effort.to_owned())
        {
            values.push(ProviderOptionValue::String(effort.to_owned()));
        }
    }

    if values.is_empty() {
        return Vec::new();
    }

    let default = obj
        .get("defaultReasoningEffort")
        .and_then(Value::as_str)
        .filter(|d| seen.contains(*d))
        .map(|d| ProviderOptionValue::String(d.to_owned()));

    vec![ProviderModelOption {
        id: "reasoningEffort".to_owned(),
        values,
        default,
    }]
}
