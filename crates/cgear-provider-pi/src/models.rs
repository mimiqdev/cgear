use std::collections::HashSet;

use cgear_contracts::provider::{
    LeadEnforcementLevel, ProviderApprovalCapabilities, ProviderCapabilities, ProviderModelInfo,
    ProviderModelOption, ProviderOptionValue, ProviderSessionCapabilities,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities,
    RuntimePolicyEnforcement,
};
use serde_json::{Map, Value};

use crate::rpc::{PiRpcError, pi_record_bool, pi_record_str, pi_record_u64};

pub const PI_INHERIT_MODEL_SLUG: &str = "default";

pub const PI_THINKING_LEVELS: &[&str] = &[
    "off", "minimal", "low", "medium", "high", "xhigh", "max",
];

pub fn is_pi_thinking_level(value: &str) -> bool {
    PI_THINKING_LEVELS.contains(&value)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PiModelRef {
    pub provider: String,
    pub model_id: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PiReportedModel {
    pub provider: String,
    pub id: String,
    pub name: Option<String>,
    pub reasoning: bool,
    pub thinking_level_map: Option<Map<String, Value>>,
    pub context_window: Option<u64>,
    pub raw: Value,
}

impl PiReportedModel {
    pub fn slug(&self) -> String {
        format!("{}/{}", self.provider, self.id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PiReportedModelLookup {
    Unique(PiModelRef),
    Ambiguous,
    NotFound,
}

fn collect_matching_models(slug: &str, reported: &[PiReportedModel]) -> Vec<PiModelRef> {
    let mut matches: Vec<PiModelRef> = Vec::new();
    let mut seen = HashSet::new();
    for model in reported {
        if model.slug() == slug && seen.insert((model.provider.clone(), model.id.clone())) {
            matches.push(PiModelRef {
                provider: model.provider.clone(),
                model_id: model.id.clone(),
            });
        }
    }
    matches
}

/// Pi provider names and model IDs may both contain `/`, so match strictly against
/// all distinct reported `{provider, id}` entries. Returns `Ambiguous` whenever two
/// or more distinct `(provider, id)` pairs format to the same slug.
pub fn lookup_reported_pi_model(slug: &str, reported: &[PiReportedModel]) -> PiReportedModelLookup {
    let exact = collect_matching_models(slug, reported);
    match exact.len() {
        1 => return PiReportedModelLookup::Unique(exact.into_iter().next().unwrap()),
        n if n >= 2 => return PiReportedModelLookup::Ambiguous,
        _ => {}
    }

    if let Some((base, _suffix)) = slug.rsplit_once(':') {
        let stripped = collect_matching_models(base, reported);
        return match stripped.len() {
            1 => PiReportedModelLookup::Unique(stripped.into_iter().next().unwrap()),
            n if n >= 2 => PiReportedModelLookup::Ambiguous,
            _ => PiReportedModelLookup::NotFound,
        };
    }

    PiReportedModelLookup::NotFound
}

pub fn find_reported_pi_model(slug: &str, reported: &[PiReportedModel]) -> Option<PiModelRef> {
    match lookup_reported_pi_model(slug, reported) {
        PiReportedModelLookup::Unique(found) => Some(found),
        PiReportedModelLookup::Ambiguous | PiReportedModelLookup::NotFound => None,
    }
}

pub fn resolve_pi_model_slug(slug: &str, reported: &[PiReportedModel]) -> Option<PiModelRef> {
    match lookup_reported_pi_model(slug, reported) {
        PiReportedModelLookup::Unique(found) => return Some(found),
        PiReportedModelLookup::Ambiguous => return None,
        PiReportedModelLookup::NotFound => {}
    }
    let separator = slug.find('/')?;
    if separator == 0 || separator == slug.len() - 1 {
        return None;
    }
    Some(PiModelRef {
        provider: slug[..separator].to_owned(),
        model_id: slug[separator + 1..].to_owned(),
    })
}

pub fn parse_available_models(data: &Value) -> Result<Vec<PiReportedModel>, PiRpcError> {
    let models = data
        .as_object()
        .and_then(|o| o.get("models"))
        .and_then(Value::as_array)
        .ok_or_else(|| PiRpcError::Protocol("get_available_models missing models array".into()))?;

    let mut seen = HashSet::new();
    let mut parsed = Vec::with_capacity(models.len());

    for entry in models {
        let provider = pi_record_str(entry, "provider")
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                PiRpcError::Protocol("get_available_models entry missing valid provider".into())
            })?;
        let id = pi_record_str(entry, "id")
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                PiRpcError::Protocol("get_available_models entry missing valid id".into())
            })?;

        // Deduplicate by exact `(provider, id)` tuple so colliding slugs like
        // `(org, team/mini)` and `(org/team, mini)` are both preserved and detected as ambiguous.
        if !seen.insert((provider.to_owned(), id.to_owned())) {
            continue;
        }

        let name = pi_record_str(entry, "name").map(ToOwned::to_owned);
        let reasoning = pi_record_bool(entry, "reasoning").unwrap_or(false);
        let thinking_level_map = entry
            .as_object()
            .and_then(|o| o.get("thinkingLevelMap"))
            .and_then(Value::as_object)
            .cloned();
        let context_window = pi_record_u64(entry, "contextWindow")
            .or_else(|| pi_record_u64(entry, "context_window"));

        parsed.push(PiReportedModel {
            provider: provider.to_owned(),
            id: id.to_owned(),
            name,
            reasoning,
            thinking_level_map,
            context_window,
            raw: entry.clone(),
        });
    }

    Ok(parsed)
}

/// Returns supported thinking levels for a model.
/// `xhigh` and `max` require explicit opt-in via `thinkingLevelMap` so `set_thinking_level` won't fail.
pub fn supported_thinking_levels(model: &PiReportedModel) -> Vec<&'static str> {
    if !model.reasoning {
        return Vec::new();
    }
    PI_THINKING_LEVELS
        .iter()
        .copied()
        .filter(|&level| {
            let mapped = model.thinking_level_map.as_ref().and_then(|m| m.get(level));
            if matches!(mapped, Some(Value::Null)) {
                return false;
            }
            if level == "xhigh" || level == "max" {
                return mapped.is_some();
            }
            true
        })
        .collect()
}

