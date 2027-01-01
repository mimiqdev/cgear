//! Standard ACP v1 and strict `_meta.lody` v1 capability negotiation.

use cgear_contracts::provider::{
    LeadEnforcementLevel, ProviderApprovalCapabilities, ProviderCapabilities,
    ProviderCapabilitiesSource, ProviderSessionCapabilities, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RuntimePolicyEnforcement,
};
use serde_json::Value;

/// Wire transport declared by `_meta.lody.steering` (v1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LodySteeringTransport {
    /// Dedicated `_lody/session/steer` JSON-RPC request returning `{ outcome: "injected" | "failed" }`.
    Request,
    /// `session/prompt` request annotated with `_meta.lody.steer = { id }`.
    Prompt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LodySteeringCapability {
    pub transport: LodySteeringTransport,
    pub applied_ack: bool,
}

/// Negotiated `_meta.lody` v1 extension capabilities.
/// Only extensions declaring exact integer `version: 1` are enabled.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LodyCapabilities {
    pub steering: Option<LodySteeringCapability>,
    pub usage: bool,
    pub rate_limits: bool,
    pub compaction: bool,
    pub session_activity: bool,
    pub subagent_events: bool,
    pub fork_at_turn: bool,
    pub worktree_project: bool,
}

/// Exact integer `1` check: rejects floats (`1.0`), strings (`"1"`), booleans, `0`, `2`, etc.
fn has_exact_version_1(entry: Option<&Value>) -> bool {
    entry
        .and_then(Value::as_object)
        .and_then(|obj| obj.get("version"))
        .is_some_and(|v| v.is_u64() && v.as_u64() == Some(1))
}

fn parse_steering(entry: Option<&Value>) -> Option<LodySteeringCapability> {
    if !has_exact_version_1(entry) {
        return None;
    }
    let obj = entry?.as_object()?;
    let transport = match obj.get("transport").and_then(Value::as_str) {
        Some("request") => LodySteeringTransport::Request,
        Some("prompt") => LodySteeringTransport::Prompt,
        _ => return None,
    };
    let applied_ack = transport == LodySteeringTransport::Request;
    Some(LodySteeringCapability {
        transport,
        applied_ack,
    })
}

/// Parses `agentCapabilities._meta.lody` from an ACP `initialize` response.
/// Any missing, malformed, or non-`1` version entry stays disabled.
pub fn parse_lody_capabilities(init_response: &Value) -> LodyCapabilities {
    let Some(lody) = init_response
        .pointer("/agentCapabilities/_meta/lody")
        .and_then(Value::as_object)
    else {
        return LodyCapabilities::default();
    };

    LodyCapabilities {
        steering: parse_steering(lody.get("steering")),
        usage: has_exact_version_1(lody.get("usage")),
        rate_limits: has_exact_version_1(lody.get("rateLimits")),
        compaction: has_exact_version_1(lody.get("compaction")),
        session_activity: has_exact_version_1(lody.get("sessionActivity")),
        subagent_events: has_exact_version_1(lody.get("subagentEvents")),
        fork_at_turn: has_exact_version_1(lody.get("forkAtTurn")),
        worktree_project: has_exact_version_1(lody.get("worktreeProject")),
    }
}

/// Static baseline capabilities for a generic ACP v1 agent prior to `initialize`.
pub fn base_acp_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: false,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: false,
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
            supports_structured_questions: false,
        },
        runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
        lead_enforcement: LeadEnforcementLevel::Advisory,
        emits_compaction_signal: false,
        supports_checkpoint_rewind: false,
        session_activity: false,
        structured_usage: false,
        rate_limits: false,
        subagent_events: false,
        native_fork_at_turn: false,
        source: Some(ProviderCapabilitiesSource::Static),
    }
}

