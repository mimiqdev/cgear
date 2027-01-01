//! Multi-instance generic ACP v1 agent configuration, launch specs, and serialized
//! settings-revision reconciliation registry.
//!
//! All mutable ACP instance state (`applied_settings_rev`, registered CLI/persisted entries,
//! and per-instance monotonic generations) lives behind a single [`std::sync::Mutex`] inside
//! [`AcpRegistry`] so stale settings snapshots and concurrent refreshes cannot interleave.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cgear_contracts::{
    AcpAgentConfig, ProviderInstanceId, ProviderStatus, RuntimeMode, ServerSettings,
};
use cgear_core::effect_worker::{ProviderRefreshError, ProviderRegistry};
use cgear_provider_acp::{AcpAdapterConfig, AcpProviderAdapter};
use serde_json::Value;
use tracing::warn;

use crate::provider_config::{
    ANTIGRAVITY_INSTANCE_ID, CLAUDE_INSTANCE_ID, CODEX_INSTANCE_ID, DEFAULT_PROBE_TIMEOUT,
    PI_INSTANCE_ID, ensure_probe_ready, normalize_optional_setting_path, validate_binary_candidate,
};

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
                return Err(format!("ACP agent `{id}` args must not contain NUL bytes."));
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

/// Validates and trims ACP agent entries inside [`ServerSettings`] in place.
pub fn sanitize_acp_agent_settings(agents: &mut [AcpAgentConfig]) -> Result<(), String> {
    validate_acp_agent_configs(agents)?;
    for agent in agents {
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

/// Strips raw `env` maps from ACP agent entries before returning settings over HTTP.
pub fn redact_acp_env(agents: &mut [AcpAgentConfig]) {
    for agent in agents {
        agent.env.clear();
    }
}

/// Preserves existing persisted `env` maps when an incoming `PUT /api/settings` `acpAgents`
/// entry omits `env` or sets it to `null`.
pub fn preserve_omitted_acp_env(
    incoming_agents: &[Value],
    existing_agents: &[AcpAgentConfig],
) -> Result<Vec<Value>, serde_json::Error> {
    let mut patched = incoming_agents.to_vec();
    for entry in &mut patched {
        if let Some(entry_obj) = entry.as_object_mut() {
            let env_missing = matches!(entry_obj.get("env"), None | Some(Value::Null));
            if env_missing
                && let Some(id) = entry_obj
                    .get("instanceId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                && let Some(existing) = existing_agents.iter().find(|a| a.instance_id.trim() == id)
            {
                entry_obj.insert("env".to_owned(), serde_json::to_value(&existing.env)?);
            }
        }
    }
    Ok(patched)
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
        let (merged, _) = merge_acp_agent_configs(cli_agents, &[]);
        (merged, warnings)
    }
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

/// Validates and optionally probes an [`AcpLaunchSpec`], returning a ready-to-register adapter.
pub(crate) async fn build_acp_adapter(
    instance_id: &ProviderInstanceId,
    spec: &AcpLaunchSpec,
    enabled: bool,
) -> Result<(Arc<AcpProviderAdapter>, ProviderStatus), ProviderRefreshError> {
    let command = normalize_optional_setting_path("acpCommand", Some(spec.command.clone()), true)
        .map_err(|reason| ProviderRefreshError::InvalidConfig {
            instance_id: instance_id.clone(),
            reason,
        })?
        .ok_or_else(|| ProviderRefreshError::InvalidConfig {
            instance_id: instance_id.clone(),
            reason: "ACP command must not be empty.".to_owned(),
        })?;
    let status = if !enabled {
        ProviderStatus::Unavailable {
            reason: "disabled".to_owned(),
        }
    } else {
        validate_binary_candidate(instance_id, &command, &spec.env)?;
        let probed =
            cgear_provider_acp::probe_status_with_timeout(&command, &spec.env, spec.probe_timeout)
                .await;
        ensure_probe_ready(instance_id, probed)?
    };
    let mut config = spec.to_adapter_config();
    config.command = command;
    Ok((Arc::new(AcpProviderAdapter::new(config)), status))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AcpInstanceSource {
    Cli,
    Persisted,
}

struct AcpInstanceEntry {
    spec: AcpLaunchSpec,
    source: AcpInstanceSource,
}

#[derive(Default)]
struct AcpRegistryState {
    applied_settings_rev: u64,
    instances: HashMap<ProviderInstanceId, AcpInstanceEntry>,
    generations: HashMap<ProviderInstanceId, u64>,
}

impl AcpRegistryState {
    fn bump_generation(&mut self, instance_id: &ProviderInstanceId) {
        let entry = self.generations.entry(instance_id.clone()).or_insert(0);
        *entry = entry.wrapping_add(1);
    }

    fn generation(&self, instance_id: &ProviderInstanceId) -> u64 {
        self.generations.get(instance_id).copied().unwrap_or(0)
    }
}

/// Coherent reconciliation boundary owning `(applied_settings_rev, instances, generations)`
/// behind a single lock so stale settings snapshots and concurrent refreshes cannot race.
#[derive(Clone, Default)]
pub struct AcpRegistry {
    next_settings_rev: Arc<AtomicU64>,
    state: Arc<Mutex<AcpRegistryState>>,
}

impl AcpRegistry {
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
        self.state
            .lock()
            .expect("acp registry lock poisoned")
            .generation(instance_id)
    }

    pub fn contains(&self, instance_id: &ProviderInstanceId) -> bool {
        self.state
            .lock()
            .expect("acp registry lock poisoned")
            .instances
            .contains_key(instance_id)
    }

    pub fn get(&self, instance_id: &ProviderInstanceId) -> Option<AcpLaunchSpec> {
        self.state
            .lock()
            .expect("acp registry lock poisoned")
            .instances
            .get(instance_id)
            .map(|e| e.spec.clone())
    }

    /// Registers a startup CLI ACP spec whose `instance_id` takes precedence over persisted settings.
    pub fn register_cli(&self, spec: AcpLaunchSpec) {
        let id = spec.instance_id.clone();
        let mut st = self.state.lock().expect("acp registry lock poisoned");
        let changed = !matches!(
            st.instances.get(&id),
            Some(existing) if existing.spec == spec
        );
        st.instances.insert(
            id.clone(),
            AcpInstanceEntry {
                spec,
                source: AcpInstanceSource::Cli,
            },
        );
        if changed {
            st.bump_generation(&id);
        }
    }

    /// Registers a persisted ACP spec loaded from `ServerSettings.acp_agents` unless a CLI entry
    /// already owns the same `instance_id`.
    pub fn register_persisted(&self, spec: AcpLaunchSpec) {
        let id = spec.instance_id.clone();
        let mut st = self.state.lock().expect("acp registry lock poisoned");
        if matches!(
            st.instances.get(&id),
            Some(existing) if existing.source == AcpInstanceSource::Cli
        ) {
            return;
        }
        let changed = !matches!(
            st.instances.get(&id),
            Some(existing) if existing.spec == spec
        );
        st.instances.insert(
            id.clone(),
            AcpInstanceEntry {
                spec,
                source: AcpInstanceSource::Persisted,
            },
        );
        if changed {
            st.bump_generation(&id);
        }
    }

    pub fn remove(&self, instance_id: &ProviderInstanceId) -> Option<AcpLaunchSpec> {
        let mut st = self.state.lock().expect("acp registry lock poisoned");
        let removed = st.instances.remove(instance_id).map(|e| e.spec);
        if removed.is_some() {
            st.bump_generation(instance_id);
        }
        removed
    }

    /// Reconciles persisted `ServerSettings.acp_agents` into both this registry and `registry`.
    /// Startup CLI ACP specs always keep precedence over persisted entries.
    pub fn reconcile_settings(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
    ) -> Result<(), ProviderRefreshError> {
        let rev = self.next_settings_revision();
        let _ = self.reconcile_settings_at_revision(registry, settings, rev)?;
        Ok(())
    }

    /// Reconciles persisted `ServerSettings.acp_agents` under the single state lock.
    /// Returns `Ok(false)` when `snapshot_revision` is older than the latest applied revision.
    pub fn reconcile_settings_at_revision(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
        snapshot_revision: u64,
    ) -> Result<bool, ProviderRefreshError> {
        let mut st = self.state.lock().expect("acp registry lock poisoned");
        if snapshot_revision < st.applied_settings_rev {
            warn!(
                snapshot_revision,
                applied_revision = st.applied_settings_rev,
                "discarding stale ServerSettings.acp_agents snapshot during reconciliation"
            );
            return Ok(false);
        }
        st.applied_settings_rev = snapshot_revision;

        let mut desired_persisted = HashMap::<ProviderInstanceId, (AcpLaunchSpec, bool)>::new();
        for agent in &settings.acp_agents {
            let spec = match AcpLaunchSpec::from_config(agent) {
                Ok(spec) => spec,
                Err(err) => {
                    warn!(instance_id = %agent.instance_id, error = %err, "skipping invalid persisted ACP agent");
                    continue;
                }
            };
            if matches!(
                st.instances.get(&spec.instance_id),
                Some(existing) if existing.source == AcpInstanceSource::Cli
            ) {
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

        let stale_ids: Vec<ProviderInstanceId> = st
            .instances
            .iter()
            .filter(|(id, entry)| {
                entry.source == AcpInstanceSource::Persisted && !desired_persisted.contains_key(*id)
            })
            .map(|(id, _)| id.clone())
            .collect();

        for stale_id in stale_ids {
            st.instances.remove(&stale_id);
            st.bump_generation(&stale_id);
            registry.unregister(&stale_id);
        }

        for (id, (spec, enabled)) in desired_persisted {
            let spec_matches = matches!(
                st.instances.get(&id),
                Some(existing) if existing.spec == spec
            );
            let registry_matches = registry
                .get(&id)
                .is_some_and(|cur| cur.enabled == enabled && cur.display_name == spec.display_name);

            if !(spec_matches && registry_matches) {
                let adapter = Arc::new(AcpProviderAdapter::new(spec.to_adapter_config()));
                let display_name = spec.display_name.clone();
                st.instances.insert(
                    id.clone(),
                    AcpInstanceEntry {
                        spec,
                        source: AcpInstanceSource::Persisted,
                    },
                );
                registry.register(adapter, display_name, enabled);
                st.bump_generation(&id);
            }
        }

        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider_config::ConfiguredProviderRebuilder;
    use cgear_contracts::ProviderDriverKind;
    use cgear_core::effect_worker::{ProviderInstanceRebuilder, RegisteredProvider};
    use cgear_core::ProviderRegistry;

    #[tokio::test]
    async fn multiple_acp_instances_rebuild_independently() {
        let omp_id = ProviderInstanceId::new("acp-omp");
        let kimi_id = ProviderInstanceId::new("acp-kimi");

        let omp_spec = AcpLaunchSpec::from_startup(
            omp_id.clone(),
            "OMP ACP",
            "/nonexistent/path/to/omp-acp",
        );
        let kimi_spec = AcpLaunchSpec::from_startup(
            kimi_id.clone(),
            "Kimi ACP",
            "/nonexistent/path/to/kimi-acp",
        )
        .with_default_model(Some("kimi-k2".to_owned()));

        let rebuilder = ConfiguredProviderRebuilder::new();
        rebuilder.register_cli_acp(omp_spec);
        rebuilder.register_cli_acp(kimi_spec);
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

        let dir =
            std::env::temp_dir().join(format!("cgear-acp-stale-refresh-{}", uuid::Uuid::new_v4()));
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
            matches!(
                refresh_res,
                Err(ProviderRefreshError::ReconfigureUnavailable { .. })
            ),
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
        assert!(
            rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_b, rev_b)
                .unwrap()
        );
        assert!(!registry.get(&id).unwrap().enabled);

        // Stale refresh reconciling snapshot A must be discarded without re-enabling the agent.
        assert!(
            !rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_a, rev_a)
                .unwrap()
        );
        assert!(!registry.get(&id).unwrap().enabled);

        // Newer save C deletes the agent; stale snapshot A still cannot restore it.
        let rev_c = rebuilder.next_settings_revision();
        let snapshot_c = ServerSettings::default();
        assert!(
            rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_c, rev_c)
                .unwrap()
        );
        assert!(registry.get(&id).is_none());
        assert!(
            !rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_a, rev_a)
                .unwrap()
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

        let bare =
            AcpLaunchSpec::from_startup(ProviderInstanceId::new("acp-bare"), "Bare ACP", "my-acp");
        assert_eq!(bare.command, "my-acp");
    }
}
