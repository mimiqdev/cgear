use cgear_contracts::adapter::LeadGatingPolicy;
use cgear_contracts::orchestration::{ApprovalDecision, UserInputOption, UserInputQuestion};
use cgear_contracts::permissions::RuntimeMode;
use cgear_contracts::provider::{
    LeadEnforcementLevel, ProviderApprovalCapabilities, ProviderCapabilities, ProviderModelInfo,
    ProviderModelOption, ProviderOptionValue, ProviderSessionCapabilities,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities,
    RuntimePolicyEnforcement,
};
use serde_json::{Value, json};

use cgear_acp_rpc::json_str;

pub const ANTIGRAVITY_DEFAULT_MODEL: &str = "antigravity-default";
pub const CGEAR_MCP_URL_ENV: &str = "CGEAR_MCP_URL";
pub const CGEAR_MCP_BEARER_TOKEN_ENV: &str = "CGEAR_MCP_BEARER_TOKEN";

const QUESTION_LABEL_LIMIT: usize = 512;
const QUESTION_TEXT_LIMIT: usize = 8_000;

/// Honest capability declaration for the Antigravity ACP adapter when the runtime version is unknown.
pub fn antigravity_capabilities() -> ProviderCapabilities {
    antigravity_capabilities_for_version(None)
}

/// Capability declaration for a specific detected Antigravity runtime version.
/// `supports_active_steering` is enabled for `agy >= 1.5.0` (`PROMPT_STEERING_RELEASE`).
pub fn antigravity_capabilities_for_version(version: Option<&str>) -> ProviderCapabilities {
    let supports_active_steering = version.is_some_and(crate::status::antigravity_steers_with_prompt);
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: true,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering,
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
        lead_enforcement: LeadEnforcementLevel::Advisory,
        emits_compaction_signal: false,
        supports_checkpoint_rewind: false,
        session_activity: false,
        structured_usage: true,
        rate_limits: false,
        subagent_events: false,
        native_fork_at_turn: false,
        source: Some(cgear_contracts::ProviderCapabilitiesSource::Static),
    }
}

/// Applies an ACP `initialize` response onto Antigravity's capability declaration.
/// Preserves existing runtime behavior while marking capabilities as handshake-negotiated
/// when the agent reports `agentCapabilities`.
pub fn antigravity_capabilities_from_initialize(
    init_response: &Value,
    fallback_version: Option<&str>,
) -> ProviderCapabilities {
    let detected = init_response
        .pointer("/agentInfo/version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(fallback_version);
    let mut caps = antigravity_capabilities_for_version(detected);
    if init_response.get("agentCapabilities").is_some() {
        caps.source = Some(cgear_contracts::ProviderCapabilitiesSource::Negotiated);
    }
    caps
}

/// Maps c-gear's `RuntimeMode` to the logical Antigravity permission mode.
/// Matches `antigravityPermissionMode` in T3 Code's `AntigravityAcpSupport.ts`.
pub fn antigravity_permission_mode(runtime_mode: RuntimeMode) -> &'static str {
    match runtime_mode {
        RuntimeMode::FullAccess => "yolo",
        RuntimeMode::AutoAcceptEdits => "auto_edit",
        RuntimeMode::Auto => "auto",
        RuntimeMode::ApprovalRequired => "default",
    }
}

