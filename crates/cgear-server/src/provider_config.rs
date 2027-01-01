//! Per-instance provider configuration resolution, validation, and live rebuild (A52 batch 1).
//!
//! Launch arguments (e.g. `--pi-bin`, `--codex-bin`, `--agy-bin`, `--agy-gemini-dir`,
//! `CGEAR_AGY_GEMINI_DIR`), extra args, and custom environment variables always take precedence
//! over saved [`ServerSettings`]. Replacement adapters are validated and probed before
//! [`cgear_core::ProviderRegistry`] swaps the single instance entry, so failures preserve the
//! existing working instance and leave other instances and active sessions untouched.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    AcpAgentConfig, ProviderAdapter, ProviderDriverKind, ProviderInstanceDescriptor,
    ProviderInstanceId, ProviderStatus, RuntimeMode, ServerSettings,
};
use cgear_core::effect_worker::{
    ProviderInstanceRebuilder, ProviderRefreshError, ProviderRegistry, RebuiltProviderInstance,
    RegisteredProvider,
};
use cgear_provider_acp::{AcpAdapterConfig, AcpProviderAdapter};
use cgear_provider_antigravity::{AntigravityAdapterConfig, AntigravityProviderAdapter};
use cgear_provider_claude::ClaudeAdapter;
use cgear_provider_codex::{CodexAdapterConfig, CodexProviderAdapter};
use cgear_provider_pi::{PiAdapterConfig, PiMcpConfig, PiProviderAdapter};
use tracing::warn;

pub const PI_INSTANCE_ID: &str = "pi";
pub const CODEX_INSTANCE_ID: &str = "codex";
pub const ANTIGRAVITY_INSTANCE_ID: &str = "antigravity";
pub const CLAUDE_INSTANCE_ID: &str = "claude";

pub const DEFAULT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
pub const AGY_GEMINI_DIR_ENV: &str = "CGEAR_AGY_GEMINI_DIR";

/// Returns `true` when `settings` specifies a non-empty binary or profile override
/// targeting one of the built-in default provider instances.
pub fn has_builtin_settings_override(
    instance_id: &ProviderInstanceId,
    settings: &ServerSettings,
) -> bool {
    match instance_id.as_str() {
        PI_INSTANCE_ID => has_non_empty(&settings.pi_bin),
        CODEX_INSTANCE_ID => has_non_empty(&settings.codex_bin),
        ANTIGRAVITY_INSTANCE_ID => {
            has_non_empty(&settings.agy_bin) || has_non_empty(&settings.agy_gemini_dir)
        }
        _ => false,
    }
}

/// Returns `true` when any provider executable or profile path field changed.
pub fn provider_settings_changed(current: &ServerSettings, next: &ServerSettings) -> bool {
    current.pi_bin != next.pi_bin
        || current.codex_bin != next.codex_bin
        || current.agy_bin != next.agy_bin
        || current.agy_gemini_dir != next.agy_gemini_dir
        || current.layerfs_bin != next.layerfs_bin
        || current.layerfs_root != next.layerfs_root
        || current.acp_agents != next.acp_agents
}

/// Validates and trims optional provider executable and profile directory fields on save.
/// Empty or whitespace-only values are normalized to `None`.
pub fn sanitize_server_settings_paths(settings: &mut ServerSettings) -> Result<(), String> {
    settings.pi_bin = normalize_optional_setting_path("piBin", settings.pi_bin.take(), true)?;
    settings.codex_bin =
        normalize_optional_setting_path("codexBin", settings.codex_bin.take(), true)?;
    settings.agy_bin = normalize_optional_setting_path("agyBin", settings.agy_bin.take(), true)?;
    settings.agy_gemini_dir =
        normalize_optional_setting_path("agyGeminiDir", settings.agy_gemini_dir.take(), false)?;
    settings.layerfs_bin =
        normalize_optional_setting_path("layerfsBin", settings.layerfs_bin.take(), true)?;
    settings.layerfs_root =
        normalize_optional_setting_path("layerfsRoot", settings.layerfs_root.take(), false)?;
    validate_acp_agent_configs(&settings.acp_agents)?;
    for agent in &mut settings.acp_agents {
        agent.instance_id = agent.instance_id.trim().to_owned();
        agent.display_name = agent.display_name.trim().to_owned();
        agent.command = agent.command.trim().to_owned();
        agent.default_model = agent
            .default_model
            .take()
            .map(|m| m.trim().to_owned())
            .filter(|m| !m.is_empty());
    }
    Ok(())
}

/// Validates an ACP instance ID for safety and uniqueness against built-in provider IDs.
pub fn validate_acp_instance_id(raw: &str) -> Result<String, String> {
    let id = raw.trim();
    if id.is_empty() {
        return Err("ACP agent `instanceId` must not be empty.".to_owned());
    }
    if id.len() > 64 {
        return Err(format!(
            "ACP agent `instanceId` `{id}` must be at most 64 characters."
        ));
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return Err("ACP agent `instanceId` must not be empty.".to_owned());
    };
    if !first.is_ascii_alphanumeric() {
        return Err(format!(
            "ACP agent `instanceId` `{id}` must start with an ASCII letter or digit."
        ));
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!(
            "ACP agent `instanceId` `{id}` may only contain ASCII letters, digits, `-`, and `_`."
        ));
    }
    if matches!(
        id,
        PI_INSTANCE_ID | CODEX_INSTANCE_ID | ANTIGRAVITY_INSTANCE_ID | CLAUDE_INSTANCE_ID
    ) {
        return Err(format!(
            "ACP agent `instanceId` `{id}` collides with a built-in provider instance ID."
        ));
    }
    Ok(id.to_owned())
}

