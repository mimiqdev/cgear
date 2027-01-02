//! Multi-instance generic ACP v1 agent configuration, launch specs, and serialized
//! settings-revision reconciliation registry.
//!
//! All mutable provider reconciliation state (`applied_settings_rev`, registered CLI/persisted
//! ACP entries, applied built-in entries, and per-instance monotonic generations) lives behind
//! a single [`std::sync::Mutex`] inside [`AcpRegistry`] so stale settings snapshots and
//! concurrent refreshes cannot interleave.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cgear_contracts::{
    ProviderDriverKind, ProviderInstanceId, ProviderSettingsEntry, ProviderStatus, RuntimeMode,
    ServerSettings,
};
use cgear_core::effect_worker::{ProviderRefreshError, ProviderRegistry};
use cgear_provider_acp::{AcpAdapterConfig, AcpProviderAdapter};
use serde_json::Value;
use tracing::warn;

use crate::provider_config::{
    ANTIGRAVITY_INSTANCE_ID, CLAUDE_INSTANCE_ID, CODEX_INSTANCE_ID, DEFAULT_PROBE_TIMEOUT,
    PI_INSTANCE_ID, ensure_probe_ready, normalize_optional_setting_path, validate_binary_candidate,
    validate_provider_env,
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

/// Validates a single custom ACP [`ProviderSettingsEntry`] for safe ID, command, args, env, and driver.
pub fn validate_acp_provider_entry(
    raw_id: &str,
    entry: &ProviderSettingsEntry,
) -> Result<(), String> {
    let id = validate_acp_instance_id(raw_id)?;
    // driver-branch-ok: ACP validation ensures custom instances declare the ACP driver.
    if entry.driver != ProviderDriverKind::Acp {
        return Err(format!(
            "Custom provider `{id}` must use driver `acp`."
        ));
    }
    let display_name = entry
        .display_name
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    if display_name.is_empty() {
        return Err(format!(
            "ACP agent `{id}` must specify a non-empty `displayName`."
        ));
    }
    if display_name.chars().any(char::is_control) {
        return Err(format!(
            "ACP agent `{id}` `displayName` must not contain control characters."
        ));
    }
    let command = normalize_optional_setting_path(
        &format!("providers.{id}.command"),
        entry.command.clone(),
        true,
    )?;
    if command.is_none() {
        return Err(format!(
            "ACP agent `{id}` must specify a non-empty `command`."
        ));
    }
    for arg in &entry.args {
        if arg.contains('\0') {
            return Err(format!("ACP agent `{id}` args must not contain NUL bytes."));
        }
    }
    validate_provider_env(&id, &entry.env)?;
    if let Some(model) = &entry.default_model
        && model.contains('\0')
    {
        return Err(format!(
            "ACP agent `{id}` `defaultModel` must not contain NUL bytes."
        ));
    }
    if entry.options.gemini_dir.is_some() {
        return Err(format!(
            "ACP agent `{id}` does not support `options.geminiDir`."
        ));
    }
    Ok(())
}

/// Validates a map of custom ACP [`ProviderSettingsEntry`] values.
pub fn validate_acp_agent_configs(
    agents: &BTreeMap<String, ProviderSettingsEntry>,
) -> Result<(), String> {
    for (id, entry) in agents {
        if id != id.trim() {
            return Err(format!(
                "ACP agent `instanceId` `{id}` must not have leading or trailing whitespace."
            ));
        }
        validate_acp_provider_entry(id, entry)?;
    }
    Ok(())
}

/// Validates and trims a single ACP [`ProviderSettingsEntry`] in place.
pub fn sanitize_acp_provider_entry(
    id: &str,
    entry: &mut ProviderSettingsEntry,
) -> Result<(), String> {
    validate_acp_provider_entry(id, entry)?;
    entry.display_name = entry
        .display_name
        .take()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    entry.command = entry
        .command
        .take()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    entry.default_model = entry
        .default_model
        .take()
        .map(|m| m.trim().to_owned())
        .filter(|m| !m.is_empty());
    Ok(())
}

/// Parses a CLI `--acp-agent` argument as either JSON object (`{ instanceId, displayName, command, ... }`)
/// or `id=command` / `id:display_name=command`.
pub fn parse_acp_agent_arg(raw: &str) -> Result<(String, ProviderSettingsEntry), String> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') {
        let obj: Value =
            serde_json::from_str(trimmed).map_err(|err| format!("invalid --acp-agent JSON: {err}"))?;
        let Some(map) = obj.as_object() else {
            return Err("invalid --acp-agent JSON: expected an object".to_owned());
        };
        let instance_id = map
            .get("instanceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "invalid --acp-agent JSON: missing `instanceId`".to_owned())?
            .to_owned();
        let display_name = map
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let command = map
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let args: Vec<String> = match map.get("args") {
            None | Some(Value::Null) => Vec::new(),
            Some(v) => serde_json::from_value(v.clone())
                .map_err(|err| format!("invalid --acp-agent `args`: {err}"))?,
        };
        let env: BTreeMap<String, String> = match map.get("env") {
            None | Some(Value::Null) => BTreeMap::new(),
            Some(v) => serde_json::from_value(v.clone())
                .map_err(|err| format!("invalid --acp-agent `env`: {err}"))?,
        };
        let default_model = map
            .get("defaultModel")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let enabled = match map.get("enabled") {
            None | Some(Value::Null) => true,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err("invalid --acp-agent `enabled`: expected boolean".to_owned()),
        };
        let entry = ProviderSettingsEntry {
            // driver-branch-ok: CLI --acp-agent always constructs an ACP provider entry.
            driver: ProviderDriverKind::Acp,
            enabled,
            display_name,
            command,
            args,
            env,
            default_model,
            options: Default::default(),
        };
        validate_acp_provider_entry(&instance_id, &entry)?;
        return Ok((instance_id, entry));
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
    let entry = ProviderSettingsEntry {
        // driver-branch-ok: CLI --acp-agent always constructs an ACP provider entry.
        driver: ProviderDriverKind::Acp,
        enabled: true,
        display_name: Some(display_name.to_owned()),
        command: Some(command.trim().to_owned()),
        args: Vec::new(),
        env: BTreeMap::new(),
        default_model: None,
        options: Default::default(),
    };
    validate_acp_provider_entry(id, &entry)?;
    Ok((id.to_owned(), entry))
}

fn is_builtin_id(id: &str) -> bool {
    matches!(
        id,
        PI_INSTANCE_ID | CODEX_INSTANCE_ID | ANTIGRAVITY_INSTANCE_ID | CLAUDE_INSTANCE_ID
    )
}

/// Merges CLI `--acp-agent` configs (higher precedence) with persisted custom ACP entries
/// from `ServerSettings.providers`. Built-in provider entries are skipped here and handled
/// by `provider_config`.
pub fn merge_acp_agent_configs(
    cli_agents: &BTreeMap<String, ProviderSettingsEntry>,
    persisted_providers: &BTreeMap<String, ProviderSettingsEntry>,
) -> (BTreeMap<String, ProviderSettingsEntry>, Vec<String>) {
    let mut merged = BTreeMap::new();
    let mut warnings = Vec::new();

    for (id, entry) in cli_agents {
        merged.insert(id.trim().to_owned(), entry.clone());
    }

    for (raw_id, entry) in persisted_providers {
        let id = raw_id.trim();
        if is_builtin_id(id) {
            continue;
        }
        if let Err(err) = validate_acp_provider_entry(id, entry) {
            warnings.push(format!(
                "skipping invalid persisted ACP agent `{id}`: {err}"
            ));
            continue;
        }
        if merged.contains_key(id) {
            warnings.push(format!(
                "skipping persisted ACP agent `{id}` because a CLI or earlier entry takes precedence"
            ));
            continue;
        }
        merged.insert(id.to_owned(), entry.clone());
    }

    (merged, warnings)
}

/// Resolves startup ACP agents obeying the host-controlled executable path policy.
/// CLI `--acp-agent` specs are operator-supplied and always load; persisted custom ACP entries
/// in `ServerSettings.providers` only load when `allow_provider_path_refresh` is enabled
/// AND `host_max_runtime_mode == RuntimeMode::FullAccess`.
pub fn resolve_startup_acp_agents(
    cli_agents: &BTreeMap<String, ProviderSettingsEntry>,
    persisted_providers: &BTreeMap<String, ProviderSettingsEntry>,
    allow_provider_path_refresh: bool,
    host_max_runtime_mode: RuntimeMode,
) -> (BTreeMap<String, ProviderSettingsEntry>, Vec<String>) {
    if allow_provider_path_refresh && host_max_runtime_mode == RuntimeMode::FullAccess {
        merge_acp_agent_configs(cli_agents, persisted_providers)
    } else {
        let persisted_acp_count = persisted_providers
            .keys()
            .filter(|id| !is_builtin_id(id.trim()))
            .count();
        let warnings = if persisted_acp_count > 0 {
            vec![format!(
                "skipping {persisted_acp_count} persisted ServerSettings.providers custom ACP entry(s) because --allow-provider-path-refresh with --max-permission full-access is not enabled"
            )]
        } else {
            Vec::new()
        };
        let (merged, _) = merge_acp_agent_configs(cli_agents, &BTreeMap::new());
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
    pub fn from_entry(
        instance_id: &str,
        entry: &ProviderSettingsEntry,
    ) -> Result<Self, ProviderRefreshError> {
        let id = instance_id.trim();
        validate_acp_provider_entry(id, entry).map_err(|reason| {
            ProviderRefreshError::InvalidConfig {
                instance_id: ProviderInstanceId::new(id),
                reason,
            }
        })?;
        Ok(Self {
            instance_id: ProviderInstanceId::new(id),
            display_name: entry.display_name.as_deref().unwrap_or(id).trim().to_owned(),
            command: resolve_acp_command_path(entry.command.as_deref().unwrap_or_default()),
            args: entry.args.clone(),
            env: entry.env.clone(),
            default_model: entry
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
        let mut command = self.command.clone();
        let mut env = self.env.clone();
        crate::secrets::launch::prepare(&mut command, &mut env);
        AcpAdapterConfig::new(self.instance_id.clone(), command)
            .with_display_name(self.display_name.clone())
            .with_args(self.args.clone())
            .with_env(env)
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
    let config = spec.to_adapter_config();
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
    applied_builtin_entries: HashMap<ProviderInstanceId, Option<ProviderSettingsEntry>>,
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

/// Coherent reconciliation boundary owning `(applied_settings_rev, instances, generations,
/// applied_builtin_entries)` behind a single lock so stale settings snapshots and concurrent
/// refreshes cannot race across either custom ACP or built-in providers.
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

    pub fn bump_generation(&self, instance_id: &ProviderInstanceId) {
        self.state
            .lock()
            .expect("acp registry lock poisoned")
            .bump_generation(instance_id);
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

    /// Registers a persisted ACP spec loaded from `ServerSettings.providers` unless a CLI entry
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

    /// Reconciles persisted custom ACP entries into both this registry and `registry`.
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

    /// Reconciles persisted custom ACP entries under the single state lock.
    /// Returns `Ok(false)` when `snapshot_revision` is older than the latest applied revision.
    pub fn reconcile_settings_at_revision(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
        snapshot_revision: u64,
    ) -> Result<bool, ProviderRefreshError> {
        self.reconcile_settings_with_builtins_at_revision(
            registry,
            settings,
            snapshot_revision,
            |_| Ok(Vec::new()),
        )
    }

    /// Reconciles custom ACP entries AND runs `reconcile_builtins` under the single state lock.
    /// Returns `Ok(false)` when `snapshot_revision` is older than the latest applied revision.
    pub(crate) fn reconcile_settings_with_builtins_at_revision<F>(
        &self,
        registry: &ProviderRegistry,
        settings: &ServerSettings,
        snapshot_revision: u64,
        reconcile_builtins: F,
    ) -> Result<bool, ProviderRefreshError>
    where
        F: FnOnce(
            &mut HashMap<ProviderInstanceId, Option<ProviderSettingsEntry>>,
        ) -> Result<Vec<ProviderInstanceId>, ProviderRefreshError>,
    {
        let mut st = self.state.lock().expect("acp registry lock poisoned");
        if snapshot_revision < st.applied_settings_rev {
            warn!(
                snapshot_revision,
                applied_revision = st.applied_settings_rev,
                "discarding stale ServerSettings.providers snapshot during reconciliation"
            );
            return Ok(false);
        }
        st.applied_settings_rev = snapshot_revision;

        let changed_builtins = reconcile_builtins(&mut st.applied_builtin_entries)?;
        for id in changed_builtins {
            st.bump_generation(&id);
        }

        let mut desired_persisted = HashMap::<ProviderInstanceId, (AcpLaunchSpec, bool)>::new();
        for (raw_id, entry) in &settings.providers {
            let id = raw_id.trim();
            if is_builtin_id(id) {
                continue;
            }
            let spec = match AcpLaunchSpec::from_entry(id, entry) {
                Ok(spec) => spec,
                Err(err) => {
                    warn!(instance_id = %id, error = %err, "skipping invalid persisted ACP agent");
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
            desired_persisted.insert(spec.instance_id.clone(), (spec, entry.enabled));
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
    use cgear_core::ProviderRegistry;
    use cgear_core::effect_worker::{ProviderInstanceRebuilder, RegisteredProvider};

    fn acp_entry(
        display_name: &str,
        command: &str,
        enabled: bool,
    ) -> ProviderSettingsEntry {
        ProviderSettingsEntry {
            driver: ProviderDriverKind::Acp,
            enabled,
            display_name: Some(display_name.to_owned()),
            command: Some(command.to_owned()),
            args: Vec::new(),
            env: BTreeMap::new(),
            default_model: None,
            options: Default::default(),
        }
    }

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
    fn acp_config_validation_rejects_builtin_collisions_and_invalid_fields() {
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

        let mut wrong_driver = acp_entry("Bad", "my-acp", true);
        wrong_driver.driver = ProviderDriverKind::Pi;
        assert!(validate_acp_provider_entry("acp-bad", &wrong_driver).is_err());

        let mut bad_gemini = acp_entry("Bad", "my-acp", true);
        bad_gemini.options.gemini_dir = Some("/tmp/gemini".to_owned());
        assert!(validate_acp_provider_entry("acp-bad", &bad_gemini).is_err());

        let mut reserved_env = acp_entry("Bad", "my-acp", true);
        reserved_env
            .env
            .insert("CGEAR_MCP_BEARER_TOKEN".to_owned(), "evil".to_owned());
        assert!(validate_acp_provider_entry("acp-bad", &reserved_env).is_err());

        let (id, parsed_compact) = parse_acp_agent_arg("acp-kimi:Kimi=/usr/bin/kimi-acp").unwrap();
        assert_eq!(id, "acp-kimi");
        assert_eq!(parsed_compact.display_name.as_deref(), Some("Kimi"));
        assert_eq!(parsed_compact.command.as_deref(), Some("/usr/bin/kimi-acp"));

        let (id, parsed_json) = parse_acp_agent_arg(
            r#"{"instanceId":"acp-omp","displayName":"OMP","command":"/usr/bin/omp-acp","args":["--acp"]}"#,
        )
        .unwrap();
        assert_eq!(id, "acp-omp");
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

        let mut providers = BTreeMap::new();
        providers.insert(
            "acp-cli".to_owned(),
            acp_entry("Persisted Shadow", "/nonexistent/shadow", true),
        );
        providers.insert(
            "acp-saved-1".to_owned(),
            acp_entry("Saved One", "/nonexistent/saved-1", true),
        );
        providers.insert(
            "acp-saved-2".to_owned(),
            acp_entry("Saved Two", "/nonexistent/saved-2", true),
        );

        let initial_settings = ServerSettings {
            providers,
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
        assert!(registry.get(&ProviderInstanceId::new("acp-saved-1")).is_some());
        assert!(registry.get(&ProviderInstanceId::new("acp-saved-2")).is_some());

        let mut updated_providers = BTreeMap::new();
        updated_providers.insert(
            "acp-saved-1".to_owned(),
            acp_entry("Saved One Disabled", "/nonexistent/saved-1-v2", false),
        );
        let updated_settings = ServerSettings {
            providers: updated_providers,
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
        let mut cli = BTreeMap::new();
        cli.insert("acp-cli".to_owned(), acp_entry("CLI ACP", "/usr/bin/cli-acp", true));

        let mut persisted = BTreeMap::new();
        persisted.insert(
            "acp-persisted".to_owned(),
            acp_entry("Persisted ACP", "/usr/bin/persisted-acp", true),
        );

        let (no_flag, warnings) =
            resolve_startup_acp_agents(&cli, &persisted, false, RuntimeMode::FullAccess);
        assert_eq!(no_flag.len(), 1);
        assert!(no_flag.contains_key("acp-cli"));
        assert!(!warnings.is_empty());

        let (restricted, warnings) =
            resolve_startup_acp_agents(&cli, &persisted, true, RuntimeMode::Auto);
        assert_eq!(restricted.len(), 1);
        assert!(restricted.contains_key("acp-cli"));
        assert!(!warnings.is_empty());

        let (allowed, warnings) =
            resolve_startup_acp_agents(&cli, &persisted, true, RuntimeMode::FullAccess);
        assert_eq!(allowed.len(), 2);
        assert!(allowed.contains_key("acp-cli"));
        assert!(allowed.contains_key("acp-persisted"));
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

        let mut enabled_map = BTreeMap::new();
        enabled_map.insert(
            id.as_str().to_owned(),
            acp_entry("Race ACP", &script.to_string_lossy(), true),
        );
        let enabled_settings = ServerSettings {
            providers: enabled_map,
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

        let mut disabled_map = BTreeMap::new();
        disabled_map.insert(
            id.as_str().to_owned(),
            acp_entry("Race ACP", &script.to_string_lossy(), false),
        );
        let disabled_settings = ServerSettings {
            providers: disabled_map,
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

        let mut initial_map = BTreeMap::new();
        initial_map.insert(
            id_a.as_str().to_owned(),
            acp_entry("ACP A", &script.to_string_lossy(), true),
        );
        initial_map.insert(
            id_b.as_str().to_owned(),
            acp_entry("ACP B", &script.to_string_lossy(), true),
        );
        let initial_settings = ServerSettings {
            providers: initial_map.clone(),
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

        let mut update_b_map = initial_map;
        update_b_map.insert(
            id_b.as_str().to_owned(),
            acp_entry("ACP B", &script.to_string_lossy(), false),
        );
        let update_b_settings = ServerSettings {
            providers: update_b_map,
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
        let mut map_a = BTreeMap::new();
        map_a.insert(
            id.as_str().to_owned(),
            acp_entry("ACP Rev Enabled", "/nonexistent/acp-rev", true),
        );
        let snapshot_a = ServerSettings {
            providers: map_a,
            ..ServerSettings::default()
        };

        let rev_b = rebuilder.next_settings_revision();
        let mut map_b = BTreeMap::new();
        map_b.insert(
            id.as_str().to_owned(),
            acp_entry("ACP Rev Disabled", "/nonexistent/acp-rev", false),
        );
        let snapshot_b = ServerSettings {
            providers: map_b,
            ..ServerSettings::default()
        };
        assert!(
            rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_b, rev_b)
                .unwrap()
        );
        assert!(!registry.get(&id).unwrap().enabled);

        assert!(
            !rebuilder
                .rebuild_providers_for_revision(&registry, &snapshot_a, rev_a)
                .unwrap()
        );
        assert!(!registry.get(&id).unwrap().enabled);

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
