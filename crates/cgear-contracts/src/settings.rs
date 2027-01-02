use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::ids::{IsoDateTime, ProjectId, SessionId, ThreadId};
use crate::permissions::RuntimeMode;
use crate::provider::{ModelSelection, ProviderDriverKind};
use crate::rpc::AuthScope;
use crate::workspace::{WorkspaceBackendKind, WorkspaceMode};

/// Sentinel ISO timestamp used when a thread is snoozed indefinitely.
pub const INDEFINITE_SNOOZE_UNTIL: &str = "9999-12-31T23:59:59.000Z";

fn default_full_access_runtime_mode() -> RuntimeMode {
    RuntimeMode::FullAccess
}

fn default_shared_workspace_mode() -> WorkspaceMode {
    WorkspaceMode::Shared
}

fn default_git_worktree_backend() -> WorkspaceBackendKind {
    WorkspaceBackendKind::GitWorktree
}

/// Global opt-in Orchestrator capability gate scoped per environment.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrchestratorMode {
    #[default]
    V1,
    V2,
}

fn default_git_fetch_interval() -> u64 {
    30_000
}

fn default_auto_title_enabled() -> bool {
    true
}

fn default_true() -> bool {
    true
}

/// Driver-specific optional configuration scoped to a single provider instance entry.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSpecificOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gemini_dir: Option<String>,
}

impl ProviderSpecificOptions {
    pub fn is_empty(&self) -> bool {
        self.gemini_dir.is_none()
    }
}

/// Unified per-provider configuration entry keyed by `instanceId` in `ServerSettings.providers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSettingsEntry {
    pub driver: ProviderDriverKind,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "ProviderSpecificOptions::is_empty")]
    pub options: ProviderSpecificOptions,
}