/// Validates a list of [`AcpAgentConfig`] entries for safe IDs, commands, env keys, and uniqueness.
pub fn validate_acp_agent_configs(agents: &[AcpAgentConfig]) -> Result<(), String> {
    let mut seen = HashSet::new();
    for agent in agents {
        let id = validate_acp_instance_id(&agent.instance_id)?;
        if !seen.insert(id.clone()) {
            return Err(format!("Duplicate ACP agent `instanceId` `{id}`."));
        }
        if agent.display_name.trim().is_empty() {
            return Err(format!(
                "ACP agent `{id}` must specify a non-empty `displayName`."
            ));
        }
        if agent.display_name.chars().any(char::is_control) {
            return Err(format!(
                "ACP agent `{id}` `displayName` must not contain control characters."
            ));
        }
        let command = normalize_optional_setting_path(
            &format!("acpAgents[{id}].command"),
            Some(agent.command.clone()),
            true,
        )?;
        if command.is_none() {
            return Err(format!(
                "ACP agent `{id}` must specify a non-empty `command`."
            ));
        }
        for arg in &agent.args {
            if arg.contains('\0') {
                return Err(format!(
                    "ACP agent `{id}` args must not contain NUL bytes."
                ));
            }
        }
        for (key, value) in &agent.env {
            if key.is_empty() || key.contains('=') || key.contains('\0') {
                return Err(format!(
                    "ACP agent `{id}` has invalid environment variable key `{key}`."
                ));
            }
            if value.contains('\0') {
                return Err(format!(
                    "ACP agent `{id}` env `{key}` must not contain NUL bytes."
                ));
            }
        }
        if let Some(model) = &agent.default_model
            && model.contains('\0')
        {
            return Err(format!(
                "ACP agent `{id}` `defaultModel` must not contain NUL bytes."
            ));
        }
    }
    Ok(())
}

/// Parses a CLI `--acp-agent` argument as either JSON (`AcpAgentConfig`) or `id=command` / `id:display_name=command`.
pub fn parse_acp_agent_arg(raw: &str) -> Result<AcpAgentConfig, String> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') {
        let cfg: AcpAgentConfig = serde_json::from_str(trimmed)
            .map_err(|err| format!("invalid --acp-agent JSON: {err}"))?;
        validate_acp_agent_configs(std::slice::from_ref(&cfg))?;
        return Ok(cfg);
    }
    let Some((lhs, command)) = trimmed.split_once('=') else {
        return Err(
            "invalid --acp-agent spec; expected JSON object or `instance_id[\\:display_name]=command`"
                .to_owned(),
        );
    };
    let (id, display_name) = match lhs.split_once(':') {
        Some((id, name)) if !name.trim().is_empty() => (id.trim(), name.trim()),
        _ => (lhs.trim(), lhs.trim()),
    };
    let cfg = AcpAgentConfig {
        instance_id: id.to_owned(),
        display_name: display_name.to_owned(),
        command: command.trim().to_owned(),
        args: Vec::new(),
        env: BTreeMap::new(),
        default_model: None,
        enabled: true,
    };
    validate_acp_agent_configs(std::slice::from_ref(&cfg))?;
    Ok(cfg)
}

/// Merges CLI `--acp-agent` configs (higher precedence) with persisted `ServerSettings.acp_agents`.
/// Invalid, duplicate, or built-in-colliding persisted entries are skipped with warning messages.
pub fn merge_acp_agent_configs(
    cli_agents: &[AcpAgentConfig],
    persisted_agents: &[AcpAgentConfig],
) -> (Vec<AcpAgentConfig>, Vec<String>) {
    let mut merged = Vec::with_capacity(cli_agents.len() + persisted_agents.len());
    let mut seen = HashSet::new();
    let mut warnings = Vec::new();

    for agent in cli_agents {
        let id = agent.instance_id.trim().to_owned();
        if seen.insert(id) {
            merged.push(agent.clone());
        }
    }

    for agent in persisted_agents {
        if let Err(err) = validate_acp_agent_configs(std::slice::from_ref(agent)) {
            warnings.push(format!(
                "skipping invalid persisted ACP agent `{}`: {err}",
                agent.instance_id.trim()
            ));
            continue;
        }
        let id = agent.instance_id.trim().to_owned();
        if seen.contains(&id) {
            warnings.push(format!(
                "skipping persisted ACP agent `{id}` because a CLI or earlier entry takes precedence"
            ));
            continue;
        }
        seen.insert(id);
        merged.push(agent.clone());
    }

    (merged, warnings)
}