/// Resolves the ACP `session/set_mode` ID to send to `agy acp`.
///
/// The `agy` CLI rejects `yolo` and `auto_edit`, and sessions without native Auto reject `auto`.
/// Those stay in `default`, where `agy` sends `session/request_permission` and the adapter answers
/// from the live `RuntimeMode`. Matches `antigravitySessionMode` in `AntigravityConfig.ts`.
pub fn antigravity_session_mode(mode_id: &str, available_modes: &[String]) -> String {
    if mode_id == "auto" {
        return if available_modes.iter().any(|m| m == "auto") {
            "auto".to_owned()
        } else {
            "default".to_owned()
        };
    }
    if mode_id == "yolo" || mode_id == "auto_edit" {
        "default".to_owned()
    } else {
        mode_id.to_owned()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDisposition {
    Allow,
    Ask,
    Deny,
}

/// Evaluates whether an incoming `session/request_permission` should be auto-allowed, denied, or
/// surfaced to the user, matching T3 Code's `antigravityPermissionDisposition`.
///
/// When `lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly)`, all non-read-only tool
/// permission requests are denied directly, overriding `FullAccess` and `AutoAcceptEdits`.
pub fn antigravity_permission_disposition(
    runtime_mode: RuntimeMode,
    lead_gating: Option<LeadGatingPolicy>,
    request_params: &Value,
) -> PermissionDisposition {
    let tool_call = request_params.get("toolCall").unwrap_or(&Value::Null);
    let tool_call_id = json_str(tool_call, "toolCallId").unwrap_or_default();
    if is_antigravity_user_input_request(tool_call_id) {
        return PermissionDisposition::Ask;
    }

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
        if is_antigravity_cgear_mcp_tool_call(request_params, kind) {
            return PermissionDisposition::Allow;
        }
        return PermissionDisposition::Deny;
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

/// Identifies a built-in `cgear` MCP tool invocation in an Antigravity ACP permission request.
/// Matches T3 Code's `isAntigravityT3McpRequest` (`AntigravityAcpSupport.ts`, upstream `ac5b1a90`):
/// `agy acp` sends `toolCall.kind == "execute"` for MCP tool calls, using either:
/// - `title: "MCP Tool <tool>[?]"` with `rawInput: { ServerName: "cgear", ToolName: "<tool>", ... }`
/// - `title: "Run mcp_cgear_<tool>[?]"` (direct MCP tool call, never a shell `CommandLine`)
/// C-Gear's own `/mcp` server enforces the Lead/Worker/Blind tool allowlist on every call;
/// shell commands, filesystem mutations, and external MCP servers remain strictly denied.
fn is_antigravity_cgear_mcp_tool_call(request_params: &Value, kind: &str) -> bool {
    if matches!(kind, "edit" | "delete" | "move") {
        return false;
    }

    if let Some(subject) = request_params.get("subject").and_then(Value::as_object) {
        match subject.get("type").and_then(Value::as_str) {
            Some("command") => return false,
            Some("mcp") => {
                let server = subject
                    .get("server")
                    .or_else(|| subject.get("serverName"))
                    .and_then(Value::as_str);
                if server == Some("cgear") {
                    return true;
                }
                if let Some(name) = subject.get("name").and_then(Value::as_str)
                    && name.starts_with("cgear/")
                {
                    return true;
                }
                return false;
            }
            _ => {}
        }
    }

    let Some(tool_call) = request_params.get("toolCall").and_then(Value::as_object) else {
        return false;
    };
    let raw_input = tool_call.get("rawInput").and_then(Value::as_object);
    if raw_input
        .and_then(|input| input.get("CommandLine"))
        .is_some_and(Value::is_string)
    {
        return false;
    }

    let title = tool_call
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");

    if let Some(proxied_tool) = parse_antigravity_proxied_mcp_title(title) {
        let Some(input) = raw_input else {
            return false;
        };
        let server = input
            .get("ServerName")
            .or_else(|| input.get("serverName"))
            .and_then(Value::as_str);
        let tool_name = input
            .get("ToolName")
            .or_else(|| input.get("toolName"))
            .and_then(Value::as_str);
        return server == Some("cgear") && tool_name == Some(proxied_tool);
    }

    if parse_antigravity_direct_cgear_mcp_title(title).is_some() {
        return true;
    }

    false
}

fn is_valid_mcp_tool_ident(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn parse_antigravity_proxied_mcp_title(title: &str) -> Option<&str> {
    let rest = title.strip_prefix("MCP Tool ")?;
    let tool = rest.strip_suffix('?').unwrap_or(rest);
    is_valid_mcp_tool_ident(tool).then_some(tool)
}

fn parse_antigravity_direct_cgear_mcp_title(title: &str) -> Option<&str> {
    let rest = title.strip_prefix("Run mcp_cgear_")?;
    let tool = rest.strip_suffix('?').unwrap_or(rest);
    is_valid_mcp_tool_ident(tool).then_some(tool)
}

pub fn is_antigravity_user_input_request(tool_call_id: &str) -> bool {
    tool_call_id.starts_with("interaction_")
}

/// Extracts `modes.availableModes[].id` or a `category == "mode"` select config option.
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
            if json_str(option, "category") == Some("mode")
                && json_str(option, "type") == Some("select")
            {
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
        if json_str(option, "category") == Some("mode")
            && json_str(option, "type") == Some("select")
        {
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
    config_options.iter().find_map(|option| {
        if json_str(option, "category") == Some("thought_level")
            && json_str(option, "type") == Some("select")
        {
            let id = json_str(option, "id")?.to_owned();
            Some((id, option))
        } else {
            None
        }
    })
}

pub fn flatten_select_option_values(option: &Value) -> Vec<(String, Option<String>, Option<String>)> {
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

pub fn legacy_antigravity_family(listed: &[String], model: &str) -> Option<String> {
    listed
        .iter()
        .filter(|family| model.starts_with(&format!("{family}-")))
        .max_by_key(|family| family.len())
        .cloned()
}

pub fn default_model_catalog() -> Vec<ProviderModelInfo> {
    vec![ProviderModelInfo {
        id: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
        label: Some("Antigravity default".to_owned()),
        description: Some("Use Antigravity's configured default model".to_owned()),
        options: Vec::new(),
        context_window: None,
        is_default: Some(true),
    }]
}

/// Extracts advertised models and `thought_level` options from an ACP `session/new` response.
pub fn extract_model_catalog(session_response: &Value) -> Vec<ProviderModelInfo> {
    let config_options = session_response
        .get("configOptions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let thinking_option = find_thinking_config_option(config_options).map(|(id, opt)| {
        let values = flatten_select_option_values(opt)
            .into_iter()
            .map(|(v, _, _)| ProviderOptionValue::String(v))
            .collect::<Vec<_>>();
        let default = json_str(opt, "currentValue").map(|v| ProviderOptionValue::String(v.to_owned()));
        ProviderModelOption {
            id,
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

    let mut catalog = Vec::with_capacity(advertised.len() + 1);
    catalog.push(ProviderModelInfo {
        id: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
        label: Some("Antigravity default".to_owned()),
        description: Some(match &current_model {
            Some(m) => format!("Use Antigravity's default model ({m})"),
            None => "Use Antigravity's configured default model".to_owned(),
        }),
        options: thinking_option.clone().into_iter().collect(),
        context_window: None,
        is_default: Some(true),
    });

    for (id, label, description) in advertised {
        if id == ANTIGRAVITY_DEFAULT_MODEL {
            continue;
        }
        catalog.push(ProviderModelInfo {
            id: id.clone(),
            label: label.or(Some(id)),
            description,
            options: thinking_option.clone().into_iter().collect(),
            context_window: None,
            is_default: Some(false),
        });
    }

    catalog
}

fn truncate_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    let prefix: String = text.chars().take(limit.saturating_sub(3)).collect();
    format!("{prefix}...")
}

pub fn extract_user_input_question(request_params: &Value) -> Option<UserInputQuestion> {
    let tool_call = request_params.get("toolCall")?;
    let tool_call_id = json_str(tool_call, "toolCallId")?;
    if !is_antigravity_user_input_request(tool_call_id) {
        return None;
    }
    let options = request_params.get("options")?.as_array()?;
    if options.is_empty() {
        return None;
    }
    let mut parsed_options = Vec::with_capacity(options.len());
    for entry in options {
        let option_id = json_str(entry, "optionId")?.trim();
        if option_id.is_empty() {
            return None;
        }
        let name = json_str(entry, "name")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(option_id);
        let label = truncate_chars(name, QUESTION_LABEL_LIMIT);
        parsed_options.push(UserInputOption {
            label: label.clone(),
            description: label,
            value: Some(option_id.to_owned()),
        });
    }
    let question = json_str(tool_call, "title")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Choose an option.");
    Some(UserInputQuestion {
        id: tool_call_id.to_owned(),
        header: "Question".to_owned(),
        question: truncate_chars(question, QUESTION_TEXT_LIMIT),
        options: parsed_options,
        allow_custom_answer: Some(false),
        multi_select: false,
        is_secret: None,
    })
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

/// Maps an `ApprovalDecision` to the ACP `session/request_permission` response body.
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

/// Maps user-input answers back to an ACP `session/request_permission` response body.
pub fn user_input_response_for_answers(
    tool_call_id: &str,
    options: &[Value],
    answers: Option<&Value>,
) -> Value {
    let raw_answer = answers
        .and_then(Value::as_object)
        .and_then(|map| map.get(tool_call_id))
        .and_then(|val| match val {
            Value::String(s) => Some(s.as_str()),
            Value::Array(arr) => arr.first().and_then(Value::as_str),
            _ => None,
        });

    let Some(value) = raw_answer else {
        return json!({ "outcome": { "outcome": "cancelled" } });
    };

    if let Some(id) = options.iter().find_map(|entry| {
        let id = json_str(entry, "optionId")?;
        if id == value {
            Some(id.to_owned())
        } else {
            None
        }
    }) {
        return json!({ "outcome": { "outcome": "selected", "optionId": id } });
    }

    let matching: Vec<String> = options
        .iter()
        .filter_map(|entry| {
            let id = json_str(entry, "optionId")?;
            let name = json_str(entry, "name")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            if truncate_chars(name, QUESTION_LABEL_LIMIT) == value {
                Some(id.to_owned())
            } else {
                None
            }
        })
        .collect();

    if matching.len() == 1 {
        json!({ "outcome": { "outcome": "selected", "optionId": matching[0] } })
    } else {
        json!({ "outcome": { "outcome": "cancelled" } })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_response_for_decision_does_not_escalate_scope() {
        let always_only = vec![
            json!({ "optionId": "aa", "kind": "allow_always" }),
            json!({ "optionId": "ra", "kind": "reject_always" }),
        ];
        assert_eq!(
            permission_response_for_decision(&always_only, ApprovalDecision::AcceptForSession),
            json!({ "outcome": { "outcome": "cancelled" } })
        );
        assert_eq!(
            permission_response_for_decision(&always_only, ApprovalDecision::Decline),
            json!({ "outcome": { "outcome": "cancelled" } })
        );
        assert_eq!(
            permission_response_for_decision(&always_only, ApprovalDecision::AcceptAlways),
            json!({ "outcome": { "outcome": "selected", "optionId": "aa" } })
        );

        let all_opts = vec![
            json!({ "optionId": "ao", "kind": "allow_once" }),
            json!({ "optionId": "aa", "kind": "allow_always" }),
            json!({ "optionId": "ro", "kind": "reject_once" }),
            json!({ "optionId": "ra", "kind": "reject_always" }),
        ];
        assert_eq!(
            permission_response_for_decision(&all_opts, ApprovalDecision::AcceptForSession),
            json!({ "outcome": { "outcome": "selected", "optionId": "ao" } })
        );
        assert_eq!(
            permission_response_for_decision(&all_opts, ApprovalDecision::Decline),
            json!({ "outcome": { "outcome": "selected", "optionId": "ro" } })
        );
    }
}
