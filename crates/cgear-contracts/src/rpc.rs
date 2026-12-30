use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ids::{
    EnvironmentId, IsoDateTime, ProjectId, ProviderInstanceId, SessionId, ThreadId, TopicId,
    TurnItemId,
};
use crate::orchestration::{
    CommandReceipt, OrchestrationCommand, ShellStreamMessage, ThreadStatus, ThreadStreamMessage,
};
use crate::peer::PeerLinkId;
use crate::permissions::RuntimeMode;
use crate::provider::ProviderInstanceDescriptor;
use crate::workspace::{
    CiCheckStatus, ForgeKind, IssueState, PullRequestReviewState, PullRequestState, TerminalId,
};

pub const PROTOCOL_VERSION: u32 = 1;

/// Direct-IP authorization scopes (no T3 Connect / relay / guest-share scopes).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthScope {
    #[serde(rename = "orchestration:read")]
    OrchestrationRead,
    #[serde(rename = "orchestration:operate")]
    OrchestrationOperate,
    #[serde(rename = "providers:manage")]
    ProvidersManage,
    #[serde(rename = "access:read")]
    AccessRead,
    #[serde(rename = "access:write")]
    AccessWrite,
    #[serde(rename = "preview:operate")]
    PreviewOperate,
    #[serde(rename = "terminal:read")]
    TerminalRead,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentDescriptor {
    pub environment_id: EnvironmentId,
    pub name: String,
    pub version: String,
    pub protocol_version: u32,
    pub listen_addr: String,
    pub requires_pairing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_public_key: Option<String>,
    #[serde(default)]
    pub providers: Vec<ProviderInstanceDescriptor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AdvertisedEndpointKind {
    Loopback,
    Lan,
    Tailscale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvertisedEndpoint {
    pub url: String,
    pub kind: AdvertisedEndpointKind,
    pub label: String,
    pub tls: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvertisedEndpointsResponse {
    pub endpoints: Vec<AdvertisedEndpoint>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Nightly,
}

impl UpdateChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Nightly => "nightly",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpdateStatus {
    pub channel: UpdateChannel,
    pub current_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_commit_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_commit_sha: Option<String>,
    pub update_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    pub can_self_restart: bool,
    pub target: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerUpdateRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<UpdateChannel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerUpdateChannelRequest {
    pub channel: UpdateChannel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpdateChannelResponse {
    pub channel: UpdateChannel,
    pub current_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_commit_sha: Option<String>,
    pub can_self_restart: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpdateResponse {
    pub channel: UpdateChannel,
    pub previous_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_commit_sha: Option<String>,
    pub target_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_commit_sha: Option<String>,
    pub updated: bool,
    pub restarting: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInvite {
    pub id: String,
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub scopes: Vec<AuthScope>,
    pub max_runtime_mode: RuntimeMode,
    pub created_at: IsoDateTime,
    pub expires_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_public_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingExchangeRequest {
    pub code: String,
    pub device_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingExchangeResponse {
    pub session_id: SessionId,
    pub access_token: String,
    pub environment: EnvironmentDescriptor,
    pub scopes: Vec<AuthScope>,
    pub max_runtime_mode: RuntimeMode,
    pub expires_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsTicketResponse {
    pub ticket: String,
    pub expires_at: String,
    pub scopes: Vec<AuthScope>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: SessionId,
    pub device_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_type: Option<String>,
    pub scopes: Vec<AuthScope>,
    pub max_runtime_mode: RuntimeMode,
    pub issued_at: IsoDateTime,
    pub expires_at: IsoDateTime,
    pub last_connected_at: Option<IsoDateTime>,
    pub revoked_at: Option<IsoDateTime>,
    pub current: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WsClientFrame {
    #[serde(rename_all = "camelCase")]
    SubscribeShell {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_seq: Option<u64>,
    },
    UnsubscribeShell,
    #[serde(rename_all = "camelCase")]
    SubscribeThread {
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_seq: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    UnsubscribeThread { thread_id: ThreadId },
    #[serde(rename_all = "camelCase")]
    SubscribeVcsStatus { thread_id: ThreadId, subscription_id: String },
    #[serde(rename_all = "camelCase")]
    SubscribeVcsBranch { thread_id: ThreadId, subscription_id: String },
    #[serde(rename_all = "camelCase")]
    UnsubscribeVcsStatus { thread_id: ThreadId, subscription_id: String },
    #[serde(rename_all = "camelCase")]
    UnsubscribeVcsBranch { thread_id: ThreadId, subscription_id: String },
    #[serde(rename_all = "camelCase")]
    SubscribePullRequest { thread_id: ThreadId, subscription_id: String },
    #[serde(rename_all = "camelCase")]
    UnsubscribePullRequest { thread_id: ThreadId, subscription_id: String },
    #[serde(rename_all = "camelCase")]
    SubscribeCommandOutput {
        thread_id: ThreadId,
        item_id: TurnItemId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_seq: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    UnsubscribeCommandOutput {
        thread_id: ThreadId,
        item_id: TurnItemId,
    },
    #[serde(rename_all = "camelCase")]
    DispatchCommand {
        request_id: String,
        command: OrchestrationCommand,
    },
    #[serde(rename_all = "camelCase")]
    TerminalAttach {
        thread_id: ThreadId,
        terminal_id: TerminalId,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_generation: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        after_sequence: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_history_bytes: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    TerminalObserve {
        thread_id: ThreadId,
        terminal_id: TerminalId,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_generation: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        after_sequence: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_history_bytes: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    TerminalInput {
        session_generation: String,
        terminal_id: TerminalId,
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    TerminalResize {
        session_generation: String,
        terminal_id: TerminalId,
        cols: u16,
        rows: u16,
    },
    #[serde(rename_all = "camelCase")]
    TerminalDetach {
        terminal_id: TerminalId,
    },
    #[serde(rename_all = "camelCase")]
    SubscribePeerThread {
        link_id: PeerLinkId,
        remote_thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_seq: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    UnsubscribePeerThread {
        link_id: PeerLinkId,
        remote_thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    Ping { ts: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CommandOutputKind {
    Replace,
    Append,
}

/// Transient Git progress delivered only to the initiating session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum GitHookProgress {
    HookStarted { hook_name: String },
    HookOutput { hook_name: Option<String>, stream: String, text: String },
    HookFinished { hook_name: String, exit_code: Option<i32>, duration_ms: u64 },
}

/// Parser state immediately before a replacement snapshot's first byte.
/// Absent in ground state and on all deltas.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TerminalContinuation {
    Escape,
    Intermediate,
    Csi,
    Osc,
    StringControl,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WsServerFrame {
    #[serde(rename_all = "camelCase")]
    ShellEvent { message: ShellStreamMessage },
    #[serde(rename_all = "camelCase")]
    ThreadEvent {
        thread_id: ThreadId,
        message: ThreadStreamMessage,
    },
    #[serde(rename_all = "camelCase")]
    VcsBranch {
        thread_id: ThreadId,
        subscription_id: String,
        snapshot: Option<VcsBranchSnapshot>,
    },
    #[serde(rename_all = "camelCase")]
    VcsStatus {
        thread_id: ThreadId,
        subscription_id: String,
        snapshot: Option<Box<VcsStatusSnapshot>>,
    },
    #[serde(rename_all = "camelCase")]
    GitActionProgress {
        thread_id: ThreadId,
        action_id: String,
        phase: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hook: Option<GitHookProgress>,
    },
    #[serde(rename_all = "camelCase")]
    PullRequestStatus {
        thread_id: ThreadId,
        subscription_id: String,
        snapshot: Box<crate::workspace::ThreadPullRequestSnapshot>,
    },
    #[serde(rename_all = "camelCase")]
    CommandOutput {
        thread_id: ThreadId,
        item_id: TurnItemId,
        seq: u64,
        kind: CommandOutputKind,
        text: String,
        truncated: bool,
        running: bool,
    },
    #[serde(rename_all = "camelCase")]
    CommandResult {
        request_id: String,
        receipt: CommandReceipt,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        error: RpcError,
    },
    #[serde(rename_all = "camelCase")]
    TerminalOutput {
        terminal_id: TerminalId,
        session_generation: String,
        sequence: u64,
        replace: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        continuation: Option<TerminalContinuation>,
        #[serde(skip_serializing_if = "Option::is_none")]
        alternate_screen: Option<u16>,
        #[serde(skip_serializing_if = "Option::is_none")]
        private_modes: Option<String>,
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    TerminalExit {
        terminal_id: TerminalId,
        #[serde(default)]
        exit_code: Option<i32>,
    },
    #[serde(rename_all = "camelCase")]
    PeerThreadEvent {
        link_id: PeerLinkId,
        remote_thread_id: ThreadId,
        message: ThreadStreamMessage,
    },
    #[serde(rename_all = "camelCase")]
    Pong { ts: i64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsStatusSnapshot {
    pub status: crate::workspace::GitStatusSnapshot,
    pub branches: crate::workspace::GitBranchesSnapshot,
    pub checkpoints: Vec<crate::workspace::CheckpointRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsBranchSnapshot {
    pub is_repo: bool,
    pub current: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub total_tokens: u64,
    pub run_count: u64,
    pub thread_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDailyBucket {
    pub date: String,
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelBucket {
    pub provider_instance_id: ProviderInstanceId,
    pub model_id: String,
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageProjectBucket {
    pub project_id: ProjectId,
    pub project_name: String,
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<u32>,
    pub totals: UsageTotals,
    pub daily: Vec<UsageDailyBucket>,
    pub by_model: Vec<UsageModelBucket>,
    pub by_project: Vec<UsageProjectBucket>,
}

/// Counts of terminal runs whose provider did not report valid token usage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicUnknownUsageCounts {
    pub total: u64,
    pub lead: u64,
    pub workers: u64,
    pub human: u64,
    pub auto: u64,
    pub lead_auto: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicUsageSummaryResponse {
    pub topic_id: TopicId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<u32>,
    /// Always matches All Topics Worker scope: local unarchived direct subagents only (forks excluded).
    pub includes_archived_workers: bool,
    /// Total local unarchived direct subagent Worker threads for this Topic (matches All Topics count).
    pub worker_count: u64,
    /// Local archived direct subagent Worker threads excluded from this summary.
    pub archived_worker_count: u64,
    /// Remote delegations for this Topic in the selected range whose usage is not synced locally.
    pub remote_delegation_count: u64,
    pub totals: UsageTotals,
    pub lead: UsageTotals,
    pub workers: UsageTotals,
    pub human: UsageTotals,
    pub auto: UsageTotals,
    /// Auto-initiated turns on the Lead thread only (auto-wakes/auto-advance, separate from delegated Worker runs).
    pub lead_auto: UsageTotals,
    pub unknown_runs: TopicUnknownUsageCounts,
    pub by_model: Vec<UsageModelBucket>,
}

/// Supported external CLI coding agents for read-only session discovery & import.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExternalAgentProvider {
    Codex,
    Claude,
    Antigravity,
}

impl ExternalAgentProvider {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
        }
    }

    pub const fn source_environment(self) -> &'static str {
        match self {
            Self::Codex => "external:codex",
            Self::Claude => "external:claude",
            Self::Antigravity => "external:antigravity",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalAgentSessionSummary {
    pub session_id: String,
    pub provider: ExternalAgentProvider,
    pub title: String,
    pub cwd: String,
    pub updated_at: IsoDateTime,
    pub message_count: u64,
    pub source_path: String,
    pub already_imported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanAgentSessionsResponse {
    pub sessions: Vec<ExternalAgentSessionSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAgentSessionTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ExternalAgentProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAgentSessionsRequest {
    pub sessions: Vec<ImportAgentSessionTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedAgentSessionEntry {
    pub session_id: String,
    pub thread_id: ThreadId,
    pub project_id: ProjectId,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedAgentSessionEntry {
    pub session_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAgentSessionsResponse {
    pub imported: Vec<ImportedAgentSessionEntry>,
    pub skipped: Vec<SkippedAgentSessionEntry>,
}

/// Host resource pressure severity level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostPressureLevel {
    Calm,
    Elevated,
    Severe,
}

/// Host resource dimension contributing to pressure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostPressureKind {
    Cpu,
    Memory,
    Disk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPressure {
    pub level: HostPressureLevel,
    pub kinds: Vec<HostPressureKind>,
    pub summary: Option<String>,
    pub sampled_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostDiskMetrics {
    pub mount_path: String,
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub used_bytes: u64,
    pub used_percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResourceSample {
    pub sampled_at: String,
    pub cpu_percent: f64,
    pub cpu_cores: u32,
    pub load_avg_1m: f64,
    pub load_avg_5m: f64,
    pub load_avg_15m: f64,
    pub memory_total_bytes: u64,
    pub memory_used_bytes: u64,
    pub memory_available_bytes: u64,
    pub memory_used_percent: f64,
    pub disk: HostDiskMetrics,
    pub active_runs: u32,
    pub pressure: HostPressure,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResourcesResponse {
    pub current: HostResourceSample,
    pub history: Vec<HostResourceSample>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageCleanupAction {
    Deleted,
    WouldDelete,
    Checkpointed,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageSummaryResponse {
    pub data_dir: String,
    pub measured_at: IsoDateTime,
    pub database_bytes: u64,
    pub wal_bytes: u64,
    pub shm_bytes: u64,
    pub attachments_bytes: u64,
    pub attachment_count: u64,
    pub orphan_attachment_bytes: u64,
    pub orphan_attachment_count: u64,
    pub worktrees_bytes: u64,
    pub worktree_count: u64,
    pub worktree_target_bytes: u64,
    pub worktree_target_count: u64,
    pub archived_clean_worktree_bytes: u64,
    pub archived_clean_worktree_count: u64,
    pub temp_bytes: u64,
    pub disk_total_bytes: u64,
    pub disk_available_bytes: u64,
    pub disk_used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cleanup_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reclaimed_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCleanupRequest {
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default = "default_true")]
    pub orphan_attachments: bool,
    #[serde(default = "default_true")]
    pub wal_checkpoint: bool,
    #[serde(default)]
    pub vacuum: bool,
    #[serde(default)]
    pub stale_worktree_targets: bool,
    #[serde(default)]
    pub archived_clean_worktrees: bool,
    #[serde(default = "default_true")]
    pub temp_files: bool,
}

impl Default for StorageCleanupRequest {
    fn default() -> Self {
        Self {
            dry_run: false,
            orphan_attachments: true,
            wal_checkpoint: true,
            vacuum: false,
            stale_worktree_targets: false,
            archived_clean_worktrees: false,
            temp_files: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCleanupEntry {
    pub category: String,
    pub path: String,
    pub bytes: u64,
    pub action: StorageCleanupAction,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCleanupReport {
    pub dry_run: bool,
    pub executed_at: IsoDateTime,
    pub reclaimed_bytes: u64,
    pub deleted_count: u64,
    pub skipped_count: u64,
    pub entries: Vec<StorageCleanupEntry>,
    pub summary_after: StorageSummaryResponse,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxLinkedThread {
    pub thread_id: ThreadId,
    pub title: String,
    pub status: ThreadStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxProjectError {
    pub project_id: ProjectId,
    pub project_title: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GlobalPullRequestListState {
    #[default]
    Open,
    Closed,
    Merged,
    All,
}

impl GlobalPullRequestListState {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Some(Self::Open),
            "closed" => Some(Self::Closed),
            "merged" => Some(Self::Merged),
            "all" => Some(Self::All),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
            Self::Merged => "merged",
            Self::All => "all",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalPullRequestEntry {
    pub project_id: ProjectId,
    pub project_title: String,
    pub forge: ForgeKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: PullRequestState,
    pub head_branch: String,
    pub base_branch: String,
    pub review_state: PullRequestReviewState,
    pub ci_status: CiCheckStatus,
    #[serde(default)]
    pub checks_passed: u32,
    #[serde(default)]
    pub checks_failed: u32,
    #[serde(default)]
    pub checks_pending: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed_files: Option<u32>,
    #[serde(default)]
    pub linked_threads: Vec<InboxLinkedThread>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalPullRequestListResponse {
    pub pull_requests: Vec<GlobalPullRequestEntry>,
    #[serde(default)]
    pub errors: Vec<InboxProjectError>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalIssueEntry {
    pub project_id: ProjectId,
    pub project_title: String,
    pub forge: ForgeKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub display_key: String,
    pub title: String,
    pub state: IssueState,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub updated_at: IsoDateTime,
    pub comment_count: u32,
    #[serde(default)]
    pub linked_threads: Vec<InboxLinkedThread>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalIssueListResponse {
    pub issues: Vec<GlobalIssueEntry>,
    #[serde(default)]
    pub errors: Vec<InboxProjectError>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPullRequestRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}