/// Builds negotiated `ProviderCapabilities` and parsed `LodyCapabilities` from `initialize`.
pub fn acp_capabilities_from_initialize(
    init_response: &Value,
) -> (ProviderCapabilities, LodyCapabilities) {
    let lody = parse_lody_capabilities(init_response);
    let mut caps = base_acp_capabilities();

    caps.sessions.can_resume_after_restart = init_response
        .pointer("/agentCapabilities/loadSession")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if let Some(steering) = lody.steering {
        caps.turns.supports_active_steering = true;
        caps.turns.steering_applied_ack = steering.applied_ack;
    }

    caps.structured_usage = lody.usage;
    caps.rate_limits = lody.rate_limits;
    caps.emits_compaction_signal = lody.compaction;
    caps.session_activity = lody.session_activity;
    caps.subagent_events = lody.subagent_events;
    caps.native_fork_at_turn = lody.fork_at_turn;
    caps.source = Some(ProviderCapabilitiesSource::Negotiated);

    (caps, lody)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn base_acp_capabilities_without_lody_meta_keep_all_extensions_false() {
        let init = json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "loadSession": true,
                "promptCapabilities": { "image": true }
            }
        });
        let (caps, lody) = acp_capabilities_from_initialize(&init);
        assert_eq!(caps.source, Some(ProviderCapabilitiesSource::Negotiated));
        assert!(caps.sessions.can_resume_after_restart);
        assert!(!caps.turns.supports_active_steering);
        assert!(!caps.turns.steering_applied_ack);
        assert!(!caps.emits_compaction_signal);
        assert!(!caps.session_activity);
        assert!(!caps.structured_usage);
        assert!(!caps.rate_limits);
        assert!(!caps.subagent_events);
        assert!(!caps.native_fork_at_turn);
        assert_eq!(lody, LodyCapabilities::default());
    }

    #[test]
    fn lody_negotiation_requires_exact_integer_version_1() {
        let init = json!({
            "agentCapabilities": {
                "_meta": {
                    "lody": {
                        "steering": {
                            "version": 1,
                            "transport": "request",
                            "upstreamTurn": "same",
                            "configPolicy": "active"
                        },
                        "usage": { "version": 2 },
                        "rateLimits": { "version": "1" },
                        "compaction": { "version": 1.0 },
                        "sessionActivity": { "version": true },
                        "subagentEvents": { "version": 1 },
                        "forkAtTurn": { "version": 0 },
                        "worktreeProject": { "version": 1 }
                    }
                }
            }
        });
        let (caps, lody) = acp_capabilities_from_initialize(&init);
        assert!(caps.turns.supports_active_steering);
        assert!(caps.turns.steering_applied_ack);
        assert_eq!(
            lody.steering,
            Some(LodySteeringCapability {
                transport: LodySteeringTransport::Request,
                applied_ack: true,
            })
        );
        assert!(!caps.structured_usage);
        assert!(!caps.rate_limits);
        assert!(!caps.emits_compaction_signal);
        assert!(!caps.session_activity);
        assert!(caps.subagent_events);
        assert!(!caps.native_fork_at_turn);
        assert!(lody.worktree_project);
    }

    #[test]
    fn lody_steering_prompt_transport_and_unknown_transport() {
        let prompt_init = json!({
            "agentCapabilities": {
                "_meta": {
                    "lody": {
                        "steering": {
                            "version": 1,
                            "transport": "prompt",
                            "upstreamTurn": "handoff",
                            "configPolicy": "apply"
                        }
                    }
                }
            }
        });
        let (caps, lody) = acp_capabilities_from_initialize(&prompt_init);
        assert!(caps.turns.supports_active_steering);
        assert!(!caps.turns.steering_applied_ack);
        assert_eq!(
            lody.steering.map(|s| s.transport),
            Some(LodySteeringTransport::Prompt)
        );

        let unknown_init = json!({
            "agentCapabilities": {
                "_meta": {
                    "lody": {
                        "steering": { "version": 1, "transport": "method" }
                    }
                }
            }
        });
        let (caps, lody) = acp_capabilities_from_initialize(&unknown_init);
        assert!(!caps.turns.supports_active_steering);
        assert!(lody.steering.is_none());
    }
}