/// Resolves startup ACP agents obeying the host-controlled executable path policy.
/// CLI `--acp-agent` specs are operator-supplied and always load; persisted
/// `ServerSettings.acp_agents` only load when `allow_provider_path_refresh` is enabled
/// AND `host_max_runtime_mode == RuntimeMode::FullAccess`.
pub fn resolve_startup_acp_agents(
    cli_agents: &[AcpAgentConfig],
    persisted_agents: &[AcpAgentConfig],
    allow_provider_path_refresh: bool,
    host_max_runtime_mode: RuntimeMode,
) -> (Vec<AcpAgentConfig>, Vec<String>) {
    if allow_provider_path_refresh && host_max_runtime_mode == RuntimeMode::FullAccess {
        merge_acp_agent_configs(cli_agents, persisted_agents)
    } else {
        let warnings = if !persisted_agents.is_empty() {
            vec![format!(
                "skipping {} persisted ServerSettings.acp_agents entry(s) because --allow-provider-path-refresh with --max-permission full-access is not enabled",
                persisted_agents.len()
            )]
        } else {
            Vec::new()
        };
        merge_acp_agent_configs(cli_agents, &[])
            .0
            .into_iter()
            .fold((Vec::new(), warnings), |(mut acc, w), cfg| {
                acc.push(cfg);
                (acc, w)
            })
    }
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

/// Startup launch specification for a Pi provider instance.
#[derive(Debug, Clone)]
pub struct PiLaunchSpec {
    pub instance_id: ProviderInstanceId,
    /// Explicit CLI override (e.g. `--pi-bin`). Takes priority over `ServerSettings.pi_bin`.
    pub launch_binary_override: Option<String>,
    pub default_binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub mcp: Option<PiMcpConfig>,
    pub extension_cache_dir: PathBuf,
    pub request_timeout: Duration,
    pub probe_timeout: Duration,
    /// Whether global `ServerSettings.pi_bin` applies to this instance.
    /// Defaults to `true` only for the built-in `"pi"` instance ID.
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
    /// Explicit CLI override (e.g. `--codex-bin`). Takes priority over `ServerSettings.codex_bin`.
    pub launch_binary_override: Option<String>,
    pub default_binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub request_timeout: Duration,
    pub initialize_timeout: Duration,
    pub model_list_timeout: Duration,
    pub probe_timeout: Duration,
    /// Whether global `ServerSettings.codex_bin` applies to this instance.
    /// Defaults to `true` only for the built-in `"codex"` instance ID.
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
    /// Explicit CLI override (e.g. `--agy-bin`). Takes priority over `ServerSettings.agy_bin`.
    pub launch_binary_override: Option<String>,
    pub default_binary: String,
    /// Explicit profile override (e.g. `--agy-gemini-dir` or `CGEAR_AGY_GEMINI_DIR`).
    /// Takes priority over `ServerSettings.agy_gemini_dir`.
    pub launch_gemini_dir_override: Option<PathBuf>,
    pub log_file: Option<PathBuf>,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub request_timeout: Duration,
    pub probe_timeout: Duration,
    /// Whether global `ServerSettings.agy_bin` / `agy_gemini_dir` apply to this instance.
    /// Defaults to `true` only for the built-in `"antigravity"` instance ID.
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
    pub env: BTreeMap<String, String>,
    pub probe_timeout: Duration,
}

impl ClaudeLaunchSpec {
    pub fn from_startup(
        instance_id: ProviderInstanceId,
        launch_binary_override: Option<String>,
    ) -> Self {
        Self {
            instance_id,
            launch_binary_override,
            default_binary: "claude".to_owned(),
            env: BTreeMap::new(),
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
        }
    }

    pub fn with_default_binary(mut self, binary: impl Into<String>) -> Self {
        self.default_binary = binary.into();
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
}

/// Startup launch specification for a generic ACP v1 (+ optional `_meta.lody` v1) instance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpLaunchSpec {
    pub instance_id: ProviderInstanceId,
    pub display_name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub default_model: Option<String>,
    pub request_timeout: Duration,
    pub probe_timeout: Duration,
}

fn resolve_acp_command_path(command: &str) -> String {
    let trimmed = command.trim();
    let path = Path::new(trimmed);
    if !trimmed.is_empty()
        && !path.is_absolute()
        && trimmed.chars().any(std::path::is_separator)
        && let Ok(cwd) = std::env::current_dir()
    {
        return cwd.join(path).to_string_lossy().into_owned();
    }
    trimmed.to_owned()
}

impl AcpLaunchSpec {
    pub fn from_config(config: &AcpAgentConfig) -> Result<Self, ProviderRefreshError> {
        validate_acp_agent_configs(std::slice::from_ref(config)).map_err(|reason| {
            ProviderRefreshError::InvalidConfig {
                instance_id: ProviderInstanceId::new(config.instance_id.trim()),
                reason,
            }
        })?;
        Ok(Self {
            instance_id: ProviderInstanceId::new(config.instance_id.trim()),
            display_name: config.display_name.trim().to_owned(),
            command: resolve_acp_command_path(&config.command),
            args: config.args.clone(),
            env: config.env.clone(),
            default_model: config
                .default_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            request_timeout: cgear_provider_acp::DEFAULT_REQUEST_TIMEOUT,
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
        })
    }

    pub fn from_startup(
        instance_id: ProviderInstanceId,
        display_name: impl Into<String>,
        command: impl Into<String>,
    ) -> Self {
        let cmd = command.into();
        Self {
            instance_id,
            display_name: display_name.into(),
            command: resolve_acp_command_path(&cmd),
            args: Vec::new(),
            env: BTreeMap::new(),
            default_model: None,
            request_timeout: cgear_provider_acp::DEFAULT_REQUEST_TIMEOUT,
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
        }
    }

    pub fn with_args(mut self, args: Vec<String>) -> Self {
        self.args = args;
        self
    }

    pub fn with_env(mut self, env: BTreeMap<String, String>) -> Self {
        self.env = env;
        self
    }

    pub fn with_default_model(mut self, model: Option<String>) -> Self {
        self.default_model = model;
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

    pub fn to_adapter_config(&self) -> AcpAdapterConfig {
        AcpAdapterConfig::new(self.instance_id.clone(), self.command.clone())
            .with_display_name(self.display_name.clone())
            .with_args(self.args.clone())
            .with_env(self.env.clone())
            .with_default_model(self.default_model.clone())
            .with_request_timeout(self.request_timeout)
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
    let saved_norm = if spec.apply_server_settings {
        normalize_optional_setting_path("agyGeminiDir", settings.agy_gemini_dir.clone(), false)
            .map_err(|reason| ProviderRefreshError::InvalidConfig {
                instance_id: spec.instance_id.clone(),
                reason,
            })?
    } else {
        None
    };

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
                field = "agyGeminiDir",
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
                field = "agyGeminiDir",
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
    let binary_path = resolve_binary_path(
        &spec.instance_id,
        "piBin",
        spec.launch_binary_override.as_ref(),
        settings.pi_bin.as_ref(),
        &spec.default_binary,
        spec.apply_server_settings,
    )?;
    let mut config = PiAdapterConfig::new(spec.instance_id.clone())
        .with_binary_path(binary_path)
        .with_extra_args(spec.extra_args.clone())
        .with_env(spec.env.clone())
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
    let binary_path = resolve_binary_path(
        &spec.instance_id,
        "codexBin",
        spec.launch_binary_override.as_ref(),
        settings.codex_bin.as_ref(),
        &spec.default_binary,
        spec.apply_server_settings,
    )?;
    Ok(CodexAdapterConfig::new(spec.instance_id.clone())
        .with_binary_path(binary_path)
        .with_extra_args(spec.extra_args.clone())
        .with_env(spec.env.clone())
        .with_request_timeout(spec.request_timeout)
        .with_initialize_timeout(spec.initialize_timeout)
        .with_model_list_timeout(spec.model_list_timeout))
}

/// Resolves the effective [`AntigravityAdapterConfig`] preserving launch arg and env precedence.
pub fn resolve_antigravity_config(
    spec: &AntigravityLaunchSpec,
    settings: &ServerSettings,
) -> Result<AntigravityAdapterConfig, ProviderRefreshError> {
    let binary_path = resolve_binary_path(
        &spec.instance_id,
        "agyBin",
        spec.launch_binary_override.as_ref(),
        settings.agy_bin.as_ref(),
        &spec.default_binary,
        spec.apply_server_settings,
    )?;
    let gemini_dir = resolve_gemini_dir(spec, settings)?;
    let mut config = AntigravityAdapterConfig::new(spec.instance_id.clone())
        .with_binary_path(binary_path)
        .with_extra_args(spec.extra_args.clone())
        .with_env(spec.env.clone())
        .with_request_timeout(spec.request_timeout);
    if let Some(dir) = gemini_dir {
        config = config.with_gemini_dir(dir);
    }
    if let Some(ref log_file) = spec.log_file {
        config = config.with_log_file(log_file.clone());
    }
    Ok(config)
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

fn validate_binary_candidate(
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

fn ensure_probe_ready(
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

/// [`ProviderInstanceRebuilder`] backed by per-instance startup [`ProviderLaunchSpec`]s.
#[derive(Clone, Default)]
pub struct ConfiguredProviderRebuilder {
    specs: Arc<RwLock<HashMap<ProviderInstanceId, ProviderLaunchSpec>>>,
    cli_acp_ids: Arc<RwLock<HashSet<ProviderInstanceId>>>,
    persisted_acp_ids: Arc<RwLock<HashSet<ProviderInstanceId>>>,
    generations: Arc<RwLock<HashMap<ProviderInstanceId, u64>>>,
    next_settings_rev: Arc<AtomicU64>,
    applied_settings_rev: Arc<std::sync::Mutex<u64>>,
}

impl ConfiguredProviderRebuilder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn current_settings_revision(&self) -> u64 {
        self.next_settings_rev.load(Ordering::Acquire)
    }

    pub fn next_settings_revision(&self) -> u64 {
        self.next_settings_rev.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn generation(&self, instance_id: &ProviderInstanceId) -> u64 {
        self.generations
            .read()
            .expect("provider generations lock poisoned")
            .get(instance_id)
            .copied()
            .unwrap_or(0)
    }

    fn bump_generation(&self, instance_id: &ProviderInstanceId) {
        let mut gens = self
            .generations
            .write()
            .expect("provider generations lock poisoned");
        let entry = gens.entry(instance_id.clone()).or_insert(0);
        *entry = entry.wrapping_add(1);
    }

    pub fn register(&self, spec: ProviderLaunchSpec) {
        let mut map = self.specs.write().expect("provider specs lock poisoned");
        map.insert(spec.instance_id().clone(), spec);
    }

    /// Registers a startup CLI ACP spec whose `instance_id` takes precedence over persisted settings.
    pub fn register_cli_acp(&self, spec: AcpLaunchSpec) {
        let id = spec.instance_id.clone();
        let changed = !matches!(
            self.get(&id),
            Some(ProviderLaunchSpec::Acp(ref existing)) if existing == &spec
        );
        self.register(ProviderLaunchSpec::Acp(spec));
        self.cli_acp_ids
            .write()
            .expect("cli acp ids lock poisoned")
            .insert(id.clone());
        self.persisted_acp_ids
            .write()
            .expect("persisted acp ids lock poisoned")
            .remove(&id);
        if changed {
            self.bump_generation(&id);
        }
    }

    /// Registers a persisted ACP spec loaded from `ServerSettings.acp_agents` so later refreshes can update or remove it.
    pub fn register_persisted_acp(&self, spec: AcpLaunchSpec) {
        let id = spec.instance_id.clone();
        if self
            .cli_acp_ids
            .read()
            .expect("cli acp ids lock poisoned")
            .contains(&id)
        {
            return;
        }
        let changed = !matches!(
            self.get(&id),
            Some(ProviderLaunchSpec::Acp(ref existing)) if existing == &spec
        );
        self.register(ProviderLaunchSpec::Acp(spec));
        self.persisted_acp_ids
            .write()
            .expect("persisted acp ids lock poisoned")
            .insert(id.clone());
        if changed {
            self.bump_generation(&id);
        }
    }

    pub fn with_spec(self, spec: ProviderLaunchSpec) -> Self {
        self.register(spec);
        self
    }

    pub fn get(&self, instance_id: &ProviderInstanceId) -> Option<ProviderLaunchSpec> {
        let map = self.specs.read().expect("provider specs lock poisoned");
        map.get(instance_id).cloned()
    }

    pub fn remove(&self, instance_id: &ProviderInstanceId) -> Option<ProviderLaunchSpec> {
        let mut map = self.specs.write().expect("provider specs lock poisoned");
        let removed = map.remove(instance_id);
        if removed.is_some() {
            self.bump_generation(instance_id);
        }
        removed
    }

    /// Reconciles persisted `ServerSettings.acp_agents` into both this rebuilder and `registry`.
    /// Startup CLI ACP specs always keep precedence over persisted entries.
    /// Unchanged entries are left untouched so unrelated concurrent refreshes are not invalidated.
    pub fn rebuild_providers(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
    ) -> Result<(), ProviderRefreshError> {
        let rev = self.next_settings_revision();
        let _ = self.rebuild_providers_for_revision(registry, settings, rev)?;
        Ok(())
    }

    /// Reconciles persisted `ServerSettings.acp_agents` under a serialized revision lock.
    /// Returns `Ok(false)` when `snapshot_revision` is older than the latest applied revision.
    pub fn rebuild_providers_for_revision(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
        snapshot_revision: u64,
    ) -> Result<bool, ProviderRefreshError> {
        let mut applied_rev = self
            .applied_settings_rev
            .lock()
            .expect("applied settings rev lock poisoned");
        if snapshot_revision < *applied_rev {
            warn!(
                snapshot_revision,
                applied_revision = *applied_rev,
                "discarding stale ServerSettings.acp_agents snapshot during reconciliation"
            );
            return Ok(false);
        }
        *applied_rev = snapshot_revision;

        let cli_ids = self
            .cli_acp_ids
            .read()
            .expect("cli acp ids lock poisoned")
            .clone();
        let mut desired_persisted = HashMap::<ProviderInstanceId, (AcpLaunchSpec, bool)>::new();

        for agent in &settings.acp_agents {
            let spec = match AcpLaunchSpec::from_config(agent) {
                Ok(spec) => spec,
                Err(err) => {
                    warn!(instance_id = %agent.instance_id, error = %err, "skipping invalid persisted ACP agent");
                    continue;
                }
            };
            if cli_ids.contains(&spec.instance_id) {
                warn!(
                    instance_id = %spec.instance_id,
                    "ignoring persisted ACP agent because a startup CLI --acp-agent takes precedence"
                );
                continue;
            }
            if desired_persisted.contains_key(&spec.instance_id) {
                warn!(
                    instance_id = %spec.instance_id,
                    "skipping duplicate persisted ACP agent entry"
                );
                continue;
            }
            desired_persisted.insert(spec.instance_id.clone(), (spec, agent.enabled));
        }

        let previous_persisted = self
            .persisted_acp_ids
            .read()
            .expect("persisted acp ids lock poisoned")
            .clone();

        for stale_id in previous_persisted.difference(&desired_persisted.keys().cloned().collect()) {
            self.remove(stale_id);
            registry.unregister(stale_id);
        }

        let mut next_persisted_ids = HashSet::with_capacity(desired_persisted.len());
        for (id, (spec, enabled)) in desired_persisted {
            let spec_matches = matches!(
                self.get(&id),
                Some(ProviderLaunchSpec::Acp(ref existing)) if existing == &spec
            );
            let registry_matches = registry
                .get(&id)
                .is_some_and(|cur| cur.enabled == enabled && cur.display_name == spec.display_name);

            if !(spec_matches && registry_matches) {
                let adapter = Arc::new(AcpProviderAdapter::new(spec.to_adapter_config()));
                let display_name = spec.display_name.clone();
                self.register(ProviderLaunchSpec::Acp(spec));
                registry.register(adapter, display_name, enabled);
                self.bump_generation(&id);
            }
            next_persisted_ids.insert(id);
        }

        *self
            .persisted_acp_ids
            .write()
            .expect("persisted acp ids lock poisoned") = next_persisted_ids;
        Ok(true)
    }
}

#[async_trait]
impl ProviderInstanceRebuilder for ConfiguredProviderRebuilder {
    fn manages_instance(&self, instance_id: &ProviderInstanceId) -> bool {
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

        let (adapter, probe_status): (Arc<dyn ProviderAdapter>, ProviderStatus) = match spec {
            ProviderLaunchSpec::Pi(pi_spec) => {
                let config = resolve_pi_config(&pi_spec, settings)?;
                let status = if !current.enabled {
                    ProviderStatus::Unavailable {
                        reason: "disabled".to_owned(),
                    }
                } else {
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
                    ensure_probe_ready(&instance_id, probed)?
                };
                (Arc::new(PiProviderAdapter::new(config)), status)
            }
            ProviderLaunchSpec::Codex(codex_spec) => {
                let config = resolve_codex_config(&codex_spec, settings)?;
                let status = if !current.enabled {
                    ProviderStatus::Unavailable {
                        reason: "disabled".to_owned(),
                    }
                } else {
                    validate_binary_candidate(&instance_id, &config.binary_path, &config.env)?;
                    let probed = cgear_provider_codex::probe_status_with_timeout(
                        &config.binary_path,
                        &config.env,
                        codex_spec.probe_timeout,
                    )
                    .await;
                    ensure_probe_ready(&instance_id, probed)?
                };
                (Arc::new(CodexProviderAdapter::new(config)), status)
            }
            ProviderLaunchSpec::Antigravity(agy_spec) => {
                let config = resolve_antigravity_config(&agy_spec, settings)?;
                let status = if !current.enabled {
                    ProviderStatus::Unavailable {
                        reason: "disabled".to_owned(),
                    }
                } else {
                    validate_binary_candidate(&instance_id, &config.binary_path, &config.env)?;
                    let probed = cgear_provider_antigravity::probe_status_with_timeout(
                        &config.binary_path,
                        &config.env,
                        agy_spec.probe_timeout,
                    )
                    .await;
                    ensure_probe_ready(&instance_id, probed)?
                };
                (Arc::new(AntigravityProviderAdapter::new(config)), status)
            }
            ProviderLaunchSpec::Claude(claude_spec) => {
                let binary_path = resolve_binary_path(
                    &claude_spec.instance_id,
                    "claudeBin",
                    claude_spec.launch_binary_override.as_ref(),
                    None,
                    &claude_spec.default_binary,
                    false,
                )?;
                let status = if !current.enabled {
                    ProviderStatus::Unavailable {
                        reason: "disabled".to_owned(),
                    }
                } else {
                    validate_binary_candidate(&instance_id, &binary_path, &claude_spec.env)?;
                    ProviderStatus::Ready
                };
                (
                    Arc::new(ClaudeAdapter::new(claude_spec.instance_id, binary_path)),
                    status,
                )
            }
            ProviderLaunchSpec::Acp(acp_spec) => {
                let command = normalize_optional_setting_path(
                    "acpCommand",
                    Some(acp_spec.command.clone()),
                    true,
                )
                .map_err(|reason| ProviderRefreshError::InvalidConfig {
                    instance_id: instance_id.clone(),
                    reason,
                })?
                .ok_or_else(|| ProviderRefreshError::InvalidConfig {
                    instance_id: instance_id.clone(),
                    reason: "ACP command must not be empty.".to_owned(),
                })?;
                let status = if !current.enabled {
                    ProviderStatus::Unavailable {
                        reason: "disabled".to_owned(),
                    }
                } else {
                    validate_binary_candidate(&instance_id, &command, &acp_spec.env)?;
                    let probed = cgear_provider_acp::probe_status_with_timeout(
                        &command,
                        &acp_spec.env,
                        acp_spec.probe_timeout,
                    )
                    .await;
                    ensure_probe_ready(&instance_id, probed)?
                };
                let mut config = acp_spec.to_adapter_config();
                config.command = command;
                (Arc::new(AcpProviderAdapter::new(config)), status)
            }
        };

        let models = if !current.enabled {
            Vec::new()
        } else {
            adapter.list_models().await.map_err(|err| {
                ProviderRefreshError::ProbeFailed {
                    instance_id: instance_id.clone(),
                    reason: err.to_string(),
                }
            })?
        };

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
        assert!(desc.models.is_empty(), "expected no fallback models when agy is missing");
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
    async fn multiple_acp_instances_rebuild_independently() {
        let omp_id = ProviderInstanceId::new("acp-omp");
        let kimi_id = ProviderInstanceId::new("acp-kimi");

        let omp_spec = ProviderLaunchSpec::Acp(AcpLaunchSpec::from_startup(
            omp_id.clone(),
            "OMP ACP",
            "/nonexistent/path/to/omp-acp",
        ));
        let kimi_spec = ProviderLaunchSpec::Acp(
            AcpLaunchSpec::from_startup(
                kimi_id.clone(),
                "Kimi ACP",
                "/nonexistent/path/to/kimi-acp",
            )
            .with_default_model(Some("kimi-k2".to_owned())),
        );

        assert_eq!(omp_spec.driver(), ProviderDriverKind::Acp);
        assert_eq!(kimi_spec.driver(), ProviderDriverKind::Acp);

        let rebuilder = ConfiguredProviderRebuilder::new()
            .with_spec(omp_spec)
            .with_spec(kimi_spec);
        assert!(rebuilder.manages_instance(&omp_id));
        assert!(rebuilder.manages_instance(&kimi_id));

        let settings = ServerSettings::default();
        for (id, display, cmd) in [
            (&omp_id, "OMP ACP", "/nonexistent/path/to/omp-acp"),
            (&kimi_id, "Kimi ACP", "/nonexistent/path/to/kimi-acp"),
        ] {
            let current = RegisteredProvider {
                adapter: Arc::new(AcpProviderAdapter::new(
                    AcpAdapterConfig::new(id.clone(), cmd).with_display_name(display),
                )),
                display_name: display.to_owned(),
                enabled: false,
            };
            let rebuilt = rebuilder
                .rebuild_instance(&current, &settings)
                .await
                .expect("disabled ACP rebuild should succeed");
            assert_eq!(rebuilt.adapter.driver(), ProviderDriverKind::Acp);
            assert_eq!(rebuilt.adapter.instance_id(), id);
            assert_eq!(rebuilt.display_name, display);
            assert!(matches!(
                rebuilt.descriptor.status,
                ProviderStatus::Unavailable { .. }
            ));
        }
    }

    #[test]
    fn acp_config_validation_rejects_builtin_collisions_and_duplicates() {
        for reserved in [
            PI_INSTANCE_ID,
            CODEX_INSTANCE_ID,
            ANTIGRAVITY_INSTANCE_ID,
            CLAUDE_INSTANCE_ID,
        ] {
            assert!(validate_acp_instance_id(reserved).is_err());
        }
        assert!(validate_acp_instance_id("").is_err());
        assert!(validate_acp_instance_id("-bad").is_err());
        assert!(validate_acp_instance_id("bad id").is_err());
        assert_eq!(validate_acp_instance_id("acp-omp").unwrap(), "acp-omp");

        let dup = vec![
            AcpAgentConfig {
                instance_id: "acp-omp".to_owned(),
                display_name: "OMP".to_owned(),
                command: "omp-acp".to_owned(),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                enabled: true,
            },
            AcpAgentConfig {
                instance_id: "acp-omp".to_owned(),
                display_name: "OMP 2".to_owned(),
                command: "omp-acp".to_owned(),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                enabled: true,
            },
        ];
        assert!(validate_acp_agent_configs(&dup).is_err());

        let parsed_compact = parse_acp_agent_arg("acp-kimi:Kimi=/usr/bin/kimi-acp").unwrap();
        assert_eq!(parsed_compact.instance_id, "acp-kimi");
        assert_eq!(parsed_compact.display_name, "Kimi");
        assert_eq!(parsed_compact.command, "/usr/bin/kimi-acp");

        let parsed_json = parse_acp_agent_arg(
            r#"{"instanceId":"acp-omp","displayName":"OMP","command":"/usr/bin/omp-acp","args":["--acp"]}"#,
        )
        .unwrap();
        assert_eq!(parsed_json.instance_id, "acp-omp");
        assert_eq!(parsed_json.args, vec!["--acp"]);
    }

    #[tokio::test]
    async fn persisted_acp_agents_sync_on_rebuild_providers() {
        let registry = ProviderRegistry::new();
        let rebuilder = ConfiguredProviderRebuilder::new();

        let cli_spec = AcpLaunchSpec::from_startup(
            ProviderInstanceId::new("acp-cli"),
            "CLI ACP",
            "/nonexistent/cli-acp",
        );
        registry.register(
            Arc::new(AcpProviderAdapter::new(cli_spec.to_adapter_config())),
            "CLI ACP",
            true,
        );
        rebuilder.register_cli_acp(cli_spec);

        let initial_settings = ServerSettings {
            acp_agents: vec![
                AcpAgentConfig {
                    instance_id: "acp-cli".to_owned(),
                    display_name: "Persisted Shadow".to_owned(),
                    command: "/nonexistent/shadow".to_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    default_model: None,
                    enabled: true,
                },
                AcpAgentConfig {
                    instance_id: "pi".to_owned(),
                    display_name: "Illegal Collision".to_owned(),
                    command: "/nonexistent/pi".to_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    default_model: None,
                    enabled: true,
                },
                AcpAgentConfig {
                    instance_id: "acp-saved-1".to_owned(),
                    display_name: "Saved One".to_owned(),
                    command: "/nonexistent/saved-1".to_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    default_model: None,
                    enabled: true,
                },
                AcpAgentConfig {
                    instance_id: "acp-saved-2".to_owned(),
                    display_name: "Saved Two".to_owned(),
                    command: "/nonexistent/saved-2".to_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    default_model: None,
                    enabled: true,
                },
            ],
            ..ServerSettings::default()
        };

        rebuilder
            .rebuild_providers(&registry, &initial_settings)
            .expect("initial rebuild_providers succeeds");

        assert_eq!(
            registry
                .get(&ProviderInstanceId::new("acp-cli"))
                .unwrap()
                .display_name,
            "CLI ACP",
            "startup CLI ACP spec must keep precedence over persisted entry"
        );
        assert!(registry.get(&ProviderInstanceId::new("pi")).is_none());
        assert!(registry.get(&ProviderInstanceId::new("acp-saved-1")).is_some());
        assert!(registry.get(&ProviderInstanceId::new("acp-saved-2")).is_some());

        let updated_settings = ServerSettings {
            acp_agents: vec![AcpAgentConfig {
                instance_id: "acp-saved-1".to_owned(),
                display_name: "Saved One Disabled".to_owned(),
                command: "/nonexistent/saved-1-v2".to_owned(),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                enabled: false,
            }],
            ..ServerSettings::default()
        };

        rebuilder
            .rebuild_providers(&registry, &updated_settings)
            .expect("updated rebuild_providers succeeds");

        let saved_one = registry
            .get(&ProviderInstanceId::new("acp-saved-1"))
            .expect("acp-saved-1 still registered");
        assert_eq!(saved_one.display_name, "Saved One Disabled");
        assert!(!saved_one.enabled);
        assert!(registry.get(&ProviderInstanceId::new("acp-saved-2")).is_none());
        assert!(!rebuilder.manages_instance(&ProviderInstanceId::new("acp-saved-2")));
        assert!(registry.get(&ProviderInstanceId::new("acp-cli")).is_some());
    }

    #[test]
    fn startup_persisted_acp_agents_require_refresh_flag_and_full_access() {
        let cli = vec![AcpAgentConfig {
            instance_id: "acp-cli".to_owned(),
            display_name: "CLI ACP".to_owned(),
            command: "/usr/bin/cli-acp".to_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
            default_model: None,
            enabled: true,
        }];
        let persisted = vec![AcpAgentConfig {
            instance_id: "acp-persisted".to_owned(),
            display_name: "Persisted ACP".to_owned(),
            command: "/usr/bin/persisted-acp".to_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
            default_model: None,
            enabled: true,
        }];

        let (no_flag, warnings) =
            resolve_startup_acp_agents(&cli, &persisted, false, RuntimeMode::FullAccess);
        assert_eq!(no_flag.len(), 1);
        assert_eq!(no_flag[0].instance_id, "acp-cli");
        assert!(!warnings.is_empty());

        let (restricted, warnings) =
            resolve_startup_acp_agents(&cli, &persisted, true, RuntimeMode::Auto);
        assert_eq!(restricted.len(), 1);
        assert_eq!(restricted[0].instance_id, "acp-cli");
        assert!(!warnings.is_empty());

        let (allowed, warnings) =
            resolve_startup_acp_agents(&cli, &persisted, true, RuntimeMode::FullAccess);
        assert_eq!(allowed.len(), 2);
        assert!(allowed.iter().any(|a| a.instance_id == "acp-cli"));
        assert!(allowed.iter().any(|a| a.instance_id == "acp-persisted"));
        assert!(warnings.is_empty());
    }

    #[tokio::test]
    async fn stale_refresh_cannot_reenable_concurrently_disabled_acp_instance() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "cgear-acp-stale-refresh-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let script = dir.join("slow-acp.py");
        let started = dir.join("started");
        let body = format!(
            r#"#!/usr/bin/env python3
import json, sys, time, pathlib
pathlib.Path({started:?}).write_text("1")
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        time.sleep(0.25)
        print(json.dumps({{"jsonrpc":"2.0","id":rid,"result":{{"protocolVersion":1,"agentCapabilities":{{}}}}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({{"jsonrpc":"2.0","id":rid,"result":{{"sessionId":"s1"}}}}), flush=True)
"#,
            started = started.to_string_lossy()
        );
        std::fs::write(&script, body).expect("write script");
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();

        let id = ProviderInstanceId::new("acp-race");
        let registry = ProviderRegistry::new();
        let rebuilder = Arc::new(ConfiguredProviderRebuilder::new());
        registry.set_instance_rebuilder(rebuilder.clone());

        let enabled_settings = ServerSettings {
            acp_agents: vec![AcpAgentConfig {
                instance_id: id.as_str().to_owned(),
                display_name: "Race ACP".to_owned(),
                command: script.to_string_lossy().into_owned(),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                enabled: true,
            }],
            ..ServerSettings::default()
        };
        rebuilder
            .rebuild_providers(&registry, &enabled_settings)
            .expect("initial enable");

        let reg_clone = registry.clone();
        let id_clone = id.clone();
        let settings_clone = enabled_settings.clone();
        let refresh_task = tokio::spawn(async move {
            reg_clone
                .refresh_instance_with_settings(&id_clone, &settings_clone)
                .await
        });

        for _ in 0..50 {
            if started.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(started.exists(), "slow fake ACP did not start");

        // Concurrently disable the ACP instance while refresh is awaiting list_models().
        let disabled_settings = ServerSettings {
            acp_agents: vec![AcpAgentConfig {
                instance_id: id.as_str().to_owned(),
                display_name: "Race ACP".to_owned(),
                command: script.to_string_lossy().into_owned(),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                enabled: false,
            }],
            ..ServerSettings::default()
        };
        rebuilder
            .rebuild_providers(&registry, &disabled_settings)
            .expect("concurrent disable");

        let refresh_res = refresh_task.await.expect("refresh task join");
        assert!(
            matches!(refresh_res, Err(ProviderRefreshError::ReconfigureUnavailable { .. })),
            "expected stale refresh to be discarded, got: {refresh_res:?}"
        );
        assert!(
            !registry.get(&id).expect("entry still present").enabled,
            "stale refresh must NOT re-enable the concurrently disabled ACP instance"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unrelated_provider_refresh_survives_concurrent_acp_update() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "cgear-acp-unrelated-refresh-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let script = dir.join("slow-acp.py");
        let started = dir.join("started");
        let body = format!(
            r#"#!/usr/bin/env python3
import json, sys, time, pathlib
pathlib.Path({started:?}).write_text("1")
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        time.sleep(0.2)
        print(json.dumps({{"jsonrpc":"2.0","id":rid,"result":{{"protocolVersion":1,"agentCapabilities":{{}}}}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({{"jsonrpc":"2.0","id":rid,"result":{{"sessionId":"s1"}}}}), flush=True)
"#,
            started = started.to_string_lossy()
        );
        std::fs::write(&script, body).expect("write script");
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();

        let id_a = ProviderInstanceId::new("acp-a");
        let id_b = ProviderInstanceId::new("acp-b");
        let registry = ProviderRegistry::new();
        let rebuilder = Arc::new(ConfiguredProviderRebuilder::new());
        registry.set_instance_rebuilder(rebuilder.clone());

        let initial_settings = ServerSettings {
            acp_agents: vec![
                AcpAgentConfig {
                    instance_id: id_a.as_str().to_owned(),
                    display_name: "ACP A".to_owned(),
                    command: script.to_string_lossy().into_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    default_model: None,
                    enabled: true,
                },
                AcpAgentConfig {
                    instance_id: id_b.as_str().to_owned(),
                    display_name: "ACP B".to_owned(),
                    command: script.to_string_lossy().into_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    default_model: None,
                    enabled: true,
                },
            ],
            ..ServerSettings::default()
        };
        rebuilder
            .rebuild_providers(&registry, &initial_settings)
            .expect("initial sync");

        let reg_clone = registry.clone();
        let id_a_clone = id_a.clone();
        let settings_clone = initial_settings.clone();
        let refresh_a = tokio::spawn(async move {
            reg_clone
                .refresh_instance_with_settings(&id_a_clone, &settings_clone)
                .await
        });

        for _ in 0..50 {
            if started.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(started.exists(), "slow fake ACP A did not start");

        // Update only ACP B while ACP A is unchanged and mid-refresh.
        let update_b_settings = ServerSettings {
            acp_agents: vec![
                initial_settings.acp_agents[0].clone(),
                AcpAgentConfig {
                    instance_id: id_b.as_str().to_owned(),
                    display_name: "ACP B".to_owned(),
                    command: script.to_string_lossy().into_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    default_model: None,
                    enabled: false,
                },
            ],
            ..ServerSettings::default()
        };
        rebuilder
            .rebuild_providers(&registry, &update_b_settings)
            .expect("update B");

        let res_a = refresh_a.await.expect("refresh A join");
        assert!(
            res_a.is_ok(),
            "unrelated update to ACP B must NOT invalidate in-flight refresh of ACP A: {res_a:?}"
        );
        assert!(
            !registry.get(&id_b).expect("ACP B present").enabled,
            "ACP B should remain disabled"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_settings_snapshot_cannot_reenable_or_restore_agent() {
        let registry = ProviderRegistry::new();
        let rebuilder = ConfiguredProviderRebuilder::new();
        let id = ProviderInstanceId::new("acp-rev");

        let rev_a = rebuilder.current_settings_revision();
        let snapshot_a = ServerSettings {
            acp_agents: vec![AcpAgentConfig {
                instance_id: id.as_str().to_owned(),
                display_name: "ACP Rev Enabled".to_owned(),
                command: "/nonexistent/acp-rev".to_owned(),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                enabled: true,
            }],
            ..ServerSettings::default()
        };

        // Newer admin save B advances revision and disables the agent.
        let rev_b = rebuilder.next_settings_revision();
        let snapshot_b = ServerSettings {
            acp_agents: vec![AcpAgentConfig {
                instance_id: id.as_str().to_owned(),
                display_name: "ACP Rev Disabled".to_owned(),
                command: "/nonexistent/acp-rev".to_owned(),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                enabled: false,
            }],
            ..ServerSettings::default()
        };
        assert_eq!(
            rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_b, rev_b)
                .unwrap(),
            true
        );
        assert!(!registry.get(&id).unwrap().enabled);

        // Stale refresh reconciling snapshot A must be discarded without re-enabling the agent.
        assert_eq!(
            rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_a, rev_a)
                .unwrap(),
            false
        );
        assert!(!registry.get(&id).unwrap().enabled);

        // Newer save C deletes the agent; stale snapshot A still cannot restore it.
        let rev_c = rebuilder.next_settings_revision();
        let snapshot_c = ServerSettings::default();
        assert_eq!(
            rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_c, rev_c)
                .unwrap(),
            true
        );
        assert!(registry.get(&id).is_none());
        assert_eq!(
            rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_a, rev_a)
                .unwrap(),
            false
        );
        assert!(registry.get(&id).is_none());
    }

    #[test]
    fn acp_launch_spec_resolves_relative_command_against_cwd() {
        let cwd = std::env::current_dir().expect("cwd");
        let spec = AcpLaunchSpec::from_startup(
            ProviderInstanceId::new("acp-rel"),
            "Rel ACP",
            "./bin/my-acp",
        );
        assert_eq!(Path::new(&spec.command), cwd.join("./bin/my-acp"));

        let bare = AcpLaunchSpec::from_startup(
            ProviderInstanceId::new("acp-bare"),
            "Bare ACP",
            "my-acp",
        );
        assert_eq!(bare.command, "my-acp");
    }
}