impl ProviderSettingsEntry {
    pub fn new(driver: ProviderDriverKind) -> Self {
        Self {
            driver,
            enabled: true,
            display_name: None,
            command: None,
            args: Vec::new(),
            env: BTreeMap::new(),
            default_model: None,
            options: ProviderSpecificOptions::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSettings {
    #[serde(default = "default_full_access_runtime_mode")]
    pub default_runtime_mode: RuntimeMode,
    #[serde(default = "default_shared_workspace_mode")]
    pub default_workspace_mode: WorkspaceMode,
    #[serde(default = "default_git_worktree_backend")]
    pub default_workspace_backend: WorkspaceBackendKind,
    #[serde(default)]
    pub orchestrator_mode: OrchestratorMode,
    #[serde(default = "default_auto_title_enabled")]
    pub auto_title_enabled: bool,
    /// Holds an OS sleep inhibitor while agents are working (default true, matching T3 Code).
    #[serde(default = "default_true")]
    pub keep_awake_while_agents_work: bool,
    /// Automatically continue interrupted threads after a server restart (default true, matching T3 Code).
    #[serde(default = "default_true")]
    pub continue_threads_after_server_update: bool,
    /// Lets a full-access peer link get a one-time client pairing code for this host,
    /// so a person viewing a linked thread can connect here in one step (default true, matching T3 Code).
    #[serde(default = "default_true")]
    pub allow_peer_client_pairing: bool,
    /// Milliseconds between active Git status fetches. Zero disables background fetch.
    #[serde(default = "default_git_fetch_interval")]
    pub automatic_git_fetch_interval: u64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub providers: BTreeMap<String, ProviderSettingsEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layerfs_bin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layerfs_root: Option<String>,
    /// Zero disables only the idle timer. Settlement and archive still release mounts.
    #[serde(default = "default_layerfs_idle_unmount_minutes")]
    pub layerfs_idle_unmount_minutes: Option<u32>,
    #[serde(default)]
    pub custom_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_threshold_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_idle_minutes: Option<u32>,
}

pub const DEFAULT_LAYERFS_IDLE_UNMOUNT_MINUTES: u32 = 45;

fn default_layerfs_idle_unmount_minutes() -> Option<u32> {
    Some(DEFAULT_LAYERFS_IDLE_UNMOUNT_MINUTES)
}

impl Default for ServerSettings {
    fn default() -> Self {
        Self {
            default_runtime_mode: RuntimeMode::FullAccess,
            default_workspace_mode: WorkspaceMode::Shared,
            default_workspace_backend: WorkspaceBackendKind::GitWorktree,
            orchestrator_mode: OrchestratorMode::V1,
            auto_title_enabled: true,
            keep_awake_while_agents_work: true,
            continue_threads_after_server_update: true,
            allow_peer_client_pairing: true,
            automatic_git_fetch_interval: default_git_fetch_interval(),
            providers: BTreeMap::new(),
            layerfs_bin: None,
            layerfs_root: None,
            layerfs_idle_unmount_minutes: default_layerfs_idle_unmount_minutes(),
            custom_instructions: None,
            auto_compact_threshold_tokens: None,
            auto_compact_idle_minutes: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum McpTransport {
    #[serde(rename_all = "camelCase")]
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
    #[serde(rename_all = "camelCase")]
    Http {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    pub enabled: bool,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}

/// A reusable Worker role saved in the Lead's environment. Every field only fills or narrows a
/// `delegate_task` call; a preset never carries Topic, project, task, or secret content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerPreset {
    pub id: String,
    pub name: String,
    /// Role and responsibility text added to the Worker's instructions.
    #[serde(default)]
    pub responsibility: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<ModelSelection>,
    /// Upper bound for the Worker's runtime mode; never raises the delegation ceiling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_ceiling: Option<RuntimeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<crate::permissions::InteractionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<WorkspaceMode>,
    /// Blind reviewers get fresh context and default-deny MCP isolation.
    #[serde(default)]
    pub blind: bool,
    pub revision: u32,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpServerProbeStatus {
    Connected,
    Disabled,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeToolSummary {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerProbeResult {
    pub server_id: String,
    pub name: String,
    pub ok: bool,
    pub status: McpServerProbeStatus,
    pub tool_count: usize,
    #[serde(default)]
    pub tools: Vec<McpProbeToolSummary>,
    pub latency_ms: u64,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledThreadStrategy {
    #[default]
    Reuse,
    NewThread,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskRecord {
    pub id: String,
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    pub thread_id: Option<ThreadId>,
    pub name: String,
    pub cron_expression: Option<String>,
    pub run_at: Option<IsoDateTime>,
    pub prompt: String,
    pub enabled: bool,
    #[serde(default)]
    pub thread_strategy: ScheduledThreadStrategy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_mode: Option<RuntimeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_mode: Option<WorkspaceMode>,
    pub last_run_at: Option<IsoDateTime>,
    pub next_run_at: Option<IsoDateTime>,
    pub last_error: Option<String>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedSessionInfo {
    pub session_id: SessionId,
    pub label: String,
    #[serde(default)]
    pub device_os: Option<String>,
    #[serde(default)]
    pub device_type: Option<String>,
    pub scopes: Vec<AuthScope>,
    pub max_runtime_mode: RuntimeMode,
    pub created_at: IsoDateTime,
    #[serde(default)]
    pub expires_at: Option<IsoDateTime>,
    pub last_seen_at: Option<IsoDateTime>,
    pub revoked_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInviteResponse {
    pub code: String,
    pub expires_at: IsoDateTime,
    pub label: Option<String>,
    pub max_runtime_mode: RuntimeMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_public_key: Option<String>,
}

/// Public metadata only. There is deliberately no secret read response.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SecretProviderKind {
    Keyring,
    #[serde(rename = "1password")]
    OnePassword,
    Bitwarden,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecretProviderCapabilities {
    pub read: bool,
    pub write: bool,
    pub delete: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SecretProviderHealth {
    Available,
    Unavailable,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretProviderInfo {
    pub id: String,
    pub kind: SecretProviderKind,
    pub display_name: String,
    pub capabilities: SecretProviderCapabilities,
    pub health: SecretProviderHealth,
    pub reference_syntax: Vec<String>,
}

#[derive(Serialize, Deserialize)]
pub struct KeyringSecretRequest {
    pub key: String,
    pub secret: String,
}
