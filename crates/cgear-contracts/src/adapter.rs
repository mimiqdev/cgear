use std::collections::BTreeMap;
use std::fmt;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionActivityState {
    Idle,
    Running,
    RequiresAction,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRateLimitWindow {
    pub window_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentEventKind {
    Snapshot,
    Progress,
    Output,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeForkAtTurnRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<SessionId>,
    pub source_native_thread_id: String,
    pub target_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub up_to_run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub up_to_native_turn_id: Option<String>,
    pub runtime_policy: ProviderRuntimePolicy,
    pub model_selection: ModelSelection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeForkAtTurnResult {
    pub native_thread_id: String,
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
    #[serde(rename_all = "camelCase")]
    SessionActivityChanged {
        session_id: SessionId,
        thread_id: ThreadId,
        state: SessionActivityState,
        background_task_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    UsageUpdated {
        session_id: SessionId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<RunId>,
        usage: TokenUsage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_usage: Option<BTreeMap<String, TokenUsage>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delta: Option<TokenUsage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    RateLimitsUpdated {
        instance_id: ProviderInstanceId,
        windows: Vec<ProviderRateLimitWindow>,
    },
    #[serde(rename_all = "camelCase")]
    SubagentEvent {
        session_id: SessionId,
        thread_id: ThreadId,
        run_id: String,
        kind: SubagentEventKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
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
    Unsupported(String),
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
            Self::Unsupported(msg) => write!(f, "operation not supported by provider: {msg}"),
        }
    }
}

impl std::error::Error for ProviderAdapterError {}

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

    /// One ephemeral text completion without workspace context, tools, or MCP.
    /// Never fall back to a normal agent session.
    async fn generate_isolated(
        &self, _model: &str, _instructions: &str, _data: &str,
    ) -> Result<String, ProviderAdapterError> {
        Err(ProviderAdapterError::Unsupported("isolated generation".into()))
    }

    /// Negotiates runtime capabilities for `cwd` without opening a full model-list probe session.
    async fn negotiate_capabilities(
        &self,
        _cwd: &std::path::Path,
    ) -> Result<ProviderCapabilities, ProviderAdapterError> {
        Ok(self.capabilities())
    }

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

    async fn rewind_checkpoint(
        &self,
        _input: ProviderCheckpointRewind,
    ) -> Result<(), ProviderRewindFailure> {
        Err(ProviderRewindFailure::Refused("provider does not support checkpoint rewind".into()))
    }

    async fn query_rate_limits(
        &self,
    ) -> Result<Option<Vec<ProviderRateLimitWindow>>, ProviderAdapterError> {
        Ok(None)
    }

    async fn native_fork_at_turn(
        &self,
        _req: NativeForkAtTurnRequest,
    ) -> Result<NativeForkAtTurnResult, ProviderAdapterError> {
        Err(ProviderAdapterError::Unsupported(
            "native forkAtTurn not supported".into(),
        ))
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MinimalAdapter {
        id: ProviderInstanceId,
    }

    #[async_trait]
    impl ProviderAdapter for MinimalAdapter {
        fn instance_id(&self) -> &ProviderInstanceId {
            &self.id
        }
        fn driver(&self) -> ProviderDriverKind {
            ProviderDriverKind::Pi
        }
        fn capabilities(&self) -> ProviderCapabilities {
            unimplemented!()
        }
        async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
            Ok(Vec::new())
        }
        async fn open_session(
            &self,
            _input: ProviderOpenSessionInput,
            _events: UnboundedSender<ProviderEvent>,
        ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
            unimplemented!()
        }
        async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
        async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
        async fn interrupt_turn(
            &self,
            _input: ProviderInterruptTurnInput,
        ) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
        async fn respond_to_request(
            &self,
            _input: ProviderRespondRequestInput,
        ) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
        async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
    }

    #[test]
    fn provider_event_runtime_primitives_roundtrip_json() {
        let session_id = SessionId::new("sess_1");
        let thread_id = ThreadId::new("thread_1");
        let run_id = RunId::new("run_1");
        let mut model_usage = BTreeMap::new();
        model_usage.insert(
            "claude-sonnet-4".to_owned(),
            TokenUsage {
                input_tokens: 100,
                output_tokens: 20,
                cache_read_tokens: 5,
                cache_write_tokens: 2,
                total_tokens: 127,
                context_tokens: None,
            },
        );
        let reset = DateTime::parse_from_rfc3339("2027-01-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let events = vec![
            ProviderEvent::SessionActivityChanged {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                state: SessionActivityState::RequiresAction,
                background_task_count: 2,
            },
            ProviderEvent::UsageUpdated {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                run_id: Some(run_id),
                usage: TokenUsage {
                    input_tokens: 100,
                    output_tokens: 20,
                    cache_read_tokens: 5,
                    cache_write_tokens: 2,
                    total_tokens: 127,
                    context_tokens: Some(42),
                },
                model_usage: Some(model_usage),
                delta: Some(TokenUsage {
                    input_tokens: 10,
                    output_tokens: 2,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    total_tokens: 12,
                    context_tokens: Some(42),
                }),
                scope_id: Some("scope-a".to_owned()),
            },
            ProviderEvent::RateLimitsUpdated {
                instance_id: ProviderInstanceId::new("codex"),
                windows: vec![ProviderRateLimitWindow {
                    window_id: "codex:primary".to_owned(),
                    label: Some("300m".to_owned()),
                    used_percent: Some(85.5),
                    remaining: Some(15),
                    limit: Some(100),
                    resets_at: Some(reset),
                    status: Some("warning".to_owned()),
                }],
            },
            ProviderEvent::SubagentEvent {
                session_id,
                thread_id,
                run_id: "toolu_sub_1".to_owned(),
                kind: SubagentEventKind::Progress,
                label: Some("Bash".to_owned()),
                status: Some("running".to_owned()),
                summary: Some("running tests".to_owned()),
                output: None,
            },
        ];

        for ev in events {
            let json = serde_json::to_value(&ev).expect("serialize");
            let decoded: ProviderEvent = serde_json::from_value(json).expect("deserialize");
            assert_eq!(decoded, ev);
        }
    }

    #[tokio::test]
    async fn provider_adapter_default_methods_return_none_and_unsupported() {
        let adapter = MinimalAdapter {
            id: ProviderInstanceId::new("minimal"),
        };
        assert_eq!(adapter.query_rate_limits().await.unwrap(), None);
        let err = adapter
            .native_fork_at_turn(NativeForkAtTurnRequest {
                source_session_id: None,
                source_native_thread_id: "native-1".to_owned(),
                target_thread_id: ThreadId::new("thread_fork"),
                up_to_run_id: None,
                up_to_native_turn_id: None,
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: crate::permissions::RuntimeMode::Auto,
                    interaction_mode: crate::permissions::InteractionMode::Default,
                    cwd: None,
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
                    lead_gating: None,
                    isolate_external_mcp: false,
                },
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("minimal"),
                    model: "default".to_owned(),
                    options: Vec::new(),
                },
            })
            .await
            .expect_err("default native_fork_at_turn must return Unsupported");
        assert!(matches!(err, ProviderAdapterError::Unsupported(_)));
    }
}
