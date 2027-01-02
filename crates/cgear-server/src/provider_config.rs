//! Per-instance provider configuration resolution, validation, secret redaction,
//! and live rebuild backed by `ServerSettings.providers`.
//!
//! Launch arguments (e.g. `--pi-bin`, `--codex-bin`, `--agy-bin`, `--claude-bin`,
//! `--agy-gemini-dir`, `CGEAR_AGY_GEMINI_DIR`), extra args, and custom environment variables
//! always take precedence over saved [`ServerSettings`]. Replacement adapters are validated
//! and probed before [`cgear_core::ProviderRegistry`] swaps the single instance entry, so
//! failures preserve the existing working instance and leave other instances and active
//! sessions untouched.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    ProviderAdapter, ProviderDriverKind, ProviderInstanceDescriptor, ProviderInstanceId,
    ProviderSettingsEntry, ProviderStatus, ServerSettings,
};
use cgear_core::effect_worker::{
    ProviderInstanceRebuilder, ProviderRefreshError, ProviderRegistry, RebuiltProviderInstance,
    RegisteredProvider,
};
use cgear_provider_acp::AcpProviderAdapter;
use cgear_provider_antigravity::{AntigravityAdapterConfig, AntigravityProviderAdapter};
use cgear_provider_claude::ClaudeAdapter;
use cgear_provider_codex::{CodexAdapterConfig, CodexProviderAdapter};
use cgear_provider_pi::{PiAdapterConfig, PiMcpConfig, PiProviderAdapter};
use serde_json::Value;
use tracing::warn;

use crate::acp_registry::{self, AcpRegistry};

pub use crate::acp_registry::{
    AcpLaunchSpec, merge_acp_agent_configs, parse_acp_agent_arg, resolve_startup_acp_agents,
    validate_acp_agent_configs, validate_acp_instance_id,
};

pub const PI_INSTANCE_ID: &str = "pi";
pub const CODEX_INSTANCE_ID: &str = "codex";
pub const ANTIGRAVITY_INSTANCE_ID: &str = "antigravity";
pub const CLAUDE_INSTANCE_ID: &str = "claude";

pub const DEFAULT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
pub const AGY_GEMINI_DIR_ENV: &str = "CGEAR_AGY_GEMINI_DIR";

/// Environment keys reserved for C-Gear's internal runtime/MCP wiring.
/// User-configured provider `env` entries must never override these.
const RESERVED_INTERNAL_ENV_KEYS: &[&str] = &[
    crate::secrets::launch::LAUNCH_ENV,
    "CGEAR_MCP_URL",
    "CGEAR_MCP_BEARER_TOKEN",
    "CGEAR_EXTRA_MCP_SERVERS",
    "CGEAR_DEVELOPER_INSTRUCTIONS",
    "CGEAR_LEAD_MODE",
    "CGEAR_PI_EXTENSION_PATH",
    "CGEAR_RUNTIME_MODE",
];

pub fn is_reserved_internal_env_key(key: &str) -> bool {
    RESERVED_INTERNAL_ENV_KEYS
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(key))
}

pub fn builtin_driver_for_id(id: &str) -> Option<ProviderDriverKind> {
    match id {
        PI_INSTANCE_ID => Some(ProviderDriverKind::Pi),
        CODEX_INSTANCE_ID => Some(ProviderDriverKind::Codex),
        ANTIGRAVITY_INSTANCE_ID => Some(ProviderDriverKind::Antigravity),
        CLAUDE_INSTANCE_ID => Some(ProviderDriverKind::ClaudeAgent),
        _ => None,
    }
}

pub fn builtin_default_display_name(id: &str) -> &'static str {
    match id {
        PI_INSTANCE_ID => "Pi",
        CODEX_INSTANCE_ID => "Codex",
        ANTIGRAVITY_INSTANCE_ID => "Antigravity",
        CLAUDE_INSTANCE_ID => "Claude",
        _ => "Provider",
    }
}

pub fn is_builtin_provider_id(id: &str) -> bool {
    builtin_driver_for_id(id).is_some()
}

/// Validates a provider instance's `env` map (non-empty keys, no `=`, no NULs, no reserved keys).
pub fn validate_provider_env(
    instance_id: &str,
    env: &BTreeMap<String, String>,
) -> Result<(), String> {
    for (key, value) in env {
        if key.is_empty() || key.contains('=') || key.contains('\0') {
            return Err(format!(
                "Provider `{instance_id}` has invalid environment variable key `{key}`."
            ));
        }
        if is_reserved_internal_env_key(key) {
            return Err(format!(
                "Provider `{instance_id}` cannot override reserved internal environment variable `{key}`."
            ));
        }
        if value.contains('\0') {
            return Err(format!(
                "Provider `{instance_id}` env `{key}` must not contain NUL bytes."
            ));
        }
    }
    Ok(())
}

/// Strips raw `env` maps from every provider entry before returning settings over HTTP.
pub fn redact_provider_env(providers: &mut BTreeMap<String, ProviderSettingsEntry>) {
    for entry in providers.values_mut() {
        entry.env.clear();
    }
}

/// Preserves existing persisted `env` maps when an incoming `PUT /api/settings` `providers`
/// entry omits `env` or sets it to `null`. An explicit `{}` clears the stored `env`.
pub fn preserve_omitted_provider_env(
    incoming_providers: &serde_json::Map<String, Value>,
    existing_providers: &BTreeMap<String, ProviderSettingsEntry>,
) -> Result<serde_json::Map<String, Value>, String> {
    let mut patched = serde_json::Map::with_capacity(incoming_providers.len());
    for (id, value) in incoming_providers {
        let Some(mut entry_obj) = value.as_object().cloned() else {
            return Err(format!("`providers.{id}` must be a JSON object."));
        };
        let env_missing = matches!(entry_obj.get("env"), None | Some(Value::Null));
        if env_missing {
            if let Some(existing) = existing_providers.get(id.trim())
                && !existing.env.is_empty()
            {
                let serialized = serde_json::to_value(&existing.env)
                    .map_err(|err| format!("Failed to preserve env for `{id}`: {err}"))?;
                entry_obj.insert("env".to_owned(), serialized);
            } else {
                entry_obj.remove("env");
            }
        }
        patched.insert(id.clone(), Value::Object(entry_obj));
    }
    Ok(patched)
}

/// Reconciles only `enabled` and `display_name` on already-registered built-in providers
/// without touching adapters, executables, args, env, or custom ACP entries.
/// Used on default servers where `--allow-provider-path-refresh` is not enabled.
pub fn sync_builtin_enabled_only(registry: &ProviderRegistry, settings: &ServerSettings) {
    for raw_id in [
        PI_INSTANCE_ID,
        CODEX_INSTANCE_ID,
        ANTIGRAVITY_INSTANCE_ID,
        CLAUDE_INSTANCE_ID,
    ] {
        let id = ProviderInstanceId::new(raw_id);
        let Some(cur) = registry.get(&id) else {
            continue;
        };
        let entry = settings.providers.get(raw_id);
        let desired_enabled = entry.map(|e| e.enabled).unwrap_or(true);
        let desired_display = entry
            .and_then(|e| e.display_name.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| builtin_default_display_name(raw_id).to_owned());
        if cur.enabled != desired_enabled || cur.display_name != desired_display {
            registry.register(cur.adapter, desired_display, desired_enabled);
        }
    }
}

/// Returns `true` when `settings.providers` specifies an executable/launch override
/// (`command`, `args`, `env`, or `options.gemini_dir`) targeting a built-in provider.
/// Metadata-only preferences (`enabled`, `display_name`, `default_model`) do not require
/// `--allow-provider-path-refresh`.
pub fn has_builtin_settings_override(
    instance_id: &ProviderInstanceId,
    settings: &ServerSettings,
) -> bool {
    if !is_builtin_provider_id(instance_id.as_str()) {
        return false;
    }
    let Some(entry) = settings.providers.get(instance_id.as_str()) else {
        return false;
    };
    has_non_empty(&entry.command)
        || !entry.args.is_empty()
        || !entry.env.is_empty()
        || has_non_empty(&entry.options.gemini_dir)
}

