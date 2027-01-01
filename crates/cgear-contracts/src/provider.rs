use serde::{Deserialize, Serialize};

use crate::ids::ProviderInstanceId;

/// Provider driver identifier. Extensible as additional drivers are ported.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderDriverKind {
    Pi,
    Codex,
    Antigravity,
    ClaudeAgent,
    Acp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimePolicyEnforcement {
    Native,
    ClientBoundary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LeadEnforcementLevel {
    Enforced,
    Advisory,
    #[default]
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderCapabilitiesSource {
    Static,
    Negotiated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSessionCapabilities {
    pub supports_model_switch_in_session: bool,
    pub supports_runtime_mode_switch_in_session: bool,
    pub can_resume_after_restart: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTurnCapabilities {
    pub supports_interrupt: bool,
    pub supports_active_steering: bool,
    #[serde(default)]
    pub steering_applied_ack: bool,
    pub supports_queued_messages: bool,
    pub emits_turn_started: bool,
    pub emits_turn_completed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStreamingCapabilities {
    pub streams_assistant_text: bool,
    pub streams_reasoning: bool,
    pub streams_tool_output: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderToolCapabilities {
    pub emits_tool_started: bool,
    pub emits_tool_completed: bool,
    pub supports_mcp_tools: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderApprovalCapabilities {
    pub supports_command_approval: bool,
    pub supports_file_change_approval: bool,
    pub supports_structured_questions: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub sessions: ProviderSessionCapabilities,
    pub turns: ProviderTurnCapabilities,
    pub streaming: ProviderStreamingCapabilities,
    pub tools: ProviderToolCapabilities,
    pub approvals: ProviderApprovalCapabilities,
    pub runtime_policy_enforcement: RuntimePolicyEnforcement,
    #[serde(default)]
    pub lead_enforcement: LeadEnforcementLevel,
    #[serde(default)]
    pub emits_compaction_signal: bool,
    #[serde(default)]
    pub supports_checkpoint_rewind: bool,
    #[serde(default)]
    pub session_activity: bool,
    #[serde(default)]
    pub structured_usage: bool,
    #[serde(default)]
    pub rate_limits: bool,
    #[serde(default)]
    pub subagent_events: bool,
    #[serde(default)]
    pub native_fork_at_turn: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ProviderCapabilitiesSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ProviderOptionValue {
    String(String),
    Bool(bool),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelOption {
    pub id: String,
    pub values: Vec<ProviderOptionValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<ProviderOptionValue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOptionChoice {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOptionSelection {
    pub id: String,
    pub value: ProviderOptionValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ProviderModelOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSelection {
    pub instance_id: ProviderInstanceId,
    pub model: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ProviderOptionSelection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ProviderStatus {
    Ready,
    Starting,
    Unavailable { reason: String },
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstanceDescriptor {
    pub instance_id: ProviderInstanceId,
    pub driver: ProviderDriverKind,
    pub display_name: String,
    pub enabled: bool,
    pub status: ProviderStatus,
    pub capabilities: ProviderCapabilities,
    #[serde(default)]
    pub models: Vec<ProviderModelInfo>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_capabilities_deserialize_defaults_new_fields_and_omit_none_source() {
        let legacy = serde_json::json!({
            "sessions": {
                "supportsModelSwitchInSession": true,
                "supportsRuntimeModeSwitchInSession": false,
                "canResumeAfterRestart": true
            },
            "turns": {
                "supportsInterrupt": true,
                "supportsActiveSteering": false,
                "supportsQueuedMessages": true,
                "emitsTurnStarted": true,
                "emitsTurnCompleted": true
            },
            "streaming": {
                "streamsAssistantText": true,
                "streamsReasoning": false,
                "streamsToolOutput": true
            },
            "tools": {
                "emitsToolStarted": true,
                "emitsToolCompleted": true,
                "supportsMcpTools": true
            },
            "approvals": {
                "supportsCommandApproval": true,
                "supportsFileChangeApproval": false,
                "supportsStructuredQuestions": false
            },
            "runtimePolicyEnforcement": "native"
        });

        let caps: ProviderCapabilities = serde_json::from_value(legacy).unwrap();
        assert!(!caps.turns.steering_applied_ack);
        assert_eq!(caps.lead_enforcement, LeadEnforcementLevel::Unsupported);
        assert!(!caps.emits_compaction_signal);
        assert!(!caps.supports_checkpoint_rewind);
        assert!(!caps.session_activity);
        assert!(!caps.structured_usage);
        assert!(!caps.rate_limits);
        assert!(!caps.subagent_events);
        assert!(!caps.native_fork_at_turn);
        assert_eq!(caps.source, None);

        let serialized = serde_json::to_value(&caps).unwrap();
        assert!(serialized.get("source").is_none());
        assert_eq!(serialized.get("emitsCompactionSignal"), Some(&serde_json::json!(false)));
        assert_eq!(serialized.get("supportsCheckpointRewind"), Some(&serde_json::json!(false)));

        let mut negotiated = caps.clone();
        negotiated.emits_compaction_signal = true;
        negotiated.source = Some(ProviderCapabilitiesSource::Negotiated);
        let negotiated_json = serde_json::to_value(&negotiated).unwrap();
        assert_eq!(negotiated_json.get("source"), Some(&serde_json::json!("negotiated")));
        let roundtrip: ProviderCapabilities = serde_json::from_value(negotiated_json).unwrap();
        assert_eq!(roundtrip, negotiated);
    }
}
