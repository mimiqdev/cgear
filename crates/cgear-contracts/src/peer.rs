use std::fmt;

use serde::{Deserialize, Serialize};

use crate::ids::{DelegatedTaskId, EnvironmentId, IsoDateTime, ProjectId, RunId, ThreadId};
use crate::orchestration::{RunStatus, ThreadShell, TurnItem};
use crate::permissions::RuntimeMode;

macro_rules! entity_id {
    ($name:ident, $prefix:expr) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Self {
                Self(value.into())
            }

            pub fn generate() -> Self {
                Self(format!("{}_{}", $prefix, uuid::Uuid::new_v4()))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl From<String> for $name {
            fn from(value: String) -> Self {
                Self(value)
            }
        }

        impl From<&str> for $name {
            fn from(value: &str) -> Self {
                Self(value.to_owned())
            }
        }
    };
}

entity_id!(PeerLinkId, "peer");
entity_id!(HandoffId, "handoff");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLinkRemoveResult {
    pub ok: bool,
    pub removed: bool,
    pub ended_there: bool,
    pub remote_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairPeerLinkRequest {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub use_tls: bool,
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runtime_mode: Option<RuntimeMode>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alternate_urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_environment_id: Option<EnvironmentId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLinkRecord {
    pub id: PeerLinkId,
    pub peer_environment_id: EnvironmentId,
    pub peer_name: String,
    pub peer_base_url: String,
    pub max_runtime_mode: RuntimeMode,
    pub access_token_hint: String,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reachable_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Body a linking host sends to the linked host's `POST /api/peer/client-pairing`.
/// `scopes` and `max_runtime_mode` are what the requesting person holds on the linking host;
/// the grant never exceeds them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerClientPairingRequest {
    pub scopes: Vec<crate::AuthScope>,
    pub max_runtime_mode: RuntimeMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The web origin the person's client runs on, when it is a browser. The linked host then
    /// lets that origin call it directly while this link stays active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_origin: Option<String>,
}

/// One-time client pairing code minted by the linked host for a person viewing one of its
/// threads through a peer link. `base_url` is the address the linking host uses for the link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerClientPairingGrant {
    pub environment_id: EnvironmentId,
    pub code: String,
    pub expires_at: IsoDateTime,
    pub scopes: Vec<crate::AuthScope>,
    pub max_runtime_mode: RuntimeMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkOrigin {
    pub source_environment_id: EnvironmentId,
    pub link_id: PeerLinkId,
    #[serde(default)]
    pub fenced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_topic_id: Option<crate::TopicId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ThreadHandoffMode {
    ConversationOnly,
    WithWorkspace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadHandoffStatus {
    Offered,
    Transferring,
    Released,
    Adopted,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffWorkspaceSummary {
    pub root_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    #[serde(default)]
    pub unpushed_commits: u32,
    #[serde(default)]
    pub dirty_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_bytes_estimate: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHandoffRecord {
    pub id: HandoffId,
    pub thread_id: ThreadId,
    pub mode: ThreadHandoffMode,
    pub status: ThreadHandoffStatus,
    pub source_environment_id: EnvironmentId,
    pub target_environment_id: EnvironmentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<HandoffWorkspaceSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffUntrackedFile {
    pub path: String,
    pub content_base64: String,
    #[serde(default)]
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffWorkspaceBundle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_bundle_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dirty_patch: Option<String>,
    #[serde(default)]
    pub untracked_files: Vec<HandoffUntrackedFile>,
    #[serde(default)]
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffTransferPayload {
    pub handoff_id: HandoffId,
    pub thread: ThreadShell,
    #[serde(default)]
    pub transcript_items: Vec<TurnItem>,
    pub portable_context: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_bundle: Option<HandoffWorkspaceBundle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDelegationRecord {
    pub task_id: DelegatedTaskId,
    pub parent_thread_id: ThreadId,
    pub parent_run_id: RunId,
    pub target_environment_id: EnvironmentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
    pub status: RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}