/// Applies `ServerSettings.providers[id].default_model` onto a model list when it matches
/// an existing model ID, marking that model `is_default = Some(true)` and clearing others.
pub fn apply_configured_default_model_to_models(
    instance_id: &str,
    models: &mut [cgear_contracts::ProviderModelInfo],
    settings: &ServerSettings,
) {
    let Some(configured) = settings
        .providers
        .get(instance_id)
        .and_then(|e| e.default_model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    if models.iter().any(|m| m.id == configured) {
        for model in models.iter_mut() {
            model.is_default = Some(model.id == configured);
        }
    }
}

/// Applies configured `default_model` overrides to a single [`ProviderInstanceDescriptor`].
pub fn apply_configured_default_model(
    descriptor: &mut ProviderInstanceDescriptor,
    settings: &ServerSettings,
) {
    apply_configured_default_model_to_models(
        descriptor.instance_id.as_str(),
        &mut descriptor.models,
        settings,
    );
}

/// Applies configured `default_model` overrides across a list of provider descriptors.
pub fn apply_configured_default_models_to_descriptors(
    descriptors: &mut [ProviderInstanceDescriptor],
    settings: &ServerSettings,
) {
    for descriptor in descriptors.iter_mut() {
        apply_configured_default_model(descriptor, settings);
    }
}

/// Returns `true` when any provider configuration or LayerFS path field changed.
pub fn provider_settings_changed(current: &ServerSettings, next: &ServerSettings) -> bool {
    current.providers != next.providers
        || current.layerfs_bin != next.layerfs_bin
        || current.layerfs_root != next.layerfs_root
}

/// Validates and trims every provider entry and optional LayerFS paths on save.
pub fn sanitize_server_settings_paths(settings: &mut ServerSettings) -> Result<(), String> {
    settings.layerfs_bin =
        normalize_optional_setting_path("layerfsBin", settings.layerfs_bin.take(), true)?;
    settings.layerfs_root =
        normalize_optional_setting_path("layerfsRoot", settings.layerfs_root.take(), false)?;

    for (id, entry) in &mut settings.providers {
        if id.is_empty() || id != id.trim() {
            return Err(format!(
                "Provider instance ID `{id}` must be non-empty and must not have surrounding whitespace."
            ));
        }
        if let Some(expected_driver) = builtin_driver_for_id(id) {
            if entry.driver != expected_driver {
                return Err(format!(
                    "Built-in provider `{id}` must use matching driver."
                ));
            }
            entry.display_name =
                normalize_optional_setting_path(&format!("providers.{id}.displayName"), entry.display_name.take(), false)?;
            entry.command = normalize_optional_setting_path(
                &format!("providers.{id}.command"),
                entry.command.take(),
                true,
            )?;
            for arg in &entry.args {
                if arg.contains('\0') {
                    return Err(format!("Provider `{id}` args must not contain NUL bytes."));
                }
            }
            validate_provider_env(id, &entry.env)?;
            entry.default_model = entry
                .default_model
                .take()
                .map(|m| m.trim().to_owned())
                .filter(|m| !m.is_empty());
            if let Some(ref model) = entry.default_model
                && model.contains('\0')
            {
                return Err(format!(
                    "Provider `{id}` `defaultModel` must not contain NUL bytes."
                ));
            }
            if entry.options.gemini_dir.is_some() {
                if id != ANTIGRAVITY_INSTANCE_ID {
                    return Err(format!(
                        "`providers.{id}.options.geminiDir` is only supported on `{ANTIGRAVITY_INSTANCE_ID}`."
                    ));
                }
                entry.options.gemini_dir = normalize_optional_setting_path(
                    "providers.antigravity.options.geminiDir",
                    entry.options.gemini_dir.take(),
                    false,
                )?;
            }
        } else {
            acp_registry::sanitize_acp_provider_entry(id, entry)?;
        }
    }
    Ok(())
}

/// Validates a single optional path setting against NUL bytes, control characters,
/// and (for executables) leading `-` option prefixes.
pub fn normalize_optional_setting_path(
    field: &str,
    value: Option<String>,
    reject_leading_dash: bool,
) -> Result<Option<String>, String> {
    let Some(raw) = value else {
        return Ok(None);
    };
    if raw.contains('\0') || raw.chars().any(char::is_control) {
        return Err(format!(
            "`{field}` must not contain NUL or control characters."
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if reject_leading_dash && trimmed.starts_with('-') {
        return Err(format!("`{field}` must not start with `-`."));
    }
    Ok(Some(trimmed.to_owned()))
}

fn has_non_empty(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|s| !s.trim().is_empty())
}

fn is_default_instance(instance_id: &ProviderInstanceId, expected: &str) -> bool {
    instance_id.as_str() == expected
}

fn merge_provider_env(
    startup_env: &BTreeMap<String, String>,
    saved_env: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, String> {
    let mut merged = BTreeMap::new();
    if let Some(saved) = saved_env {
        for (k, v) in saved {
            if !is_reserved_internal_env_key(k) {
                merged.insert(k.clone(), v.clone());
            }
        }
    }
    for (k, v) in startup_env {
        merged.insert(k.clone(), v.clone());
    }
    merged
}

fn merge_provider_args(startup_args: &[String], saved_args: Option<&[String]>) -> Vec<String> {
    let mut merged = Vec::new();
    if let Some(saved) = saved_args {
        merged.extend(saved.iter().cloned());
    }
    merged.extend(startup_args.iter().cloned());
    merged
}

/// Startup launch specification for a Pi provider instance.
#[derive(Debug, Clone)]
pub struct PiLaunchSpec {
    pub instance_id: ProviderInstanceId,
    /// Explicit CLI override (e.g. `--pi-bin`). Takes priority over `ServerSettings.providers["pi"].command`.
    pub launch_binary_override: Option<String>,
    pub default_binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub mcp: Option<PiMcpConfig>,
    pub extension_cache_dir: PathBuf,
    pub request_timeout: Duration,
    pub probe_timeout: Duration,
    /// Whether `ServerSettings.providers["pi"]` applies to this instance.
    pub apply_server_settings: bool,
}

impl PiLaunchSpec {
    pub fn from_startup(
        instance_id: ProviderInstanceId,
        launch_binary_override: Option<String>,
        extension_cache_dir: PathBuf,
    ) -> Self {
        let apply_server_settings = is_default_instance(&instance_id, PI_INSTANCE_ID);
        Self {
            instance_id,
            launch_binary_override,
            default_binary: "pi".to_owned(),
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            mcp: None,
            extension_cache_dir,
            request_timeout: cgear_provider_pi::DEFAULT_REQUEST_TIMEOUT,
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
            apply_server_settings,
        }
    }

    pub fn with_default_binary(mut self, binary: impl Into<String>) -> Self {
        self.default_binary = binary.into();
        self
    }

    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    pub fn with_env(mut self, env: BTreeMap<String, String>) -> Self {
        self.env = env;
        self
    }

    pub fn with_mcp(mut self, mcp: Option<PiMcpConfig>) -> Self {
        self.mcp = mcp;
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    pub fn with_probe_timeout(mut self, timeout: Duration) -> Self {
        self.probe_timeout = timeout;
        self
    }

    pub fn with_apply_server_settings(mut self, apply: bool) -> Self {
        self.apply_server_settings = apply;
        self
    }
}

/// Startup launch specification for a Codex provider instance.
#[derive(Debug, Clone)]
pub struct CodexLaunchSpec {
    pub instance_id: ProviderInstanceId,
    /// Explicit CLI override (e.g. `--codex-bin`). Takes priority over `ServerSettings.providers["codex"].command`.
    pub launch_binary_override: Option<String>,
    pub default_binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub request_timeout: Duration,
    pub initialize_timeout: Duration,
    pub model_list_timeout: Duration,
    pub probe_timeout: Duration,
    /// Whether `ServerSettings.providers["codex"]` applies to this instance.
    pub apply_server_settings: bool,
}

impl CodexLaunchSpec {
    pub fn from_startup(
        instance_id: ProviderInstanceId,
        launch_binary_override: Option<String>,
    ) -> Self {
        let apply_server_settings = is_default_instance(&instance_id, CODEX_INSTANCE_ID);
        Self {
            instance_id,
            launch_binary_override,
            default_binary: "codex".to_owned(),
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            request_timeout: cgear_provider_codex::DEFAULT_REQUEST_TIMEOUT,
            initialize_timeout: cgear_provider_codex::DEFAULT_INITIALIZE_TIMEOUT,
            model_list_timeout: Duration::from_secs(10),
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
            apply_server_settings,
        }
    }

    pub fn with_default_binary(mut self, binary: impl Into<String>) -> Self {
        self.default_binary = binary.into();
        self
    }

    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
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

    pub fn with_probe_timeout(mut self, timeout: Duration) -> Self {
        self.probe_timeout = timeout;
        self
    }

    pub fn with_apply_server_settings(mut self, apply: bool) -> Self {
        self.apply_server_settings = apply;
        self
    }
}

/// Startup launch specification for an Antigravity provider instance.
#[derive(Debug, Clone)]
pub struct AntigravityLaunchSpec {
    pub instance_id: ProviderInstanceId,
    /// Explicit CLI override (e.g. `--agy-bin`). Takes priority over `ServerSettings.providers["antigravity"].command`.
    pub launch_binary_override: Option<String>,
    pub default_binary: String,
    /// Explicit profile override (e.g. `--agy-gemini-dir` or `CGEAR_AGY_GEMINI_DIR`).
    pub launch_gemini_dir_override: Option<PathBuf>,
    pub log_file: Option<PathBuf>,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub request_timeout: Duration,
    pub probe_timeout: Duration,
    /// Whether `ServerSettings.providers["antigravity"]` applies to this instance.
    pub apply_server_settings: bool,
}

impl AntigravityLaunchSpec {
    pub fn from_startup(
        instance_id: ProviderInstanceId,
        launch_binary_override: Option<String>,
        launch_gemini_dir_override: Option<PathBuf>,
    ) -> Self {
        let apply_server_settings = is_default_instance(&instance_id, ANTIGRAVITY_INSTANCE_ID);
        Self {
            instance_id,
            launch_binary_override,
            default_binary: "agy".to_owned(),
            launch_gemini_dir_override,
            log_file: None,
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            request_timeout: cgear_provider_antigravity::DEFAULT_REQUEST_TIMEOUT,
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
            apply_server_settings,
        }
    }

    pub fn with_default_binary(mut self, binary: impl Into<String>) -> Self {
        self.default_binary = binary.into();
        self
    }

    pub fn with_log_file(mut self, log_file: Option<PathBuf>) -> Self {
        self.log_file = log_file;
        self
    }

    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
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

    pub fn with_probe_timeout(mut self, timeout: Duration) -> Self {
        self.probe_timeout = timeout;
        self
    }

    pub fn with_apply_server_settings(mut self, apply: bool) -> Self {
        self.apply_server_settings = apply;
        self
    }
}

/// Startup launch specification for a Claude Code provider instance.
#[derive(Debug, Clone)]
pub struct ClaudeLaunchSpec {
    pub instance_id: ProviderInstanceId,
    /// Explicit CLI override (e.g. `--claude-bin`).
    pub launch_binary_override: Option<String>,
    pub default_binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub probe_timeout: Duration,
    /// Whether `ServerSettings.providers["claude"]` applies to this instance.
    pub apply_server_settings: bool,
}

impl ClaudeLaunchSpec {
    pub fn from_startup(
        instance_id: ProviderInstanceId,
        launch_binary_override: Option<String>,
    ) -> Self {
        let apply_server_settings = is_default_instance(&instance_id, CLAUDE_INSTANCE_ID);
        Self {
            instance_id,
            launch_binary_override,
            default_binary: "claude".to_owned(),
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
            apply_server_settings,
        }
    }

    pub fn with_default_binary(mut self, binary: impl Into<String>) -> Self {
        self.default_binary = binary.into();
        self
    }

    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    pub fn with_env(mut self, env: BTreeMap<String, String>) -> Self {
        self.env = env;
        self
    }

    pub fn with_probe_timeout(mut self, timeout: Duration) -> Self {
        self.probe_timeout = timeout;
        self
    }

    pub fn with_apply_server_settings(mut self, apply: bool) -> Self {
        self.apply_server_settings = apply;
        self
    }
}

/// Typed per-instance launch configuration retained for safe explicit refreshes.
#[derive(Debug, Clone)]
pub enum ProviderLaunchSpec {
    Pi(PiLaunchSpec),
    Codex(CodexLaunchSpec),
    Antigravity(AntigravityLaunchSpec),
    Claude(ClaudeLaunchSpec),
    Acp(AcpLaunchSpec),
}

impl ProviderLaunchSpec {
    pub fn instance_id(&self) -> &ProviderInstanceId {
        match self {
            Self::Pi(spec) => &spec.instance_id,
            Self::Codex(spec) => &spec.instance_id,
            Self::Antigravity(spec) => &spec.instance_id,
            Self::Claude(spec) => &spec.instance_id,
            Self::Acp(spec) => &spec.instance_id,
        }
    }

    pub fn driver(&self) -> ProviderDriverKind {
        match self {
            Self::Pi(_) => ProviderDriverKind::Pi,
            Self::Codex(_) => ProviderDriverKind::Codex,
            Self::Antigravity(_) => ProviderDriverKind::Antigravity,
            Self::Claude(_) => ProviderDriverKind::ClaudeAgent,
            Self::Acp(_) => ProviderDriverKind::Acp,
        }
    }
}

fn resolve_binary_path(
    instance_id: &ProviderInstanceId,
    field: &str,
    launch_override: Option<&String>,
    saved_setting: Option<&String>,
    default_binary: &str,
    apply_server_settings: bool,
) -> Result<String, ProviderRefreshError> {
    let saved_norm = if apply_server_settings {
        normalize_optional_setting_path(field, saved_setting.cloned(), true).map_err(|reason| {
            ProviderRefreshError::InvalidConfig {
                instance_id: instance_id.clone(),
                reason,
            }
        })?
    } else {
        None
    };

    if let Some(launch) = launch_override {
        let launch_norm = normalize_optional_setting_path(field, Some(launch.clone()), true)
            .map_err(|reason| ProviderRefreshError::InvalidConfig {
                instance_id: instance_id.clone(),
                reason,
            })?
            .ok_or_else(|| ProviderRefreshError::InvalidConfig {
                instance_id: instance_id.clone(),
                reason: format!("launch override for `{field}` must not be empty."),
            })?;
        if let Some(saved) = saved_norm.as_deref()
            && saved != launch_norm
        {
            warn!(
                instance_id = %instance_id,
                field,
                "saved setting ignored because startup launch override takes precedence"
            );
        }
        return Ok(launch_norm);
    }

    if let Some(saved) = saved_norm {
        return Ok(saved);
    }

    normalize_optional_setting_path(field, Some(default_binary.to_owned()), true)
        .map_err(|reason| ProviderRefreshError::InvalidConfig {
            instance_id: instance_id.clone(),
            reason,
        })?
        .ok_or_else(|| ProviderRefreshError::InvalidConfig {
            instance_id: instance_id.clone(),
            reason: format!("default binary for `{field}` must not be empty."),
        })
}

fn resolve_gemini_dir(
    spec: &AntigravityLaunchSpec,
    settings: &ServerSettings,
) -> Result<Option<PathBuf>, ProviderRefreshError> {
    let saved_raw = if spec.apply_server_settings {
        settings
            .providers
            .get(spec.instance_id.as_str())
            .and_then(|entry| entry.options.gemini_dir.clone())
    } else {
        None
    };
    let saved_norm =
        normalize_optional_setting_path("providers.antigravity.options.geminiDir", saved_raw, false)
            .map_err(|reason| ProviderRefreshError::InvalidConfig {
                instance_id: spec.instance_id.clone(),
                reason,
            })?;

    let env_override = spec
        .env
        .get(AGY_GEMINI_DIR_ENV)
        .filter(|value| !value.trim().is_empty())
        .map(|value| value.trim().to_owned());

    let effective = if let Some(ref launch_dir) = spec.launch_gemini_dir_override {
        let launch_str = launch_dir.to_string_lossy().into_owned();
        let launch_norm =
            normalize_optional_setting_path(AGY_GEMINI_DIR_ENV, Some(launch_str), false)
                .map_err(|reason| ProviderRefreshError::InvalidConfig {
                    instance_id: spec.instance_id.clone(),
                    reason,
                })?
                .ok_or_else(|| ProviderRefreshError::InvalidConfig {
                    instance_id: spec.instance_id.clone(),
                    reason: format!("launch override `{AGY_GEMINI_DIR_ENV}` must not be empty."),
                })?;
        if let Some(saved) = saved_norm.as_deref()
            && saved != launch_norm
        {
            warn!(
                instance_id = %spec.instance_id,
                field = "options.geminiDir",
                "saved setting ignored because startup launch override takes precedence"
            );
        }
        Some(PathBuf::from(launch_norm))
    } else if let Some(env_dir) = env_override {
        let env_norm = normalize_optional_setting_path(AGY_GEMINI_DIR_ENV, Some(env_dir), false)
            .map_err(|reason| ProviderRefreshError::InvalidConfig {
                instance_id: spec.instance_id.clone(),
                reason,
            })?;
        if let (Some(effective_env), Some(saved)) = (env_norm.as_deref(), saved_norm.as_deref())
            && saved != effective_env
        {
            warn!(
                instance_id = %spec.instance_id,
                field = "options.geminiDir",
                "saved setting ignored because custom environment override takes precedence"
            );
        }
        env_norm.map(PathBuf::from)
    } else {
        saved_norm.map(PathBuf::from)
    };

    if let Some(ref dir) = effective
        && let Ok(meta) = std::fs::metadata(dir)
        && !meta.is_dir()
    {
        return Err(ProviderRefreshError::InvalidConfig {
            instance_id: spec.instance_id.clone(),
            reason: format!(
                "Antigravity Gemini dir `{}` exists and is not a directory.",
                dir.display()
            ),
        });
    }

    Ok(effective)
}

/// Resolves the effective [`PiAdapterConfig`] preserving launch arg and env precedence.
pub fn resolve_pi_config(
    spec: &PiLaunchSpec,
    settings: &ServerSettings,
) -> Result<PiAdapterConfig, ProviderRefreshError> {
    let saved_entry = spec
        .apply_server_settings
        .then(|| settings.providers.get(spec.instance_id.as_str()))
        .flatten();
    let mut binary_path = resolve_binary_path(
        &spec.instance_id,
        "providers.pi.command",
        spec.launch_binary_override.as_ref(),
        saved_entry.and_then(|e| e.command.as_ref()),
        &spec.default_binary,
        spec.apply_server_settings,
    )?;
    let extra_args = merge_provider_args(&spec.extra_args, saved_entry.map(|e| e.args.as_slice()));
    let mut env = merge_provider_env(&spec.env, saved_entry.map(|e| &e.env));
    if crate::secrets::launch::has_references(&env)
        && let Ok(resolved) = cgear_provider_pi::resolve_pi_binary_from_path_and_shims(&binary_path, &env)
    {
        binary_path = resolved.path.to_string_lossy().into_owned();
    }
    crate::secrets::launch::prepare(&mut binary_path, &mut env);
    let mut config = PiAdapterConfig::new(spec.instance_id.clone())
        .with_binary_path(binary_path)
        .with_extra_args(extra_args)
        .with_env(env)
        .with_extension_cache_dir(spec.extension_cache_dir.clone())
        .with_request_timeout(spec.request_timeout);
    if let Some(ref mcp) = spec.mcp {
        config = config.with_mcp(mcp.clone());
    }
    Ok(config)
}

/// Resolves the effective [`CodexAdapterConfig`] preserving launch arg and env precedence.
pub fn resolve_codex_config(
    spec: &CodexLaunchSpec,
    settings: &ServerSettings,
) -> Result<CodexAdapterConfig, ProviderRefreshError> {
    let saved_entry = spec
        .apply_server_settings
        .then(|| settings.providers.get(spec.instance_id.as_str()))
        .flatten();
    let mut binary_path = resolve_binary_path(
        &spec.instance_id,
        "providers.codex.command",
        spec.launch_binary_override.as_ref(),
        saved_entry.and_then(|e| e.command.as_ref()),
        &spec.default_binary,
        spec.apply_server_settings,
    )?;
    let extra_args = merge_provider_args(&spec.extra_args, saved_entry.map(|e| e.args.as_slice()));
    let mut env = merge_provider_env(&spec.env, saved_entry.map(|e| &e.env));
    crate::secrets::launch::prepare(&mut binary_path, &mut env);
    Ok(CodexAdapterConfig::new(spec.instance_id.clone())
        .with_binary_path(binary_path)
        .with_extra_args(extra_args)
        .with_env(env)
        .with_request_timeout(spec.request_timeout)
        .with_initialize_timeout(spec.initialize_timeout)
        .with_model_list_timeout(spec.model_list_timeout))
}

/// Resolves the effective [`AntigravityAdapterConfig`] preserving launch arg and env precedence.
pub fn resolve_antigravity_config(
    spec: &AntigravityLaunchSpec,
    settings: &ServerSettings,
) -> Result<AntigravityAdapterConfig, ProviderRefreshError> {
    let saved_entry = spec
        .apply_server_settings
        .then(|| settings.providers.get(spec.instance_id.as_str()))
        .flatten();
    let mut binary_path = resolve_binary_path(
        &spec.instance_id,
        "providers.antigravity.command",
        spec.launch_binary_override.as_ref(),
        saved_entry.and_then(|e| e.command.as_ref()),
        &spec.default_binary,
        spec.apply_server_settings,
    )?;
    let gemini_dir = resolve_gemini_dir(spec, settings)?;
    let extra_args = merge_provider_args(&spec.extra_args, saved_entry.map(|e| e.args.as_slice()));
    let mut env = merge_provider_env(&spec.env, saved_entry.map(|e| &e.env));
    crate::secrets::launch::prepare(&mut binary_path, &mut env);
    let mut config = AntigravityAdapterConfig::new(spec.instance_id.clone())
        .with_binary_path(binary_path)
        .with_extra_args(extra_args)
        .with_env(env)
        .with_request_timeout(spec.request_timeout);
    if let Some(dir) = gemini_dir {
        config = config.with_gemini_dir(dir);
    }
    if let Some(ref log_file) = spec.log_file {
        config = config.with_log_file(log_file.clone());
    }
    Ok(config)
}

/// Resolves the effective [`ClaudeAdapter`] launch fields preserving CLI override precedence.
pub fn resolve_claude_config(
    spec: &ClaudeLaunchSpec,
    settings: &ServerSettings,
) -> Result<(String, Vec<String>, BTreeMap<String, String>), ProviderRefreshError> {
    let saved_entry = spec
        .apply_server_settings
        .then(|| settings.providers.get(spec.instance_id.as_str()))
        .flatten();
    let mut binary_path = resolve_binary_path(
        &spec.instance_id,
        "providers.claude.command",
        spec.launch_binary_override.as_ref(),
        saved_entry.and_then(|e| e.command.as_ref()),
        &spec.default_binary,
        spec.apply_server_settings,
    )?;
    let extra_args = merge_provider_args(&spec.extra_args, saved_entry.map(|e| e.args.as_slice()));
    let mut env = merge_provider_env(&spec.env, saved_entry.map(|e| &e.env));
    crate::secrets::launch::prepare(&mut binary_path, &mut env);
    Ok((binary_path, extra_args, env))
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(crate) fn validate_binary_candidate(
    instance_id: &ProviderInstanceId,
    binary_path: &str,
    env: &BTreeMap<String, String>,
) -> Result<(), ProviderRefreshError> {
    let has_separator = binary_path.chars().any(std::path::is_separator);
    if has_separator {
        let path = Path::new(binary_path);
        let meta = std::fs::metadata(path).map_err(|err| ProviderRefreshError::InvalidConfig {
            instance_id: instance_id.clone(),
            reason: format!("Configured binary `{binary_path}` is not accessible: {err}"),
        })?;
        if !meta.is_file() {
            return Err(ProviderRefreshError::InvalidConfig {
                instance_id: instance_id.clone(),
                reason: format!("Configured binary `{binary_path}` is not a regular file."),
            });
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o111 == 0 {
                return Err(ProviderRefreshError::InvalidConfig {
                    instance_id: instance_id.clone(),
                    reason: format!("Configured binary `{binary_path}` is not executable."),
                });
            }
        }
        return Ok(());
    }

    let path_var = env
        .get("PATH")
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"));
    if let Some(paths) = path_var {
        for dir in std::env::split_paths(&paths) {
            if is_executable_file(&dir.join(binary_path)) {
                return Ok(());
            }
        }
    }
    Err(ProviderRefreshError::ProbeFailed {
        instance_id: instance_id.clone(),
        reason: format!("Configured binary `{binary_path}` was not found on PATH."),
    })
}

pub(crate) fn ensure_probe_ready(
    instance_id: &ProviderInstanceId,
    status: ProviderStatus,
) -> Result<ProviderStatus, ProviderRefreshError> {
    match status {
        ProviderStatus::Ready | ProviderStatus::Starting => Ok(status),
        ProviderStatus::Unavailable { reason } => Err(ProviderRefreshError::ProbeFailed {
            instance_id: instance_id.clone(),
            reason,
        }),
        ProviderStatus::Error { message } => Err(ProviderRefreshError::ProbeFailed {
            instance_id: instance_id.clone(),
            reason: message,
        }),
    }
}

fn build_builtin_adapter_unprobed(
    spec: &ProviderLaunchSpec,
    settings: &ServerSettings,
) -> Result<Arc<dyn ProviderAdapter>, ProviderRefreshError> {
    match spec {
        ProviderLaunchSpec::Pi(pi_spec) => Ok(Arc::new(PiProviderAdapter::new(
            resolve_pi_config(pi_spec, settings)?,
        ))),
        ProviderLaunchSpec::Codex(codex_spec) => Ok(Arc::new(CodexProviderAdapter::new(
            resolve_codex_config(codex_spec, settings)?,
        ))),
        ProviderLaunchSpec::Antigravity(agy_spec) => Ok(Arc::new(AntigravityProviderAdapter::new(
            resolve_antigravity_config(agy_spec, settings)?,
        ))),
        ProviderLaunchSpec::Claude(claude_spec) => {
            let (binary_path, extra_args, env) = resolve_claude_config(claude_spec, settings)?;
            Ok(Arc::new(
                ClaudeAdapter::new(claude_spec.instance_id.clone(), binary_path)
                    .with_extra_args(extra_args)
                    .with_extra_env(env),
            ))
        }
        ProviderLaunchSpec::Acp(acp_spec) => Ok(Arc::new(AcpProviderAdapter::new(
            acp_spec.to_adapter_config(),
        ))),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SpecSource {
    Cli,
    Persisted,
}

/// [`ProviderInstanceRebuilder`] backed by per-instance startup [`ProviderLaunchSpec`]s
/// and a dedicated [`AcpRegistry`] providing a single revision lock across built-in and
/// custom ACP providers.
#[derive(Clone, Default)]
pub struct ConfiguredProviderRebuilder {
    specs: Arc<RwLock<HashMap<ProviderInstanceId, (ProviderLaunchSpec, SpecSource)>>>,
    acp: AcpRegistry,
}

impl ConfiguredProviderRebuilder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn acp_registry(&self) -> &AcpRegistry {
        &self.acp
    }

    pub fn current_settings_revision(&self) -> u64 {
        self.acp.current_settings_revision()
    }

    pub fn next_settings_revision(&self) -> u64 {
        self.acp.next_settings_revision()
    }

    pub fn generation(&self, instance_id: &ProviderInstanceId) -> u64 {
        self.acp.generation(instance_id)
    }

    pub fn register(&self, spec: ProviderLaunchSpec) {
        if let ProviderLaunchSpec::Acp(acp_spec) = spec {
            self.acp.register_persisted(acp_spec);
            return;
        }
        let mut map = self.specs.write().expect("provider specs lock poisoned");
        map.insert(spec.instance_id().clone(), (spec, SpecSource::Cli));
    }

    /// Registers a persisted-only built-in spec (e.g. `claude` loaded from
    /// `ServerSettings.providers` when `--claude-bin` was not supplied on the CLI).
    pub fn register_persisted(&self, spec: ProviderLaunchSpec) {
        if let ProviderLaunchSpec::Acp(acp_spec) = spec {
            self.acp.register_persisted(acp_spec);
            return;
        }
        let mut map = self.specs.write().expect("provider specs lock poisoned");
        let id = spec.instance_id().clone();
        if matches!(map.get(&id), Some((_, SpecSource::Cli))) {
            return;
        }
        map.insert(id, (spec, SpecSource::Persisted));
    }

    /// Registers a startup CLI ACP spec whose `instance_id` takes precedence over persisted settings.
    pub fn register_cli_acp(&self, spec: AcpLaunchSpec) {
        self.acp.register_cli(spec);
    }

    /// Registers a persisted ACP spec loaded from `ServerSettings.providers`.
    pub fn register_persisted_acp(&self, spec: AcpLaunchSpec) {
        self.acp.register_persisted(spec);
    }

    pub fn with_spec(self, spec: ProviderLaunchSpec) -> Self {
        self.register(spec);
        self
    }

    pub fn get(&self, instance_id: &ProviderInstanceId) -> Option<ProviderLaunchSpec> {
        if let Some(acp_spec) = self.acp.get(instance_id) {
            return Some(ProviderLaunchSpec::Acp(acp_spec));
        }
        let map = self.specs.read().expect("provider specs lock poisoned");
        map.get(instance_id).map(|(spec, _)| spec.clone())
    }

    pub fn remove(&self, instance_id: &ProviderInstanceId) -> Option<ProviderLaunchSpec> {
        if let Some(acp_spec) = self.acp.remove(instance_id) {
            return Some(ProviderLaunchSpec::Acp(acp_spec));
        }
        let mut map = self.specs.write().expect("provider specs lock poisoned");
        map.remove(instance_id).map(|(spec, _)| spec)
    }

    /// Reconciles persisted `ServerSettings.providers` (both built-ins and custom ACP entries).
    pub fn rebuild_providers(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
    ) -> Result<(), ProviderRefreshError> {
        let rev = self.next_settings_revision();
        let _ = self.rebuild_providers_for_revision(registry, settings, rev)?;
        Ok(())
    }

    /// Reconciles persisted `ServerSettings.providers` under a single serialized revision lock.
    /// Returns `Ok(false)` when `snapshot_revision` is older than the latest applied revision.
    ///
    /// Built-in providers reconcile only their `enabled` state and `display_name` immediately;
    /// their executable/args/env/options changes take effect only on explicit refresh
    /// (`rebuild_instance`) so an unvalidated save never clobbers a working live adapter.
    /// Persisted-only `claude` entries (no `--claude-bin`) are unregistered when deleted.
    pub fn rebuild_providers_for_revision(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
        snapshot_revision: u64,
    ) -> Result<bool, ProviderRefreshError> {
        self.acp.reconcile_settings_with_builtins_at_revision(
            registry,
            settings,
            snapshot_revision,
            |applied_builtins| {
                let mut specs = self.specs.write().expect("provider specs lock poisoned");
                let mut changed_ids = Vec::new();
                let claude_id = ProviderInstanceId::new(CLAUDE_INSTANCE_ID);

                match settings.providers.get(CLAUDE_INSTANCE_ID) {
                    Some(claude_entry)
                        if claude_entry.driver == ProviderDriverKind::ClaudeAgent =>
                    {
                        if !specs.contains_key(&claude_id) {
                            specs.insert(
                                claude_id.clone(),
                                (
                                    ProviderLaunchSpec::Claude(ClaudeLaunchSpec::from_startup(
                                        claude_id.clone(),
                                        None,
                                    )),
                                    SpecSource::Persisted,
                                ),
                            );
                        }
                    }
                    None => {
                        if matches!(specs.get(&claude_id), Some((_, SpecSource::Persisted))) {
                            specs.remove(&claude_id);
                            applied_builtins.remove(&claude_id);
                            registry.unregister(&claude_id);
                            changed_ids.push(claude_id.clone());
                        }
                    }
                    _ => {}
                }

                for (id, (spec, _source)) in specs.iter() {
                    let entry = settings.providers.get(id.as_str());
                    let desired_enabled = entry.map(|e| e.enabled).unwrap_or(true);
                    let desired_display = entry
                        .and_then(|e| e.display_name.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| builtin_default_display_name(id.as_str()).to_owned());

                    if let Some(cur) = registry.get(id) {
                        if cur.enabled != desired_enabled || cur.display_name != desired_display {
                            // Keep the existing validated adapter instance; launch-spec edits
                            // only swap after explicit refresh validates & probes them.
                            registry.register(cur.adapter, desired_display, desired_enabled);
                            applied_builtins.insert(id.clone(), entry.cloned());
                            changed_ids.push(id.clone());
                        }
                        continue;
                    }

                    // Newly registered built-in (e.g. persisted-only `claude` added via Settings).
                    match build_builtin_adapter_unprobed(spec, settings) {
                        Ok(adapter) => {
                            registry.register(
                                crate::provider_stream::streaming_provider(adapter),
                                desired_display,
                                desired_enabled,
                            );
                            applied_builtins.insert(id.clone(), entry.cloned());
                            changed_ids.push(id.clone());
                        }
                        Err(err) => {
                            warn!(
                                instance_id = %id,
                                error = %err,
                                "failed to register persisted built-in provider; skipping"
                            );
                        }
                    }
                }
                Ok(changed_ids)
            },
        )
    }
}

#[async_trait]
impl ProviderInstanceRebuilder for ConfiguredProviderRebuilder {
    fn manages_instance(&self, instance_id: &ProviderInstanceId) -> bool {
        if self.acp.contains(instance_id) {
            return true;
        }
        let map = self.specs.read().expect("provider specs lock poisoned");
        map.contains_key(instance_id)
    }

    async fn sync_providers(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
    ) -> Result<(), ProviderRefreshError> {
        self.rebuild_providers(registry, settings)
    }

    fn current_settings_revision(&self) -> u64 {
        ConfiguredProviderRebuilder::current_settings_revision(self)
    }

    fn next_settings_revision(&self) -> u64 {
        ConfiguredProviderRebuilder::next_settings_revision(self)
    }

    async fn sync_providers_at_revision(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
        revision: u64,
    ) -> Result<bool, ProviderRefreshError> {
        self.rebuild_providers_for_revision(registry, settings, revision)
    }

    async fn rebuild_instance(
        &self,
        current: &RegisteredProvider,
        settings: &ServerSettings,
    ) -> Result<RebuiltProviderInstance, ProviderRefreshError> {
        let instance_id = current.adapter.instance_id().clone();
        let expected_generation = self.generation(&instance_id);
        let spec = self.get(&instance_id).ok_or_else(|| {
            ProviderRefreshError::ReconfigureUnavailable {
                instance_id: instance_id.clone(),
                reason: "instance has no registered launch specification".to_owned(),
            }
        })?;

        let expected_driver = current.adapter.driver();
        let actual_driver = spec.driver();
        if actual_driver != expected_driver {
            return Err(ProviderRefreshError::DriverMismatch {
                instance_id,
                expected: expected_driver,
                actual: actual_driver,
            });
        }

        if !current.enabled {
            // Never swap in an unvalidated/unprobed adapter while a provider is disabled.
            let adapter = Arc::clone(&current.adapter);
            let descriptor = ProviderInstanceDescriptor {
                instance_id: adapter.instance_id().clone(),
                driver: adapter.driver(),
                display_name: current.display_name.clone(),
                enabled: false,
                status: ProviderStatus::Unavailable {
                    reason: "disabled".to_owned(),
                },
                capabilities: adapter.capabilities(),
                models: Vec::new(),
            };
            return Ok(RebuiltProviderInstance {
                adapter,
                display_name: current.display_name.clone(),
                enabled: false,
                descriptor,
            });
        }

        let (adapter, probe_status): (Arc<dyn ProviderAdapter>, ProviderStatus) = match spec {
            ProviderLaunchSpec::Pi(pi_spec) => {
                let config = resolve_pi_config(&pi_spec, settings)?;
                if cgear_provider_pi::has_path_separator(&config.binary_path) {
                    validate_binary_candidate(&instance_id, &config.binary_path, &config.env)
                        .map_err(|err| match err {
                            ProviderRefreshError::InvalidConfig { instance_id, reason }
                                if !Path::new(&config.binary_path).exists() =>
                            {
                                ProviderRefreshError::InvalidConfig {
                                    instance_id,
                                    reason: format!(
                                        "could not locate Pi ('{}'). Checked: {} ({reason})",
                                        config.binary_path, config.binary_path
                                    ),
                                }
                            }
                            other => other,
                        })?;
                }
                let probed = cgear_provider_pi::probe_status_with_timeout(
                    &config.binary_path,
                    &config.env,
                    pi_spec.probe_timeout,
                )
                .await;
                let status = ensure_probe_ready(&instance_id, probed)?;
                (Arc::new(PiProviderAdapter::new(config)), status)
            }
            ProviderLaunchSpec::Codex(codex_spec) => {
                let config = resolve_codex_config(&codex_spec, settings)?;
                validate_binary_candidate(&instance_id, &config.binary_path, &config.env)?;
                let probed = cgear_provider_codex::probe_status_with_timeout(
                    &config.binary_path,
                    &config.env,
                    codex_spec.probe_timeout,
                )
                .await;
                let status = ensure_probe_ready(&instance_id, probed)?;
                (Arc::new(CodexProviderAdapter::new(config)), status)
            }
            ProviderLaunchSpec::Antigravity(agy_spec) => {
                let config = resolve_antigravity_config(&agy_spec, settings)?;
                validate_binary_candidate(&instance_id, &config.binary_path, &config.env)?;
                let probed = cgear_provider_antigravity::probe_status_with_timeout(
                    &config.binary_path,
                    &config.env,
                    agy_spec.probe_timeout,
                )
                .await;
                let status = ensure_probe_ready(&instance_id, probed)?;
                (Arc::new(AntigravityProviderAdapter::new(config)), status)
            }
            ProviderLaunchSpec::Claude(claude_spec) => {
                let (binary_path, extra_args, env) = resolve_claude_config(&claude_spec, settings)?;
                validate_binary_candidate(&instance_id, &binary_path, &env)?;
                (
                    Arc::new(
                        ClaudeAdapter::new(claude_spec.instance_id, binary_path)
                            .with_extra_args(extra_args)
                            .with_extra_env(env),
                    ),
                    ProviderStatus::Ready,
                )
            }
            ProviderLaunchSpec::Acp(acp_spec) => {
                let (adapter, status) =
                    acp_registry::build_acp_adapter(&instance_id, &acp_spec, true).await?;
                (adapter, status)
            }
        };

        let adapter = crate::provider_stream::streaming_provider(adapter);
        let models = adapter.list_models().await.map_err(|err| {
            ProviderRefreshError::ProbeFailed {
                instance_id: instance_id.clone(),
                reason: err.to_string(),
            }
        })?;

        if self.generation(&instance_id) != expected_generation {
            return Err(ProviderRefreshError::ReconfigureUnavailable {
                instance_id,
                reason: "provider configuration changed during refresh; discarding stale rebuild"
                    .to_owned(),
            });
        }

        let descriptor = ProviderInstanceDescriptor {
            instance_id: adapter.instance_id().clone(),
            driver: adapter.driver(),
            display_name: current.display_name.clone(),
            enabled: current.enabled,
            status: probe_status,
            capabilities: adapter.capabilities(),
            models,
        };

        Ok(RebuiltProviderInstance {
            adapter,
            display_name: current.display_name.clone(),
            enabled: current.enabled,
            descriptor,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_core::ProviderRegistry;

    #[tokio::test]
    async fn provider_registry_marks_missing_antigravity_cli_not_ready() {
        let missing_bin = "/nonexistent/path/to/agy-missing-cli";
        let adapter = Arc::new(AntigravityProviderAdapter::new(
            AntigravityAdapterConfig::new(ProviderInstanceId::new(ANTIGRAVITY_INSTANCE_ID))
                .with_binary_path(missing_bin),
        ));
        let registry = ProviderRegistry::new();
        registry.register(adapter, "Antigravity", true);

        let descriptors = registry.list_descriptors().await;
        assert_eq!(descriptors.len(), 1);
        let desc = &descriptors[0];
        assert!(
            desc.models.is_empty(),
            "expected no fallback models when agy is missing"
        );
        match &desc.status {
            ProviderStatus::Error { message } => {
                assert!(
                    message.contains(missing_bin) && message.contains("PATH"),
                    "expected missing binary and PATH guidance, got: {message}"
                );
            }
            other => panic!("expected non-Ready status when agy is missing, got: {other:?}"),
        }
    }

    #[tokio::test]
    async fn claude_launch_spec_participates_in_rebuilder() {
        let instance_id = ProviderInstanceId::new(CLAUDE_INSTANCE_ID);
        let spec = ProviderLaunchSpec::Claude(ClaudeLaunchSpec::from_startup(
            instance_id.clone(),
            Some("/nonexistent/path/to/claude-cli".to_owned()),
        ));
        assert_eq!(spec.instance_id(), &instance_id);
        assert_eq!(spec.driver(), ProviderDriverKind::ClaudeAgent);

        let rebuilder = ConfiguredProviderRebuilder::new().with_spec(spec);
        assert!(rebuilder.manages_instance(&instance_id));

        let current = RegisteredProvider {
            adapter: Arc::new(ClaudeAdapter::new(
                instance_id.clone(),
                "/nonexistent/path/to/claude-cli".to_owned(),
            )),
            display_name: "Claude".to_owned(),
            enabled: false,
        };
        let rebuilt = rebuilder
            .rebuild_instance(&current, &ServerSettings::default())
            .await
            .expect("disabled Claude rebuild should succeed without probing binary");
        assert_eq!(rebuilt.adapter.driver(), ProviderDriverKind::ClaudeAgent);
        assert_eq!(rebuilt.adapter.instance_id(), &instance_id);
        assert!(rebuilt.descriptor.capabilities.emits_compaction_signal);
        assert!(!rebuilt.descriptor.capabilities.supports_checkpoint_rewind);
        assert!(matches!(
            rebuilt.descriptor.status,
            ProviderStatus::Unavailable { .. }
        ));
    }

    #[tokio::test]
    async fn builtin_provider_can_be_disabled_and_reenabled_via_settings() {
        let registry = ProviderRegistry::new();
        let pi_id = ProviderInstanceId::new(PI_INSTANCE_ID);
        let pi_spec = PiLaunchSpec::from_startup(
            pi_id.clone(),
            Some("/nonexistent/pi".to_owned()),
            std::env::temp_dir().join("cgear-pi-test-ext"),
        );
        registry.register(
            Arc::new(PiProviderAdapter::new(
                PiAdapterConfig::new(pi_id.clone()).with_binary_path("/nonexistent/pi"),
            )),
            "Pi",
            true,
        );
        let rebuilder = ConfiguredProviderRebuilder::new().with_spec(ProviderLaunchSpec::Pi(pi_spec));

        let mut disabled_map = BTreeMap::new();
        let mut pi_disabled = ProviderSettingsEntry::new(ProviderDriverKind::Pi);
        pi_disabled.enabled = false;
        disabled_map.insert(PI_INSTANCE_ID.to_owned(), pi_disabled);
        let disabled_settings = ServerSettings {
            providers: disabled_map,
            ..ServerSettings::default()
        };

        rebuilder
            .rebuild_providers(&registry, &disabled_settings)
            .expect("disable pi");
        let entry = registry.get(&pi_id).expect("pi stays registered when disabled");
        assert!(!entry.enabled);
        let desc = registry.list_descriptors().await;
        assert_eq!(desc.len(), 1);
        assert!(!desc[0].enabled);
        assert!(matches!(desc[0].status, ProviderStatus::Unavailable { .. }));
        assert!(desc[0].models.is_empty());

        let mut enabled_map = BTreeMap::new();
        let mut pi_enabled = ProviderSettingsEntry::new(ProviderDriverKind::Pi);
        pi_enabled.enabled = true;
        enabled_map.insert(PI_INSTANCE_ID.to_owned(), pi_enabled);
        let enabled_settings = ServerSettings {
            providers: enabled_map,
            ..ServerSettings::default()
        };

        rebuilder
            .rebuild_providers(&registry, &enabled_settings)
            .expect("re-enable pi");
        let entry = registry.get(&pi_id).expect("pi still registered");
        assert!(entry.enabled);
    }

    #[test]
    fn sanitize_rejects_mismatched_driver_and_non_agy_gemini_dir() {
        let mut bad_driver = ServerSettings::default();
        bad_driver
            .providers
            .insert("pi".to_owned(), ProviderSettingsEntry::new(ProviderDriverKind::Codex));
        assert!(sanitize_server_settings_paths(&mut bad_driver).is_err());

        let mut bad_gemini = ServerSettings::default();
        let mut codex = ProviderSettingsEntry::new(ProviderDriverKind::Codex);
        codex.options.gemini_dir = Some("/tmp/gemini".to_owned());
        bad_gemini.providers.insert("codex".to_owned(), codex);
        assert!(sanitize_server_settings_paths(&mut bad_gemini).is_err());

        let mut good_agy = ServerSettings::default();
        let mut agy = ProviderSettingsEntry::new(ProviderDriverKind::Antigravity);
        agy.options.gemini_dir = Some("  /tmp/gemini  ".to_owned());
        good_agy.providers.insert("antigravity".to_owned(), agy);
        sanitize_server_settings_paths(&mut good_agy).expect("valid agy geminiDir");
        assert_eq!(
            good_agy.providers["antigravity"].options.gemini_dir.as_deref(),
            Some("/tmp/gemini")
        );
    }

    #[test]
    fn merge_provider_env_preserves_startup_and_blocks_internal_keys() {
        let mut startup = BTreeMap::new();
        startup.insert("PATH".to_owned(), "/startup/bin".to_owned());
        let mut saved = BTreeMap::new();
        saved.insert("PATH".to_owned(), "/saved/bin".to_owned());
        saved.insert("FOO".to_owned(), "bar".to_owned());
        saved.insert("CGEAR_MCP_BEARER_TOKEN".to_owned(), "leak".to_owned());

        let merged = merge_provider_env(&startup, Some(&saved));
        assert_eq!(merged.get("PATH").map(String::as_str), Some("/startup/bin"));
        assert_eq!(merged.get("FOO").map(String::as_str), Some("bar"));
        assert!(!merged.contains_key("CGEAR_MCP_BEARER_TOKEN"));
    }

    #[tokio::test]
    async fn saving_broken_builtin_command_preserves_live_adapter_until_refresh() {
        let registry = ProviderRegistry::new();
        let pi_id = ProviderInstanceId::new(PI_INSTANCE_ID);
        let pi_spec = PiLaunchSpec::from_startup(
            pi_id.clone(),
            None,
            std::env::temp_dir().join("cgear-pi-preserve-test-ext"),
        );
        let original_adapter: Arc<dyn ProviderAdapter> = Arc::new(PiProviderAdapter::new(
            PiAdapterConfig::new(pi_id.clone()).with_binary_path("/working/pi"),
        ));
        registry.register(Arc::clone(&original_adapter), "Pi", true);

        let rebuilder =
            Arc::new(ConfiguredProviderRebuilder::new().with_spec(ProviderLaunchSpec::Pi(pi_spec)));
        registry.set_instance_rebuilder(rebuilder.clone());

        let mut broken_map = BTreeMap::new();
        let mut pi_broken = ProviderSettingsEntry::new(ProviderDriverKind::Pi);
        pi_broken.command = Some("/nonexistent/broken-pi".to_owned());
        broken_map.insert(PI_INSTANCE_ID.to_owned(), pi_broken);
        let broken_settings = ServerSettings {
            providers: broken_map,
            ..ServerSettings::default()
        };

        rebuilder
            .rebuild_providers(&registry, &broken_settings)
            .expect("sync should preserve existing live adapter without probing");

        let after_save = registry.get(&pi_id).expect("pi still registered");
        assert!(after_save.enabled);
        assert!(
            Arc::ptr_eq(&after_save.adapter, &original_adapter),
            "PUT /api/settings must NOT swap out the live working built-in adapter"
        );

        // Explicit refresh fails validation and still preserves the original adapter.
        let refresh_err = registry
            .refresh_instance_with_settings(&pi_id, &broken_settings)
            .await;
        assert!(
            matches!(refresh_err, Err(ProviderRefreshError::InvalidConfig { .. })),
            "expected InvalidConfig on broken binary refresh, got: {refresh_err:?}"
        );
        let after_failed_refresh = registry.get(&pi_id).expect("pi still registered");
        assert!(Arc::ptr_eq(&after_failed_refresh.adapter, &original_adapter));
    }

    #[test]
    fn persisted_only_claude_unregisters_when_deleted_from_settings() {
        let registry = ProviderRegistry::new();
        let rebuilder = ConfiguredProviderRebuilder::new();
        let claude_id = ProviderInstanceId::new(CLAUDE_INSTANCE_ID);

        let mut providers = BTreeMap::new();
        let mut claude_disabled = ProviderSettingsEntry::new(ProviderDriverKind::ClaudeAgent);
        claude_disabled.enabled = false;
        claude_disabled.command = Some("/nonexistent/claude".to_owned());
        providers.insert(CLAUDE_INSTANCE_ID.to_owned(), claude_disabled);
        let with_claude = ServerSettings {
            providers,
            ..ServerSettings::default()
        };

        rebuilder
            .rebuild_providers(&registry, &with_claude)
            .expect("register persisted disabled claude");
        let registered = registry
            .get(&claude_id)
            .expect("persisted claude should be registered");
        assert!(!registered.enabled);
        assert!(rebuilder.manages_instance(&claude_id));

        // Delete persisted-only claude from ServerSettings.providers -> must unregister.
        rebuilder
            .rebuild_providers(&registry, &ServerSettings::default())
            .expect("unregister deleted persisted claude");
        assert!(
            registry.get(&claude_id).is_none(),
            "persisted-only claude must be unregistered when deleted from settings"
        );
        assert!(!rebuilder.manages_instance(&claude_id));

        // Conversely, a CLI --claude-bin instance stays registered when absent from settings.
        let cli_spec = ProviderLaunchSpec::Claude(ClaudeLaunchSpec::from_startup(
            claude_id.clone(),
            Some("/usr/local/bin/claude".to_owned()),
        ));
        rebuilder.register(cli_spec);
        registry.register(
            Arc::new(ClaudeAdapter::new(
                claude_id.clone(),
                "/usr/local/bin/claude".to_owned(),
            )),
            "Claude",
            true,
        );
        rebuilder
            .rebuild_providers(&registry, &ServerSettings::default())
            .expect("keep CLI claude");
        assert!(
            registry.get(&claude_id).expect("CLI claude remains registered").enabled,
            "CLI --claude-bin instance must stay enabled when absent from persisted settings"
        );
    }

    #[tokio::test]
    async fn disabled_builtin_refresh_preserves_existing_adapter() {
        let registry = ProviderRegistry::new();
        let pi_id = ProviderInstanceId::new(PI_INSTANCE_ID);
        let pi_spec = PiLaunchSpec::from_startup(
            pi_id.clone(),
            None,
            std::env::temp_dir().join("cgear-pi-disabled-refresh-ext"),
        );
        let original_adapter: Arc<dyn ProviderAdapter> = Arc::new(PiProviderAdapter::new(
            PiAdapterConfig::new(pi_id.clone()).with_binary_path("/working/pi"),
        ));
        registry.register(Arc::clone(&original_adapter), "Pi", true);

        let rebuilder =
            Arc::new(ConfiguredProviderRebuilder::new().with_spec(ProviderLaunchSpec::Pi(pi_spec)));
        registry.set_instance_rebuilder(rebuilder.clone());

        // Disable pi and save a broken command.
        let mut disabled_map = BTreeMap::new();
        let mut pi_disabled = ProviderSettingsEntry::new(ProviderDriverKind::Pi);
        pi_disabled.enabled = false;
        pi_disabled.command = Some("/nonexistent/broken-pi".to_owned());
        disabled_map.insert(PI_INSTANCE_ID.to_owned(), pi_disabled);
        let disabled_settings = ServerSettings {
            providers: disabled_map,
            ..ServerSettings::default()
        };
        rebuilder
            .rebuild_providers(&registry, &disabled_settings)
            .expect("disable pi");

        // Refresh while disabled must preserve the original adapter instead of swapping in the broken one.
        let desc = registry
            .refresh_instance_with_settings(&pi_id, &disabled_settings)
            .await
            .expect("disabled refresh returns unavailable without probing");
        assert!(!desc.enabled);
        assert!(matches!(desc.status, ProviderStatus::Unavailable { .. }));
        assert!(Arc::ptr_eq(
            &registry.get(&pi_id).unwrap().adapter,
            &original_adapter
        ));

        // Re-enable pi -> original working adapter is still intact.
        let mut enabled_map = BTreeMap::new();
        let mut pi_enabled = ProviderSettingsEntry::new(ProviderDriverKind::Pi);
        pi_enabled.enabled = true;
        enabled_map.insert(PI_INSTANCE_ID.to_owned(), pi_enabled);
        let enabled_settings = ServerSettings {
            providers: enabled_map,
            ..ServerSettings::default()
        };
        rebuilder
            .rebuild_providers(&registry, &enabled_settings)
            .expect("re-enable pi");
        let after = registry.get(&pi_id).expect("pi still registered");
        assert!(after.enabled);
        assert!(Arc::ptr_eq(&after.adapter, &original_adapter));
    }
}