pub fn clamp_thinking_level(input: &str, available: &[&'static str]) -> Option<&'static str> {
    let requested_idx = PI_THINKING_LEVELS.iter().position(|&l| l == input)?;
    if let Some(&exact) = available.iter().find(|&&l| l == input) {
        return Some(exact);
    }
    for &candidate in &PI_THINKING_LEVELS[requested_idx + 1..] {
        if available.contains(&candidate) {
            return Some(candidate);
        }
    }
    for &candidate in PI_THINKING_LEVELS[..requested_idx].iter().rev() {
        if available.contains(&candidate) {
            return Some(candidate);
        }
    }
    available.first().copied()
}

pub fn to_provider_model_info(
    model: &PiReportedModel,
    default_thinking: Option<&str>,
) -> ProviderModelInfo {
    let levels = supported_thinking_levels(model);
    let mut options = Vec::new();
    if !levels.is_empty() {
        let default = default_thinking
            .and_then(|t| clamp_thinking_level(t, &levels))
            .map(|l| ProviderOptionValue::String(l.to_owned()));
        options.push(ProviderModelOption {
            id: "thinking".to_owned(),
            values: levels
                .into_iter()
                .map(|l| ProviderOptionValue::String(l.to_owned()))
                .collect(),
            default,
        });
    }
    let slug = model.slug();
    ProviderModelInfo {
        id: slug.clone(),
        label: Some(model.name.clone().unwrap_or(slug)),
        description: Some(model.provider.clone()),
        options,
        context_window: model.context_window,
        is_default: None,
    }
}

pub fn build_catalog(
    reported: &[PiReportedModel],
    state: Option<&Value>,
) -> Vec<ProviderModelInfo> {
    let active_model = state.and_then(|s| s.as_object()).and_then(|o| o.get("model"));
    let active_provider = active_model.and_then(|m| pi_record_str(m, "provider"));
    let active_id = active_model.and_then(|m| pi_record_str(m, "id"));
    let active_thinking = state.and_then(|s| pi_record_str(s, "thinkingLevel"));

    let default_options = match (active_provider, active_id) {
        (Some(ap), Some(aid)) => reported
            .iter()
            .find(|m| m.provider == ap && m.id == aid)
            .map(|m| to_provider_model_info(m, active_thinking).options)
            .unwrap_or_default(),
        _ => Vec::new(),
    };

    let mut catalog = Vec::with_capacity(reported.len() + 1);
    catalog.push(ProviderModelInfo {
        id: PI_INHERIT_MODEL_SLUG.to_owned(),
        label: Some("Pi default".to_owned()),
        description: Some("Inherit Pi's configured default model".to_owned()),
        options: default_options,
        context_window: None,
        is_default: Some(true),
    });

    for model in reported {
        let is_active = active_provider == Some(model.provider.as_str())
            && active_id == Some(model.id.as_str());
        catalog.push(to_provider_model_info(
            model,
            if is_active { active_thinking } else { None },
        ));
    }

    catalog
}

/// Honest capability declaration for the Pi provider adapter, ported from T3 Code's `capabilities.ts`.
pub fn pi_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            // Restart on mode changes so the extension permission hook holds one immutable policy.
            supports_runtime_mode_switch_in_session: false,
            can_resume_after_restart: true,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: true,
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
        runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
        lead_enforcement: LeadEnforcementLevel::Enforced,
    }
}
