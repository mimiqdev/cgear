use std::collections::BTreeMap;
use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;

use crate::ids::{
    IsoDateTime, ProviderInstanceId, RequestId, RunId, SessionId, ThreadId, TurnItemId,
};
use crate::orchestration::{
    Actor, ApprovalDecision, ChatAttachment, CreationSource, RuntimeRequestKind, ToolCallStatus,
    UserInputQuestion,
};
use crate::permissions::{InteractionMode, RuntimeMode};
use crate::provider::{
    ModelSelection, ProviderCapabilities, ProviderDriverKind, ProviderModelInfo,
};
use crate::settings::McpServerConfig;
use crate::orchestration::TokenUsage;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LeadGatingPolicy {
    CoordinatorReadOnly,
    /// Strictly disables all native tools, extensions, and MCP servers for ephemeral inference.
    ToolFreeInference,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SessionOpenDisposition {
    Resumed,
    Created,
    Unconfirmed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOpenSessionOutput {
    pub native_thread_id: String,
    pub disposition: SessionOpenDisposition,
}

impl ProviderOpenSessionOutput {
    pub fn resumed(native_thread_id: impl Into<String>) -> Self {
        Self {
            native_thread_id: native_thread_id.into(),
            disposition: SessionOpenDisposition::Resumed,
        }
    }

    pub fn created(native_thread_id: impl Into<String>) -> Self {
        Self {
            native_thread_id: native_thread_id.into(),
            disposition: SessionOpenDisposition::Created,
        }
    }

    pub fn unconfirmed(native_thread_id: impl Into<String>) -> Self {
        Self {
            native_thread_id: native_thread_id.into(),
            disposition: SessionOpenDisposition::Unconfirmed,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRuntimePolicy {
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runtime_mode: Option<RuntimeMode>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_gating: Option<LeadGatingPolicy>,
    #[serde(default)]
    pub isolate_external_mcp: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTurnMessage {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_thread_id: Option<ThreadId>,
    pub created_by: Actor,
    pub creation_source: CreationSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOpenSessionInput {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub model_selection: ModelSelection,
    pub runtime_policy: ProviderRuntimePolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_mcp_servers: Vec<McpServerConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub developer_instructions: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStartTurnInput {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub run_id: RunId,
    pub model_selection: ModelSelection,
    pub runtime_policy: ProviderRuntimePolicy,
    pub message: ProviderTurnMessage,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ChatAttachment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSteerTurnInput {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub run_id: RunId,
    pub message: ProviderTurnMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInterruptTurnInput {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub run_id: RunId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRespondRequestInput {
    pub session_id: SessionId,
    pub request_id: RequestId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<ApprovalDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Value>,
}

/// Normalized event stream emitted by a `ProviderAdapter` into the orchestrator.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ProviderEvent {
    #[serde(rename_all = "camelCase")]
    TurnStarted {
        thread_id: ThreadId,
        run_id: RunId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_turn_id: Option<String>,
        started_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    TextDelta {
        thread_id: ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        delta: String,
    },
    #[serde(rename_all = "camelCase")]
    ReasoningDelta {
        thread_id: ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        delta: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallStarted {
        thread_id: ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_item_id: Option<String>,
        tool_name: String,
        input: Value,
        started_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallUpdated {
        thread_id: ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<Value>,
        status: ToolCallStatus,
        updated_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallCompleted {
        thread_id: ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        status: ToolCallStatus,
        completed_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    RuntimeRequestOpened {
        thread_id: ThreadId,
        run_id: RunId,
        request_id: RequestId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_request_id: Option<String>,
        kind: RuntimeRequestKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
        #[serde(default)]
        questions: Vec<UserInputQuestion>,
        created_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    TurnSettled {
        thread_id: ThreadId,
        run_id: RunId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<TokenUsage>,
        completed_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    TurnFailed {
        thread_id: ThreadId,
        run_id: RunId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_turn_id: Option<String>,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        retryable: bool,
        failed_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    ContextCompacted {
        session_id: SessionId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<RunId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        compacted_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    SessionClosed {
        session_id: SessionId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        closed_at: IsoDateTime,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderAdapterError {
    SessionOpenFailed(String),
    TurnStartFailed(String),
    SteerUnsupported(String),
    SteerFailed(String),
    InterruptFailed(String),
    RequestResponseFailed(String),
    Protocol(String),
    SessionClosed(String),
}

impl fmt::Display for ProviderAdapterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SessionOpenFailed(msg) => write!(f, "failed to open provider session: {msg}"),
            Self::TurnStartFailed(msg) => write!(f, "failed to start provider turn: {msg}"),
            Self::SteerUnsupported(msg) => write!(f, "active-run steering unsupported: {msg}"),
            Self::SteerFailed(msg) => write!(f, "failed to steer provider turn: {msg}"),
            Self::InterruptFailed(msg) => write!(f, "failed to interrupt provider turn: {msg}"),
            Self::RequestResponseFailed(msg) => {
                write!(f, "failed to respond to provider request: {msg}")
            }
            Self::Protocol(msg) => write!(f, "provider protocol error: {msg}"),
            Self::SessionClosed(msg) => write!(f, "provider session closed: {msg}"),
        }
    }
}

impl std::error::Error for ProviderAdapterError {}

/// Authoritative structured identity for a provider catalog model entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedModelIdentity {
    pub provider: String,
    pub model_id: String,
}

#[derive(Debug)]
pub enum ProviderRewindFailure {
    Refused(String),
    Unconfirmed(String),
}

/// Internal adapter boundary. Entries start at the retained turn, oldest first.
#[derive(Clone, Debug)]
pub struct ProviderCheckpointRewind {
    /// A previous attempt may have changed the native thread before losing its reply.
    pub retry_unconfirmed: bool,
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub native_thread_id: String,
    pub turns: Vec<(RunId, String)>,
}

#[async_trait]
pub trait ProviderAdapter: Send + Sync {
    fn instance_id(&self) -> &ProviderInstanceId;
    fn driver(&self) -> ProviderDriverKind;
    fn capabilities(&self) -> ProviderCapabilities;

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError>;

    /// Opens or resumes a provider session and streams normalized events to `events`.
    /// Returns the provider's native thread/session identifier and open disposition.
    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError>;

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError>;

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError>;

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError>;

    async fn respond_to_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError>;

    fn supports_checkpoint_rewind(&self) -> bool {
        false
    }

    /// Returns `true` only when the adapter enforces real tool-free execution (no native tools,
    /// extensions, or MCP servers) for `LeadGatingPolicy::ToolFreeInference`.
    fn supports_tool_free_mode(&self) -> bool {
        false
    }

    /// Resolves a catalog slug into its authoritative structured `(upstream_provider, model_id)`
    /// identity without guessing from slash delimiters.
    fn resolve_model_identity(&self, _model_slug: &str) -> Option<ResolvedModelIdentity> {
        None
    }

    async fn rewind_checkpoint(
        &self,
        _input: ProviderCheckpointRewind,
    ) -> Result<(), ProviderRewindFailure> {
        Err(ProviderRewindFailure::Refused("provider does not support checkpoint rewind".into()))
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError>;
}
