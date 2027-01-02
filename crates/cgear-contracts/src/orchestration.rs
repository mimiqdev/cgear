use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ids::{
    CommandId, DelegatedTaskId, IsoDateTime, ProjectId, ProviderInstanceId, RequestId, RunId,
    SessionId, ThreadId, TopicAskGrantId, TopicAskId, TopicHandoffGrantId, TopicHandoffId,
    TopicId, TopicMemoryCandidateId, TopicMemoryEntryId, TopicMemoryHistoryId, TurnItemId,
};

use crate::peer::{LinkOrigin, ThreadHandoffRecord};
use crate::permissions::{InteractionMode, RuntimeMode};
use crate::provider::ModelSelection;
use crate::workspace::{CheckpointRecord, WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Actor {
    User,
    Agent,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CreationSource {
    Client,
    Mcp,
    Provider,
    Server,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThreadRelationship {
    Fork,
    Subagent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadLineage {
    pub parent_thread_id: Option<ThreadId>,
    pub relationship_to_parent: Option<ThreadRelationship>,
    pub root_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_chat_context_thread_id: Option<ThreadId>,
}

impl ThreadLineage {
    pub fn root(thread_id: ThreadId) -> Self {
        Self {
            parent_thread_id: None,
            relationship_to_parent: None,
            root_thread_id: thread_id,
            side_chat_context_thread_id: None,
        }
    }

    pub fn side_chat_context_thread_id(&self, side_chat: bool) -> Option<&ThreadId> {
        if side_chat {
            self.parent_thread_id.as_ref()
        } else {
            self.side_chat_context_thread_id.as_ref()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadActivityKind {
    Terminal,
    Python,
    Cargo,
    Git,
    Node,
    Read,
    Edit,
    Search,
    Web,
    Mcp,
    Thinking,
    Tool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadStatus {
    Idle,
    Running,
    WaitingApproval,
    Error,
    Interrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Interrupted,
    Cancelled,
}

impl RunStatus {
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Interrupted | Self::Cancelled
        )
    }

    pub const fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolCallStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
    Declined,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimeRequestKind {
    Command,
    FileRead,
    FileChange,
    McpElicitation,
    Permission,
    UserInput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestStatus {
    Pending,
    Approved,
    Denied,
    Answered,
    Cancelled,
}

fn default_secret_field_flag() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretDeliveryMode {
    #[default]
    File,
    Inline,
    SecretRef,
}

/// Metadata describing one named input in a multi-field `request_secret` card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretRequestField {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default = "default_secret_field_flag")]
    pub secret: bool,
    #[serde(default)]
    pub optional: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretRequestStatus {
    Pending,
    Saved,
    Declined,
    Expired,
    Cancelled,
}

impl SecretRequestStatus {
    pub const fn is_terminal(self) -> bool {
        !matches!(self, Self::Pending)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Saved => "saved",
            Self::Declined => "declined",
            Self::Expired => "expired",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Request body for `POST /api/threads/{thread_id}/secret-requests/{request_id}/respond`.
/// Intentionally implements `Debug` without exposing secret values.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum SecretRequestRespondRequest {
    Submit {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        values: Option<BTreeMap<String, String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        saved_secret_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_reference: Option<String>,
    },
    Cancel,
}

impl std::fmt::Debug for SecretRequestRespondRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Submit {
                value,
                values,
                saved_secret_id,
                provider_reference,
            } => f
                .debug_struct("Submit")
                .field("value", &value.as_ref().map(|_| "[REDACTED]"))
                .field(
                    "values",
                    &values.as_ref().map(|m| {
                        m.keys()
                            .map(|k| (k.as_str(), "[REDACTED]"))
                            .collect::<BTreeMap<_, _>>()
                    }),
                )
                .field("saved_secret_id", saved_secret_id)
                .field("provider_reference", &provider_reference.as_ref().map(|_| "[REDACTED]"))
                .finish(),
            Self::Cancel => f.write_str("Cancel"),
        }
    }
}

/// Request body for `POST /api/secrets/ephemeral-file` (owner-only expiring temp file).
/// Intentionally implements `Debug` without exposing secret values.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EphemeralSecretFileRequest {
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_seconds: Option<u64>,
}

impl std::fmt::Debug for EphemeralSecretFileRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EphemeralSecretFileRequest")
            .field("value", &"[REDACTED]")
            .field("ttl_seconds", &self.ttl_seconds)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EphemeralSecretFileResponse {
    pub file_path: String,
    pub ttl_seconds: u64,
    pub expires_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretRequestRespondResponse {
    pub ok: bool,
    pub status: SecretRequestStatus,
}

/// Non-secret metadata + masked preview for a vaulted secret returned by `GET /api/secrets`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSecretSummary {
    pub id: String,
    pub name: String,
    pub env_var: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub preview: String,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSecretsListResponse {
    pub secrets: Vec<SavedSecretSummary>,
}

/// Request body for `POST /api/secrets` (create or update a vaulted secret).
/// Intentionally implements `Debug` without exposing secret values.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSecretRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub env_var: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

impl std::fmt::Debug for SaveSecretRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SaveSecretRequest")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("env_var", &self.env_var)
            .field("description", &self.description)
            .field("value", &self.value.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSavedSecretResponse {
    pub ok: bool,
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalDecision {
    Accept,
    AcceptForSession,
    AcceptAlways,
    Decline,
    Cancel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInputOption {
    pub label: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInputQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub options: Vec<UserInputOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_custom_answer: Option<bool>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_secret: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemNoteLevel {
    Info,
    Warning,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegatedWakePolicy {
    #[default]
    OnComplete,
    SettledOnly,
    Silent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegatedTaskWorkState {
    Working,
    WaitingForChildren,
    ResultAvailable,
    Completed,
    Failed,
    Cancelled,
}

/// Who may record the acceptance decision for a delegated result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegatedAcceptor {
    #[default]
    Lead,
    User,
    Reviewer,
}

/// Optional acceptance requirements declared when a task is delegated.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedAcceptancePolicy {
    /// JSON Schema for the Worker's `result`, validated for shape only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_schema: Option<Value>,
    /// Workspace-relative paths that must exist in the result's checkpoint.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_artifacts: Vec<String>,
    /// Requirements the acceptor checks; not machine-verified.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub criteria: Vec<String>,
    /// Requirements quoted word for word from the user's request or a later correction.
    /// The acceptor checks them like `criteria`; the server checks only the quotes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub from_request: Vec<DelegatedRequestCriterion>,
    /// Why this task does not cover the request's labeled requirements.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waive: Option<DelegatedRequestWaiver>,
    /// Optional cap on rework attempts allowed for this logical task chain (excluding the
    /// initial attempt). When omitted, defaults from the Topic's
    /// `max_auto_turns_per_human_turn` limit (or the built-in default outside a Topic).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_rework_attempts: Option<u32>,
    /// Links this task into an existing logical task's rework chain so creating a new
    /// `DelegatedTask` inherits its rework count, budget cap, and progress history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework_of_task_id: Option<DelegatedTaskId>,
    #[serde(default)]
    pub acceptor: DelegatedAcceptor,
}

/// One requirement the Lead quoted from the human messages behind a delegation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedRequestCriterion {
    pub quote: String,
    /// The message the quote was found in. Set by the server; ignored on input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<DelegatedCriterionSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedCriterionSource {
    pub item_id: TurnItemId,
    pub role: DelegationSourceRole,
    pub sent_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedRequestWaiver {
    pub reason: String,
    /// Labeled requirement lines the waiver covers. Set by the server; ignored on input.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lines: Vec<String>,
}

/// Acceptance disposition, independent of execution and delivery state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegatedAcceptanceState {
    Pending,
    Accepted,
    ChangesRequested,
    Blocked,
}

/// An artifact path or commit the server looked up in the result's checkpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedEvidenceRef {
    pub reference: String,
    #[serde(default)]
    pub required: bool,
    /// `None` when the server could not look it up.
    pub present: Option<bool>,
}

/// A check the Worker reports running. The server records it but never re-runs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedEvidenceCheck {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

/// Evidence for one Worker run, verified against that run's checkpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedEvidence {
    pub child_run_id: RunId,
    /// Checkpoint tree SHA the evidence was checked against.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    /// Why the server could not check the checkpoint, when it could not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// Whether the Worker submitted the evidence envelope.
    pub submitted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<DelegatedEvidenceRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commits: Vec<DelegatedEvidenceRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<DelegatedEvidenceCheck>,
    /// Work the Worker says it did not verify.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unverified: Vec<String>,
    /// Required items the evidence does not satisfy. Acceptance needs this empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<String>,
    pub recorded_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedAcceptanceDecision {
    pub state: DelegatedAcceptanceState,
    pub actor: DelegatedAcceptor,
    pub child_run_id: RunId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub decided_at: IsoDateTime,
}

/// Why automatic/quiet rework was halted for a logical task chain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegatedReworkStopReason {
    BudgetExhausted,
    NoProgress,
}

/// Compact progress snapshot recorded for one terminal attempt in a rework chain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedReworkAttemptSummary {
    pub task_id: DelegatedTaskId,
    pub child_run_id: RunId,
    pub attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    /// Deterministic SHA-256 hex digest of revision, missing/unverified items, and output/failure signature.
    pub fingerprint: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unverified: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_signature: Option<String>,
}

/// Bounded rework-chain state shared across follow-up attempts of the same logical task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedReworkState {
    pub logical_task_id: DelegatedTaskId,
    /// 1-based attempt number within the logical chain (1 = initial attempt).
    pub attempt: u32,
    /// Rework attempts consumed so far (`attempt.saturating_sub(1)`).
    pub rework_attempts_used: u32,
    /// Maximum rework attempts allowed (excluding the initial attempt).
    pub max_rework_attempts: u32,
    /// Consecutive unresolved attempts sharing the same progress fingerprint.
    #[serde(default)]
    pub no_progress_streak: u32,
    /// Set once automatic/quiet rework has halted and escalated to a human decision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<DelegatedReworkStopReason>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<DelegatedReworkAttemptSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedAcceptance {
    pub policy: DelegatedAcceptancePolicy,
    pub state: DelegatedAcceptanceState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<DelegatedEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<DelegatedAcceptanceDecision>,
    /// Blind review task whose verdict is the only one this task accepts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_task_id: Option<DelegatedTaskId>,
    /// Rework-chain budget and no-progress tracking for this logical task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework: Option<DelegatedReworkState>,
}

/// The exact result a blind review task judges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedReviewTarget {
    pub task_id: DelegatedTaskId,
    pub child_run_id: RunId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadGoalStatus {
    Active,
    Paused,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadGoal {
    pub objective: String,
    pub status: ThreadGoalStatus,
    pub iterations: u32,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ThreadGoalAction {
    #[serde(rename_all = "camelCase")]
    Set { objective: String },
    Pause,
    Resume,
    Clear,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
}

impl TokenUsage {
    /// Adds cumulative token counts from `next` while keeping the latest known
    /// single-request `context_tokens` snapshot (never summed).
    pub fn accumulate(self, next: Self) -> Self {
        Self {
            input_tokens: self.input_tokens.saturating_add(next.input_tokens),
            output_tokens: self.output_tokens.saturating_add(next.output_tokens),
            cache_read_tokens: self
                .cache_read_tokens
                .saturating_add(next.cache_read_tokens),
            cache_write_tokens: self
                .cache_write_tokens
                .saturating_add(next.cache_write_tokens),
            total_tokens: self.total_tokens.saturating_add(next.total_tokens),
            context_tokens: next.context_tokens.or(self.context_tokens),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadContextPolicy {
    #[default]
    Normal,
    Blind,
}

impl ThreadContextPolicy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Blind => "blind",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicLeadMode {
    #[default]
    ReadOnly,
    Full,
}

impl TopicLeadMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::Full => "full",
        }
    }
}

/// Why Topic automation is paused. Set exactly when `automation_paused` is true.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationPauseReason {
    /// A person paused automation from Topic settings or a tool call.
    Manual,
    /// The Lead used its auto-turn budget for the current human turn.
    AutoTurnBudget,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicStatus {
    #[default]
    Active,
    Done,
    Archived,
}

impl TopicStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Done => "done",
            Self::Archived => "archived",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicMemoryKind {
    Decision,
    Constraint,
    Fact,
    OpenQuestion,
}

impl TopicMemoryKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Decision => "decision",
            Self::Constraint => "constraint",
            Self::Fact => "fact",
            Self::OpenQuestion => "open_question",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicMemoryInjectionScope {
    Always,
    #[default]
    OnDemand,
    LeadOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicMemoryStatus {
    #[default]
    Active,
    Superseded,
}

impl TopicMemoryStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Superseded => "superseded",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicMemoryAuthor {
    User,
    Lead,
}

impl TopicMemoryAuthor {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Lead => "lead",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicMemoryHistoryAction {
    Create,
    Update,
    Supersede,
    Restore,
}

impl TopicMemoryHistoryAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Update => "update",
            Self::Supersede => "supersede",
            Self::Restore => "restore",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationGrant {
    pub runtime_ceiling: RuntimeMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granted_by_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_ceiling: Option<RuntimeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicProjectBinding {
    pub topic_id: TopicId,
    pub project_id: ProjectId,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default)]
    pub note: String,
    pub added_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMemorySourceAnchor {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub sent_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMemoryEntry {
    pub id: TopicMemoryEntryId,
    pub topic_id: TopicId,
    pub slug: String,
    pub kind: TopicMemoryKind,
    pub summary: String,
    pub injection_scope: TopicMemoryInjectionScope,
    pub content: String,
    pub status: TopicMemoryStatus,
    #[serde(default)]
    pub locked: bool,
    pub author: TopicMemoryAuthor,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_anchors: Vec<TopicMemorySourceAnchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_after: Option<String>,
    /// Bound project this entry applies to; `None` applies Topic-wide.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationSourceRole {
    /// The human message that started the Lead turn chain behind this task.
    Request,
    /// A later human message to the Lead, which may correct the request.
    Correction,
}

/// One human message to the Lead, copied verbatim when the context was assembled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationSourceMessage {
    pub item_id: TurnItemId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    pub role: DelegationSourceRole,
    pub sent_at: IsoDateTime,
    pub text: String,
}

/// One Topic memory entry at the revision the context used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationConstraint {
    pub entry_id: TopicMemoryEntryId,
    pub slug: String,
    pub kind: TopicMemoryKind,
    pub revision: u64,
    pub injection_scope: TopicMemoryInjectionScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_after: Option<String>,
    /// Whether this row fit the rendered prompt budget.
    pub injected: bool,
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Full body for always, one-line summary for on-demand.
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationContextChangeKind {
    ConstraintAdded,
    ConstraintRevised,
    ConstraintWithdrawn,
    CorrectionAdded,
    BriefRevised,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationContextChange {
    pub kind: DelegationContextChangeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<TurnItemId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_revision: Option<u64>,
}

/// Requirements that changed after the context was assembled and before the task ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationContextStale {
    pub since: IsoDateTime,
    pub changes: Vec<DelegationContextChange>,
}

/// Server-assembled user intent and Topic constraints for one delegated Topic task.
/// Built from stored records at dispatch and rebuilt when the task's run starts, so the
/// Worker never depends on the Lead copying the user's words into `task`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationContextRecord {
    pub task_id: DelegatedTaskId,
    pub parent_thread_id: ThreadId,
    pub child_thread_id: ThreadId,
    pub topic_id: TopicId,
    pub project_id: ProjectId,
    pub context_policy: ThreadContextPolicy,
    /// Increments each time the assembled content changes for this task.
    pub revision: u64,
    /// Run the context was last assembled for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    /// First human Lead run behind the task; `None` when no human turn started the chain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_run_id: Option<RunId>,
    pub sources: Vec<DelegationSourceMessage>,
    /// Number of older genuine human corrections excluded by the per-assembly retention cap.
    /// Distinct from prompt byte truncation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omitted_correction_count: Option<u64>,
    pub constraints: Vec<DelegationConstraint>,
    /// Omitted for blind Workers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    pub topic_revision: u64,
    /// What changed relative to the previous revision, or to the previous task on the same
    /// Worker thread for a follow-up.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changes: Vec<DelegationContextChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<DelegationContextStale>,
    pub assembled_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMemoryHistoryRecord {
    pub id: TopicMemoryHistoryId,
    pub entry_id: TopicMemoryEntryId,
    pub revision: u64,
    pub topic_revision: u64,
    pub action: TopicMemoryHistoryAction,
    pub snapshot: TopicMemoryEntry,
    pub author: TopicMemoryAuthor,
    pub created_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TopicDreamState {
    Queued,
    Running,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicShell {
    pub id: TopicId,
    pub slug: String,
    pub title: String,
    #[serde(default)]
    pub brief_md: String,
    pub brief_revision: u64,
    pub lead_thread_id: ThreadId,
    #[serde(default)]
    pub lead_mode: TopicLeadMode,
    #[serde(default)]
    pub strict_enforcement: bool,
    pub worker_runtime_ceiling: RuntimeMode,
    #[serde(default)]
    pub automation_paused: bool,
    pub auto_dream_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_dream_at: Option<IsoDateTime>,
    pub last_dream_run_ordinal: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dream_state: Option<TopicDreamState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation_pause_reason: Option<AutomationPauseReason>,
    pub max_auto_turns_per_human_turn: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model_selection: Option<ModelSelection>,
    pub status: TopicStatus,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<TopicProjectBinding>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicMemoryCandidateStatus {
    #[default]
    Pending,
    Confirmed,
    Discarded,
}

impl TopicMemoryCandidateStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Confirmed => "confirmed",
            Self::Discarded => "discarded",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMemoryCandidate {
    pub candidate_id: TopicMemoryCandidateId,
    pub topic_id: TopicId,
    pub source_thread_id: ThreadId,
    pub source_message_id: String,
    pub slug: String,
    pub kind: TopicMemoryKind,
    pub summary: String,
    pub injection_scope: TopicMemoryInjectionScope,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_anchors: Vec<TopicMemorySourceAnchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_entry_id: Option<TopicMemoryEntryId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_kind: Option<TopicMemoryKind>,
    #[serde(default)]
    pub existing_locked: bool,
    pub status: TopicMemoryCandidateStatus,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDetail {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidate_groups: Vec<CandidateGroup>,
    pub topic: TopicShell,
    #[serde(default)]
    pub memory_entries: Vec<TopicMemoryEntry>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub memory_promotion_ids: Vec<TopicMemoryEntryId>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub memory_injection_counts: BTreeMap<TopicMemoryEntryId, u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memory_candidates: Vec<TopicMemoryCandidate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicAskGrantScope {
    Once,
    Always,
}

impl TopicAskGrantScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Always => "always",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicAskGrant {
    pub id: TopicAskGrantId,
    pub source_topic_id: TopicId,
    pub target_topic_id: TopicId,
    pub scope: TopicAskGrantScope,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicAskStatus {
    PendingApproval,
    Queued,
    Running,
    Answered,
    Denied,
    Failed,
}

impl TopicAskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PendingApproval => "pending_approval",
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Answered => "answered",
            Self::Denied => "denied",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicAskApprovalDecision {
    AllowOnce,
    AllowAlways,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicAskRecord {
    pub id: TopicAskId,
    pub source_topic_id: TopicId,
    pub source_topic_title: String,
    pub source_thread_id: ThreadId,
    pub source_run_id: RunId,
    pub target_topic_id: TopicId,
    pub target_topic_title: String,
    pub target_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_run_id: Option<RunId>,
    pub question: String,
    pub status: TopicAskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_summary: Option<String>,
    #[serde(default)]
    pub answer_truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_total_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_item_id: Option<TurnItemId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<TopicAskGrantId>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicAskApprovalSummary {
    pub ask_id: TopicAskId,
    pub source_topic_id: TopicId,
    pub source_topic_title: String,
    pub target_topic_id: TopicId,
    pub target_topic_title: String,
    pub question_preview: String,
    #[serde(default)]
    pub target_paused: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicHandoffGrantScope {
    Once,
    Always,
}

impl TopicHandoffGrantScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Always => "always",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHandoffGrant {
    pub id: TopicHandoffGrantId,
    pub source_topic_id: TopicId,
    pub target_topic_id: TopicId,
    pub scope: TopicHandoffGrantScope,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicHandoffStatus {
    PendingApproval,
    Dispatched,
    Replied,
    Rejected,
    Failed,
}

impl TopicHandoffStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PendingApproval => "pending_approval",
            Self::Dispatched => "dispatched",
            Self::Replied => "replied",
            Self::Rejected => "rejected",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicHandoffApprovalDecision {
    AllowOnce,
    AllowAlways,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHandoffDeliverable {
    pub label: String,
    pub reference: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_topic_id: Option<TopicId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_topic_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHandoffRecord {
    pub id: TopicHandoffId,
    pub source_topic_id: TopicId,
    pub source_topic_title: String,
    pub source_thread_id: ThreadId,
    pub source_run_id: RunId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_card_item_id: Option<TurnItemId>,
    pub target_topic_id: TopicId,
    pub target_topic_title: String,
    pub target_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_run_id: Option<RunId>,
    pub sender_agent: String,
    pub task_brief: String,
    pub expected_output: String,
    pub hop_depth: u32,
    pub root_handoff_id: TopicHandoffId,
    #[serde(default)]
    pub visited_topic_ids: Vec<TopicId>,
    pub status: TopicHandoffStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_summary: Option<String>,
    #[serde(default)]
    pub deliverables: Vec<TopicHandoffDeliverable>,
    #[serde(default)]
    pub reply_truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_total_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_item_id: Option<TurnItemId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<TopicHandoffGrantId>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatched_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replied_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHandoffApprovalSummary {
    pub handoff_id: TopicHandoffId,
    pub source_topic_id: TopicId,
    pub source_topic_title: String,
    pub target_topic_id: TopicId,
    pub target_topic_title: String,
    pub sender_agent: String,
    pub task_brief_preview: String,
    pub expected_output_preview: String,
    pub hop_depth: u32,
    #[serde(default)]
    pub target_paused: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TopicStarterSuggestionsSource {
    Generated,
    Fallback,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicStarterSuggestionsResponse {
    pub orientation: String,
    pub suggestions: Vec<String>,
    pub source: TopicStarterSuggestionsSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicProjectLinkInput {
    pub project_id: ProjectId,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectShell {
    pub id: ProjectId,
    pub title: String,
    pub workspace_root: String,
    pub default_model_selection: Option<ModelSelection>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    pub archived_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettlementOverride {
    Settled,
    Active,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitRecoveryState {
    pub failed_run_id: RunId,
    pub resume_at: IsoDateTime,
    pub retry_count: u32,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadGroup {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadShell {
    pub id: ThreadId,
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    pub title: String,
    pub created_by: Actor,
    pub creation_source: CreationSource,
    pub provider_instance_id: ProviderInstanceId,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub lineage: ThreadLineage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from_run_id: Option<RunId>,
    pub status: ThreadStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_activity: Option<ThreadActivityKind>,
    pub active_run_id: Option<RunId>,
    pub latest_run_id: Option<RunId>,
    pub active_provider_thread_id: Option<String>,
    pub pending_request_count: u32,
    pub item_count: u32,
    pub last_error: Option<String>,
    pub latest_message_preview: Option<String>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    pub archived_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<IsoDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled_override: Option<SettlementOverride>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<IsoDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsettled_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_visited_at: Option<IsoDateTime>,
    /// Server time of the latest activity worth surfacing as unread (new items
    /// or a run settling). The thread is auto-unread while this is newer than
    /// `last_visited_at`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<IsoDateTime>,
    #[serde(default)]
    pub unread_override: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<ThreadGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_origin: Option<LinkOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<ThreadHandoffRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<ThreadGoal>,
    #[serde(default)]
    pub side_chat: bool,
    #[serde(default)]
    pub queue_held: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_recovery: Option<LimitRecoveryState>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<crate::workspace::ThreadIssueLink>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pull_requests: Vec<crate::workspace::ThreadPullRequestLink>,
    #[serde(default = "default_session_epoch")]
    pub session_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attached_topic_id: Option<TopicId>,
    #[serde(default)]
    pub context_policy: ThreadContextPolicy,
}

const fn default_session_epoch() -> u64 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRecord {
    pub id: RunId,
    pub thread_id: ThreadId,
    pub ordinal: u64,
    pub status: RunStatus,
    pub provider_instance_id: ProviderInstanceId,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub created_by: Actor,
    pub creation_source: CreationSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegated_task_id: Option<DelegatedTaskId>,
    pub requested_at: IsoDateTime,
    pub started_at: Option<IsoDateTime>,
    pub completed_at: Option<IsoDateTime>,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ChatAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_order: Option<i64>,
    #[serde(default)]
    pub follows_thread_selection: bool,
    #[serde(default)]
    pub fresh_context: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_output: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_grant: Option<DelegationGrant>,
}

/// Server-authored facts for projecting a provider input as a timeline notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum DelegatedNotification {
    DelegatedTask {
        title: String,
        task_ids: Vec<DelegatedTaskId>,
        parent_run_id: RunId,
        status: RunStatus,
    },
    DelegatedQuestion {
        title: String,
        task_id: DelegatedTaskId,
        request_id: RequestId,
        request_kind: RuntimeRequestKind,
    },
    /// A human-requested re-summarize turn built from persisted Worker results.
    ResultRecovery { results: Vec<DelegatedResultRef> },
    /// A read-only question received from another Topic's Lead within the same environment.
    TopicAsk {
        ask_id: TopicAskId,
        source_topic_id: TopicId,
        source_topic_title: String,
        asked_at: IsoDateTime,
    },
    /// A bounded summary answer returned to the asking Topic's Lead.
    TopicAskAnswer {
        ask_id: TopicAskId,
        target_topic_id: TopicId,
        target_topic_title: String,
        answered_at: IsoDateTime,
        truncated: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        total_bytes: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answer_item_id: Option<TurnItemId>,
    },
    /// Outgoing cross-Topic task handoff card shown in the source Topic's timeline.
    TopicHandoffOutgoing {
        handoff_id: TopicHandoffId,
        source_topic_id: TopicId,
        source_topic_title: String,
        target_topic_id: TopicId,
        target_topic_title: String,
        sender_agent: String,
        task_brief: String,
        expected_output: String,
        status: TopicHandoffStatus,
        hop_depth: u32,
        root_handoff_id: TopicHandoffId,
        created_at: IsoDateTime,
    },
    /// Incoming cross-Topic task handoff card shown in the target Topic's timeline.
    TopicHandoffIncoming {
        handoff_id: TopicHandoffId,
        source_topic_id: TopicId,
        source_topic_title: String,
        target_topic_id: TopicId,
        target_topic_title: String,
        sender_agent: String,
        task_brief: String,
        expected_output: String,
        hop_depth: u32,
        root_handoff_id: TopicHandoffId,
        created_at: IsoDateTime,
    },
    /// Automatic reply card delivered back to the source Topic when the target completes.
    /// Delivery never implies human acceptance (#125).
    TopicHandoffReply {
        handoff_id: TopicHandoffId,
        source_topic_id: TopicId,
        source_topic_title: String,
        target_topic_id: TopicId,
        target_topic_title: String,
        reply_summary: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        deliverables: Vec<TopicHandoffDeliverable>,
        truncated: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        total_bytes: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_item_id: Option<TurnItemId>,
        replied_at: IsoDateTime,
        #[serde(default)]
        acceptance_required: bool,
    },
}

/// Identity of one delegated result: the task and the child run that produced it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedResultRef {
    pub task_id: DelegatedTaskId,
    pub child_run_id: RunId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TurnItem {
    #[serde(rename_all = "camelCase")]
    UserMessage {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        created_by: Actor,
        creation_source: CreationSource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sender_thread_id: Option<ThreadId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notification: Option<DelegatedNotification>,
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ChatAttachment>,
        created_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    AssistantMessage {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        text: String,
        streaming: bool,
        created_at: IsoDateTime,
        updated_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    Reasoning {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        text: String,
        streaming: bool,
        created_at: IsoDateTime,
        updated_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    ToolCall {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_item_id: Option<String>,
        tool_name: String,
        input: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<Value>,
        status: ToolCallStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        details_truncated: bool,
        started_at: Option<IsoDateTime>,
        completed_at: Option<IsoDateTime>,
        updated_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    RuntimeRequest {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        request_id: RequestId,
        kind: RuntimeRequestKind,
        status: RequestStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        questions: Vec<UserInputQuestion>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decision: Option<ApprovalDecision>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answers: Option<Value>,
        created_at: IsoDateTime,
        resolved_at: Option<IsoDateTime>,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        retryable: bool,
        created_at: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    SystemNote {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        message: String,
        level: SystemNoteLevel,
        created_at: IsoDateTime,
    },
    /// Metadata-only secret prompt card. MUST NEVER carry secret values, plaintext, or file contents.
    #[serde(rename_all = "camelCase")]
    SecretRequest {
        id: TurnItemId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        request_id: String,
        label: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        delivery: SecretDeliveryMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        placeholder: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        fields: Vec<SecretRequestField>,
        ttl_seconds: u64,
        status: SecretRequestStatus,
        created_at: IsoDateTime,
        resolved_at: Option<IsoDateTime>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRequest {
    pub id: RequestId,
    pub thread_id: ThreadId,
    pub run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_item_id: Option<TurnItemId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_request_id: Option<String>,
    pub kind: RuntimeRequestKind,
    pub status: RequestStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<UserInputQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<ApprovalDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_by: Option<Actor>,
    pub created_at: IsoDateTime,
    pub resolved_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum CompletionDelivery {
    Pending,
    Claimed { run_id: RunId },
    Delivered { run_id: RunId },
    Acknowledged { observed_by_run_id: Option<RunId> },
    Disposed,
}

/// The Worker preset as it was applied to one delegation. Kept on the task so later preset
/// edits or deletion never change history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedTaskPreset {
    pub preset_id: String,
    pub name: String,
    pub revision: u32,
    #[serde(default)]
    pub responsibility: String,
    /// `delegate_task` fields this call set explicitly instead of taking them from the preset.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub overrides: Vec<String>,
}

/// Reference to a source thread's LayerFS workspace snapshot for Orchestrator v2 handoff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshotRef {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layerfs_commit_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CandidatePromotionPolicy {
    #[default]
    Manual,
    Lead,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CandidateGroupStatus {
    Running,
    Ready,
    Promoted,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateVerifyResult {
    pub exit_code: Option<i32>,
    pub passed: bool,
    pub output: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateDiffStats {
    pub files_changed: u64,
    pub insertions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateEntry {
    pub task_id: DelegatedTaskId,
    pub thread_id: ThreadId,
    pub title: String,
    pub role: Option<String>,
    pub model_selection: ModelSelection,
    pub status: RunStatus,
    pub summary: Option<String>,
    pub diff_stats: Option<CandidateDiffStats>,
    pub verify_result: Option<CandidateVerifyResult>,
    pub workspace_snapshot: Option<TaskWorkspaceSnapshot>,
    pub eliminated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateGroup {
    pub group_id: String,
    pub topic_id: TopicId,
    pub base_layerfs_commit_id: String,
    pub promotion_policy: CandidatePromotionPolicy,
    pub verify_command: Option<String>,
    pub status: CandidateGroupStatus,
    pub entries: Vec<CandidateEntry>,
    pub winner_task_id: Option<DelegatedTaskId>,
    pub workspace_snapshot: Option<TaskWorkspaceSnapshot>,
    pub created_at: IsoDateTime,
}

/// Snapshot receipt emitted for a delegated task that ran on a LayerFS workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskWorkspaceSnapshot {
    pub layerfs_commit_id: String,
    pub workspace_handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedTaskRecord {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_delivery: Option<CompletionDelivery>,
    pub task_id: DelegatedTaskId,
    pub parent_thread_id: ThreadId,
    pub parent_run_id: RunId,
    pub child_thread_id: ThreadId,
    pub child_run_id: Option<RunId>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub work_state: DelegatedTaskWorkState,
    pub status: RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub has_pending_question: bool,
    pub has_pending_approval: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
    #[serde(default)]
    pub wake_policy: DelegatedWakePolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_by_parent_run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_disposed_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<Box<DelegatedTaskPreset>>,
    /// Present only when the delegation declared an acceptance policy. Boxed so
    /// records without one stay small on the stack.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance: Option<Box<DelegatedAcceptance>>,
    /// Present only on a blind review task created with `reviews_task_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_target: Option<Box<DelegatedReviewTarget>>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    pub completed_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadItemsPage {
    pub items: Vec<TurnItem>,
    #[serde(default)]
    pub has_earlier_items: bool,
    #[serde(default)]
    pub total_item_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earliest_loaded_item_id: Option<TurnItemId>,
    #[serde(default)]
    pub encoded_bytes: usize,
    #[serde(default)]
    pub user_turn_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadImportSource {
    pub environment_id: crate::ids::EnvironmentId,
    pub thread_id: ThreadId,
    pub continuation_run_id: Option<RunId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDetail {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidate_groups: Vec<CandidateGroup>,
    pub thread: ThreadShell,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_source: Option<ThreadImportSource>,
    pub runs: Vec<RunRecord>,
    pub items: Vec<TurnItem>,
    pub pending_requests: Vec<RuntimeRequest>,
    pub delegated_tasks: Vec<DelegatedTaskRecord>,
    /// Delegation contexts of tasks that run in this thread as a Worker, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delegation_contexts: Vec<DelegationContextRecord>,
    #[serde(default)]
    pub checkpoints: Vec<CheckpointRecord>,
    #[serde(default)]
    pub has_earlier_items: bool,
    #[serde(default)]
    pub total_item_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earliest_loaded_item_id: Option<TurnItemId>,
    pub seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AggregateKind {
    Project,
    Thread,
    Topic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandReceiptStatus {
    Accepted,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandReceipt {
    pub command_id: CommandId,
    pub aggregate_kind: AggregateKind,
    pub aggregate_id: String,
    pub command_type: String,
    pub accepted_at: IsoDateTime,
    pub result_sequence: u64,
    pub status: CommandReceiptStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum OrchestrationCommand {
    #[serde(rename_all = "camelCase")]
    ProjectCreate {
        command_id: CommandId,
        project_id: ProjectId,
        title: String,
        workspace_root: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        default_model_selection: Option<ModelSelection>,
    },
    #[serde(rename_all = "camelCase")]
    ProjectUpdate {
        command_id: CommandId,
        project_id: ProjectId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        default_model_selection: Option<ModelSelection>,
        #[serde(default)]
        clear_default_model: bool,
    },
    #[serde(rename_all = "camelCase")]
    ProjectDelete {
        command_id: CommandId,
        project_id: ProjectId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadCreate {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<ProjectId>,
        title: String,
        model_selection: ModelSelection,
        runtime_mode: RuntimeMode,
        interaction_mode: InteractionMode,
        created_by: Actor,
        creation_source: CreationSource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worktree_base_ref: Option<String>,
        /// Omit for an automatic branch. Existing branches require an explicit pinned local checkout.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worktree_branch: Option<crate::workspace::WorktreeBranch>,
        /// Pin the reviewed URL and exact head. The server re-resolves both before checkout.
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree_pull_request: Option<crate::workspace::WorktreePullRequest>,
        /// Explicit project-relative repository paths for an isolated task folder.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        worktree_repositories: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_mode: Option<WorkspaceMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_backend: Option<WorkspaceBackendKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link_origin: Option<LinkOrigin>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_schema: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    ThreadUpdate {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pinned: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_selection: Option<ModelSelection>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runtime_mode: Option<RuntimeMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interaction_mode: Option<InteractionMode>,
    },
    #[serde(rename_all = "camelCase")]
    ThreadFork {
        command_id: CommandId,
        source_thread_id: ThreadId,
        new_thread_id: ThreadId,
        #[serde(default)]
        up_to_run_id: Option<RunId>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        workspace_mode: Option<WorkspaceMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_backend: Option<WorkspaceBackendKind>,
        #[serde(default)]
        side_chat: bool,
    },
    #[serde(rename_all = "camelCase")]
    ThreadMergeFork {
        command_id: CommandId,
        fork_thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_thread_id: Option<ThreadId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_run_id: Option<RunId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_item_id: Option<TurnItemId>,
    },
    #[serde(rename_all = "camelCase")]
    ThreadSettle {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadUnsettle {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadSnooze {
        command_id: CommandId,
        thread_id: ThreadId,
        until: IsoDateTime,
    },
    #[serde(rename_all = "camelCase")]
    ThreadUnsnooze {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadVisit {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadMarkUnread {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadTagSet {
        command_id: CommandId,
        thread_id: ThreadId,
        tags: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    ThreadGroupSet {
        command_id: CommandId,
        thread_id: ThreadId,
        group: Option<ThreadGroup>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_group_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ThreadArchive {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadUnarchive {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadDelete {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default)]
        only_if_unused: bool,
    },
    #[serde(rename_all = "camelCase")]
    RunSendMessage {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
        text: String,
        created_by: Actor,
        creation_source: CreationSource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sender_thread_id: Option<ThreadId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_selection: Option<ModelSelection>,
        #[serde(default)]
        queue_if_running: bool,
        #[serde(default)]
        fresh_context: bool,
        #[serde(default)]
        restart_active: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ChatAttachment>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_schema: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    RunSubmitOutput {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
        output: Value,
    },
    #[serde(rename_all = "camelCase")]
    RunSteer {
        command_id: CommandId,
        thread_id: ThreadId,
        target_run_id: RunId,
        text: String,
        created_by: Actor,
        creation_source: CreationSource,
    },
    #[serde(rename_all = "camelCase")]
    RunInterrupt {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<RunId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hold_queue: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    ThreadForceStop {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<RunId>,
    },
    #[serde(rename_all = "camelCase")]
    QueueResume {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    RunStartQueued {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename_all = "camelCase")]
    RunCancelQueued {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename_all = "camelCase")]
    RunPromoteQueuedToSteer {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename_all = "camelCase")]
    RunEditQueued {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachments: Option<Vec<ChatAttachment>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_selection: Option<ModelSelection>,
    },
    #[serde(rename_all = "camelCase")]
    RunReorderQueued {
        command_id: CommandId,
        thread_id: ThreadId,
        run_ids: Vec<RunId>,
    },
    #[serde(rename_all = "camelCase")]
    RuntimeRequestRespond {
        command_id: CommandId,
        thread_id: ThreadId,
        request_id: RequestId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decision: Option<ApprovalDecision>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        feedback: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answers: Option<Value>,
        answered_by: Actor,
    },
    #[serde(rename_all = "camelCase")]
    ThreadUserInputDismiss {
        command_id: CommandId,
        thread_id: ThreadId,
        request_id: RequestId,
    },
    /// Records metadata and status only for a `TurnItem::SecretRequest`. Never contains secret values.
    #[serde(rename_all = "camelCase")]
    SecretRequestRecord {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        turn_item_id: TurnItemId,
        request_id: String,
        label: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        delivery: SecretDeliveryMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        placeholder: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        fields: Vec<SecretRequestField>,
        ttl_seconds: u64,
        status: SecretRequestStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolved_at: Option<IsoDateTime>,
    },
    #[serde(rename_all = "camelCase")]
    DelegatedTaskCreate {
        command_id: CommandId,
        task_id: DelegatedTaskId,
        parent_thread_id: ThreadId,
        parent_run_id: RunId,
        child_thread_id: ThreadId,
        child_run_id: RunId,
        title: String,
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<String>,
        model_selection: ModelSelection,
        runtime_mode: RuntimeMode,
        interaction_mode: InteractionMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        isolation: Option<WorkspaceMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_backend: Option<WorkspaceBackendKind>,
        #[serde(default)]
        wake_policy: DelegatedWakePolicy,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_project_id: Option<ProjectId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_thread_id: Option<ThreadId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_policy: Option<ThreadContextPolicy>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preset: Option<Box<DelegatedTaskPreset>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        acceptance: Option<Box<DelegatedAcceptancePolicy>>,
        /// Makes this blind task the reviewer of another task's current result.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reviews_task_id: Option<DelegatedTaskId>,
        /// Orchestrator v2 + LayerFS snapshot handoff source for the new Worker workspace.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_snapshot: Option<WorkspaceSnapshotRef>,
    },
    #[serde(rename_all = "camelCase")]
    DelegatedTaskCancel {
        command_id: CommandId,
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DelegatedTaskUpdateWakePolicy {
        command_id: CommandId,
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
        wake_policy: DelegatedWakePolicy,
    },
    #[serde(rename_all = "camelCase")]
    DelegatedTaskDisposeNotification {
        command_id: CommandId,
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
    },
    #[serde(rename_all = "camelCase")]
    DelegatedTaskAcknowledgeCompletion {
        command_id: CommandId,
        task_id: DelegatedTaskId,
    },
    /// Records an acceptance decision. `child_run_id` and `revision` name the
    /// result being judged; a decision about any other result is rejected.
    #[serde(rename_all = "camelCase")]
    DelegatedTaskRecordAcceptance {
        command_id: CommandId,
        task_id: DelegatedTaskId,
        child_run_id: RunId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<String>,
        state: DelegatedAcceptanceState,
        actor: DelegatedAcceptor,
        /// Thread acting as Lead; `None` for the user.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor_thread_id: Option<ThreadId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    /// Schedules a Lead turn that reports results whose summary ended abnormally.
    /// Never re-runs a Worker.
    #[serde(rename_all = "camelCase")]
    LeadResummarize {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
        results: Vec<DelegatedResultRef>,
    },
    #[serde(rename_all = "camelCase")]
    CheckpointRollback {
        command_id: CommandId,
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename_all = "camelCase")]
    ThreadGoalUpdate {
        command_id: CommandId,
        thread_id: ThreadId,
        action: ThreadGoalAction,
    },
    #[serde(rename_all = "camelCase")]
    ThreadCompact {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default)]
        summary: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TopicCreate {
        command_id: CommandId,
        topic_id: TopicId,
        slug: String,
        title: String,
        #[serde(default)]
        brief_md: String,
        lead_thread_id: ThreadId,
        provider_instance_id: ProviderInstanceId,
        model_selection: ModelSelection,
        #[serde(default)]
        lead_mode: TopicLeadMode,
        #[serde(default)]
        strict_enforcement: bool,
        #[serde(default)]
        worker_runtime_ceiling: Option<RuntimeMode>,
        #[serde(default)]
        max_auto_turns_per_human_turn: Option<u32>,
        #[serde(default)]
        projects: Vec<TopicProjectLinkInput>,
    },
    #[serde(rename_all = "camelCase")]
    TopicDreamNow {
        command_id: CommandId,
        topic_id: TopicId,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemoryPromotionReview {
        command_id: CommandId,
        topic_id: TopicId,
        entry_id: TopicMemoryEntryId,
        expected_revision: u64,
        accept: bool,
    },
    #[serde(rename_all = "camelCase")]
    TopicUpdate {
        command_id: CommandId,
        topic_id: TopicId,
        #[serde(default)]
        expected_revision: Option<u64>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        lead_mode: Option<TopicLeadMode>,
        #[serde(default)]
        strict_enforcement: Option<bool>,
        #[serde(default)]
        worker_runtime_ceiling: Option<RuntimeMode>,
        #[serde(default)]
        automation_paused: Option<bool>,
        auto_dream_enabled: Option<bool>,
        #[serde(default)]
        max_auto_turns_per_human_turn: Option<u32>,
        #[serde(default)]
        default_model_selection: Option<ModelSelection>,
        #[serde(default)]
        clear_default_model: bool,
        #[serde(default)]
        status: Option<TopicStatus>,
    },
    #[serde(rename_all = "camelCase")]
    TopicArchive {
        command_id: CommandId,
        topic_id: TopicId,
    },
    #[serde(rename_all = "camelCase")]
    TopicBriefUpdate {
        command_id: CommandId,
        topic_id: TopicId,
        brief_md: String,
        expected_brief_revision: u64,
    },
    #[serde(rename_all = "camelCase")]
    TopicLinkProject {
        command_id: CommandId,
        topic_id: TopicId,
        project_id: ProjectId,
        #[serde(default)]
        is_primary: bool,
        #[serde(default)]
        note: String,
    },
    #[serde(rename_all = "camelCase")]
    TopicUnlinkProject {
        command_id: CommandId,
        topic_id: TopicId,
        project_id: ProjectId,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemoryUpsert {
        command_id: CommandId,
        topic_id: TopicId,
        slug: String,
        kind: TopicMemoryKind,
        summary: Option<String>,
        injection_scope: Option<TopicMemoryInjectionScope>,
        content: String,
        author: TopicMemoryAuthor,
        #[serde(default)]
        locked: Option<bool>,
        #[serde(default)]
        expected_revision: Option<u64>,
        #[serde(default)]
        source_anchors: Vec<TopicMemorySourceAnchor>,
        #[serde(default)]
        event_date: Option<String>,
        #[serde(default)]
        review_after: Option<String>,
        /// Bound project the entry applies to; omitted applies Topic-wide.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<ProjectId>,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemorySupersede {
        command_id: CommandId,
        topic_id: TopicId,
        entry_id: TopicMemoryEntryId,
        author: TopicMemoryAuthor,
        expected_revision: u64,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemoryRestore {
        command_id: CommandId,
        topic_id: TopicId,
        entry_id: TopicMemoryEntryId,
        author: TopicMemoryAuthor,
        expected_revision: u64,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemoryCandidatePropose {
        command_id: CommandId,
        candidate_id: TopicMemoryCandidateId,
        topic_id: TopicId,
        source_thread_id: ThreadId,
        source_message_id: TurnItemId,
    },
    /// User-only confirmation writing a pending candidate into `topic_memory_entries`
    /// with `author = User` and optimistic-lock enforcement.
    #[serde(rename_all = "camelCase")]
    TopicMemoryCandidateConfirm {
        command_id: CommandId,
        topic_id: TopicId,
        candidate_id: TopicMemoryCandidateId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        slug: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<TopicMemoryKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<ProjectId>,
        #[serde(default)]
        clear_project_id: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        locked: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_revision: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemoryCandidateDiscard {
        command_id: CommandId,
        topic_id: TopicId,
        candidate_id: TopicMemoryCandidateId,
    },
    #[serde(rename_all = "camelCase")]
    TopicAttachThread {
        command_id: CommandId,
        topic_id: TopicId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    TopicDetachThread {
        command_id: CommandId,
        topic_id: TopicId,
        thread_id: ThreadId,
    },
    /// Rolls a Topic Lead thread over to a fresh `session_epoch` (optionally switching
    /// provider/model), stopping any active old-epoch native session asynchronously while
    /// keeping running Workers and delegation lineage intact.
    #[serde(rename_all = "camelCase")]
    TopicLeadRolloverSession {
        command_id: CommandId,
        topic_id: TopicId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_selection: Option<ModelSelection>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Broadcasts a human message to a Topic's Lead thread and all eligible active
    /// non-blind Worker threads atomically, charging the Topic's auto-turn budget.
    #[serde(rename_all = "camelCase")]
    TopicBroadcastMessage {
        command_id: CommandId,
        topic_id: TopicId,
        run_id: RunId,
        text: String,
        #[serde(default)]
        queue_if_running: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ChatAttachment>,
    },
}

impl OrchestrationCommand {
    pub fn command_id(&self) -> &CommandId {
        match self {
            Self::ProjectCreate { command_id, .. }
            | Self::ProjectUpdate { command_id, .. }
            | Self::ProjectDelete { command_id, .. }
            | Self::ThreadCreate { command_id, .. }
            | Self::ThreadUpdate { command_id, .. }
            | Self::ThreadFork { command_id, .. }
            | Self::ThreadMergeFork { command_id, .. }
            | Self::ThreadSettle { command_id, .. }
            | Self::ThreadUnsettle { command_id, .. }
            | Self::ThreadSnooze { command_id, .. }
            | Self::ThreadUnsnooze { command_id, .. }
            | Self::ThreadVisit { command_id, .. }
            | Self::ThreadMarkUnread { command_id, .. }
            | Self::ThreadTagSet { command_id, .. }
            | Self::ThreadGroupSet { command_id, .. }
            | Self::ThreadArchive { command_id, .. }
            | Self::ThreadUnarchive { command_id, .. }
            | Self::ThreadDelete { command_id, .. }
            | Self::RunSendMessage { command_id, .. }
            | Self::RunSubmitOutput { command_id, .. }
            | Self::RunSteer { command_id, .. }
            | Self::RunInterrupt { command_id, .. }
            | Self::ThreadForceStop { command_id, .. }
            | Self::QueueResume { command_id, .. }
            | Self::RunStartQueued { command_id, .. }
            | Self::RunCancelQueued { command_id, .. }
            | Self::RunPromoteQueuedToSteer { command_id, .. }
            | Self::RunEditQueued { command_id, .. }
            | Self::RunReorderQueued { command_id, .. }
            | Self::RuntimeRequestRespond { command_id, .. }
            | Self::ThreadUserInputDismiss { command_id, .. }
            | Self::SecretRequestRecord { command_id, .. }
            | Self::DelegatedTaskCreate { command_id, .. }
            | Self::DelegatedTaskCancel { command_id, .. }
            | Self::DelegatedTaskUpdateWakePolicy { command_id, .. }
            | Self::DelegatedTaskDisposeNotification { command_id, .. }
            | Self::DelegatedTaskAcknowledgeCompletion { command_id, .. }
            | Self::DelegatedTaskRecordAcceptance { command_id, .. }
            | Self::LeadResummarize { command_id, .. }
            | Self::CheckpointRollback { command_id, .. }
            | Self::ThreadGoalUpdate { command_id, .. }
            | Self::ThreadCompact { command_id, .. }
            | Self::TopicCreate { command_id, .. }
            | Self::TopicDreamNow { command_id, .. }
            | Self::TopicMemoryPromotionReview { command_id, .. }
            | Self::TopicUpdate { command_id, .. }
            | Self::TopicArchive { command_id, .. }
            | Self::TopicBriefUpdate { command_id, .. }
            | Self::TopicLinkProject { command_id, .. }
            | Self::TopicUnlinkProject { command_id, .. }
            | Self::TopicMemoryUpsert { command_id, .. }
            | Self::TopicMemorySupersede { command_id, .. }
            | Self::TopicMemoryRestore { command_id, .. }
            | Self::TopicMemoryCandidatePropose { command_id, .. }
            | Self::TopicMemoryCandidateConfirm { command_id, .. }
            | Self::TopicMemoryCandidateDiscard { command_id, .. }
            | Self::TopicAttachThread { command_id, .. }
            | Self::TopicDetachThread { command_id, .. }
            | Self::TopicLeadRolloverSession { command_id, .. }
            | Self::TopicBroadcastMessage { command_id, .. } => command_id,
        }
    }

    pub fn command_type(&self) -> &'static str {
        match self {
            Self::ProjectCreate { .. } => "projectCreate",
            Self::ProjectUpdate { .. } => "projectUpdate",
            Self::ProjectDelete { .. } => "projectDelete",
            Self::ThreadCreate { .. } => "threadCreate",
            Self::ThreadUpdate { .. } => "threadUpdate",
            Self::ThreadFork { .. } => "threadFork",
            Self::ThreadMergeFork { .. } => "threadMergeFork",
            Self::ThreadSettle { .. } => "threadSettle",
            Self::ThreadUnsettle { .. } => "threadUnsettle",
            Self::ThreadSnooze { .. } => "threadSnooze",
            Self::ThreadUnsnooze { .. } => "threadUnsnooze",
            Self::ThreadVisit { .. } => "threadVisit",
            Self::ThreadMarkUnread { .. } => "threadMarkUnread",
            Self::ThreadTagSet { .. } => "threadTagSet",
            Self::ThreadGroupSet { .. } => "threadGroupSet",
            Self::ThreadArchive { .. } => "threadArchive",
            Self::ThreadUnarchive { .. } => "threadUnarchive",
            Self::ThreadDelete { .. } => "threadDelete",
            Self::RunSendMessage { .. } => "runSendMessage",
            Self::RunSubmitOutput { .. } => "runSubmitOutput",
            Self::RunSteer { .. } => "runSteer",
            Self::RunInterrupt { .. } => "runInterrupt",
            Self::ThreadForceStop { .. } => "threadForceStop",
            Self::QueueResume { .. } => "queueResume",
            Self::RunStartQueued { .. } => "runStartQueued",
            Self::RunCancelQueued { .. } => "runCancelQueued",
            Self::RunPromoteQueuedToSteer { .. } => "runPromoteQueuedToSteer",
            Self::RunEditQueued { .. } => "runEditQueued",
            Self::RunReorderQueued { .. } => "runReorderQueued",
            Self::RuntimeRequestRespond { .. } => "runtimeRequestRespond",
            Self::ThreadUserInputDismiss { .. } => "threadUserInputDismiss",
            Self::SecretRequestRecord { .. } => "secretRequestRecord",
            Self::DelegatedTaskCreate { .. } => "delegatedTaskCreate",
            Self::DelegatedTaskCancel { .. } => "delegatedTaskCancel",
            Self::DelegatedTaskUpdateWakePolicy { .. } => "delegatedTaskUpdateWakePolicy",
            Self::DelegatedTaskDisposeNotification { .. } => "delegatedTaskDisposeNotification",
            Self::DelegatedTaskAcknowledgeCompletion { .. } => "delegatedTaskAcknowledgeCompletion",
            Self::DelegatedTaskRecordAcceptance { .. } => "delegatedTaskRecordAcceptance",
            Self::LeadResummarize { .. } => "leadResummarize",
            Self::CheckpointRollback { .. } => "checkpointRollback",
            Self::ThreadGoalUpdate { .. } => "threadGoalUpdate",
            Self::ThreadCompact { .. } => "threadCompact",
            Self::TopicCreate { .. } => "topicCreate",
            Self::TopicDreamNow { .. } => "topicDreamNow",
            Self::TopicMemoryPromotionReview { .. } => "topicMemoryPromotionReview",
            Self::TopicUpdate { .. } => "topicUpdate",
            Self::TopicArchive { .. } => "topicArchive",
            Self::TopicBriefUpdate { .. } => "topicBriefUpdate",
            Self::TopicLinkProject { .. } => "topicLinkProject",
            Self::TopicUnlinkProject { .. } => "topicUnlinkProject",
            Self::TopicMemoryUpsert { .. } => "topicMemoryUpsert",
            Self::TopicMemorySupersede { .. } => "topicMemorySupersede",
            Self::TopicMemoryRestore { .. } => "topicMemoryRestore",
            Self::TopicMemoryCandidatePropose { .. } => "topicMemoryCandidatePropose",
            Self::TopicMemoryCandidateConfirm { .. } => "topicMemoryCandidateConfirm",
            Self::TopicMemoryCandidateDiscard { .. } => "topicMemoryCandidateDiscard",
            Self::TopicAttachThread { .. } => "topicAttachThread",
            Self::TopicDetachThread { .. } => "topicDetachThread",
            Self::TopicLeadRolloverSession { .. } => "topicLeadRolloverSession",
            Self::TopicBroadcastMessage { .. } => "topicBroadcastMessage",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum OrchestrationEvent {
    #[serde(rename_all = "camelCase")]
    ProjectUpserted { project: ProjectShell },
    #[serde(rename_all = "camelCase")]
    ProjectDeleted { project_id: ProjectId },
    #[serde(rename_all = "camelCase")]
    ThreadCreated { thread: ThreadShell },
    #[serde(rename_all = "camelCase")]
    ThreadUpdated { thread: ThreadShell },
    #[serde(rename_all = "camelCase")]
    ThreadDeleted { thread_id: ThreadId },
    #[serde(rename_all = "camelCase")]
    RunUpdated { run: RunRecord },
    #[serde(rename_all = "camelCase")]
    TurnItemUpserted { item: TurnItem },
    #[serde(rename_all = "camelCase")]
    RuntimeRequestUpdated { request: RuntimeRequest },
    #[serde(rename_all = "camelCase")]
    DelegatedTaskUpdated { task: DelegatedTaskRecord },
    #[serde(rename_all = "camelCase")]
    TopicCreated { topic: TopicShell },
    #[serde(rename_all = "camelCase")]
    TopicUpdated { topic: TopicShell },
    #[serde(rename_all = "camelCase")]
    TopicProjectLinked {
        topic: TopicShell,
        binding: TopicProjectBinding,
    },
    #[serde(rename_all = "camelCase")]
    TopicProjectUnlinked {
        topic: TopicShell,
        project_id: ProjectId,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemoryChanged {
        topic_id: TopicId,
        topic_revision: u64,
        entry: TopicMemoryEntry,
        history: TopicMemoryHistoryRecord,
    },
    #[serde(rename_all = "camelCase")]
    TopicMemoryCandidateChanged {
        topic_id: TopicId,
        candidate: TopicMemoryCandidate,
    },
    #[serde(rename_all = "camelCase")]
    TopicThreadAttachmentChanged {
        topic_id: TopicId,
        thread: ThreadShell,
    },
    #[serde(rename_all = "camelCase")]
    DelegationContextUpdated { context: DelegationContextRecord },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EffectLane {
    TurnStart,
    Control,
    Notification,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum OutboxEffect {
    #[serde(rename_all = "camelCase")]
    StartTurn {
        thread_id: ThreadId,
        run_id: RunId,
        prompt: String,
    },
    #[serde(rename_all = "camelCase")]
    SteerTurn {
        session_id: SessionId,
        thread_id: ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
    },
    #[serde(rename_all = "camelCase")]
    InterruptTurn {
        session_id: SessionId,
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename_all = "camelCase")]
    RespondRuntimeRequest {
        session_id: SessionId,
        thread_id: ThreadId,
        request_id: RequestId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decision: Option<ApprovalDecision>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        feedback: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answers: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    CloseSession {
        session_id: SessionId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    ForceStopSession {
        session_id: SessionId,
        thread_id: ThreadId,
    },
    #[serde(rename_all = "camelCase")]
    DeliverDelegatedResult {
        parent_thread_id: ThreadId,
        parent_run_id: RunId,
        task_id: DelegatedTaskId,
    },
    #[serde(rename_all = "camelCase")]
    NotifyDelegatedQuestion {
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
        request_id: RequestId,
    },
    #[serde(rename_all = "camelCase")]
    CaptureCheckpoint {
        thread_id: ThreadId,
        run_id: RunId,
    },
}

impl OutboxEffect {
    pub const fn lane(&self) -> EffectLane {
        match self {
            Self::StartTurn { .. } => EffectLane::TurnStart,
            Self::SteerTurn { .. }
            | Self::InterruptTurn { .. }
            | Self::RespondRuntimeRequest { .. }
            | Self::CloseSession { .. }
            | Self::ForceStopSession { .. } => EffectLane::Control,
            Self::DeliverDelegatedResult { .. }
            | Self::NotifyDelegatedQuestion { .. }
            | Self::CaptureCheckpoint { .. } => EffectLane::Notification,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionRequestKind {
    Command,
    FileChange,
    FileRead,
    Permission,
    McpElicitation,
    UserInput,
    SecretRequest,
    AutomationPaused,
    SummaryInterrupted,
    TopicAskApproval,
    TopicHandoffApproval,
    AcceptanceDecision,
}

/// Server-projected summary of an actionable item requiring human attention.
/// Stable identity key per environment: `(thread_id, request_kind, request_id)`.
/// Never contains plaintext secret values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAttentionItem {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<TopicId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_environment_id: Option<crate::EnvironmentId>,
    pub request_kind: AttentionRequestKind,
    pub request_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub created_at: IsoDateTime,
    /// Set only for `SummaryInterrupted`; `request_id` is then the task id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted_summary: Option<InterruptedSummary>,
    /// Set only for `AutomationPaused`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<AutomationPauseReason>,
    /// Set only for `TopicAskApproval`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_ask: Option<TopicAskApprovalSummary>,
    /// Set only for `TopicHandoffApproval`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_handoff: Option<TopicHandoffApprovalSummary>,
    /// Set only for `AcceptanceDecision`; `request_id` identifies `(task_id, child_run_id, revision)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_decision: Option<AcceptanceDecisionAttention>,
}

/// Typed routing and guard metadata for `AttentionRequestKind::AcceptanceDecision`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceDecisionAttention {
    pub task_id: DelegatedTaskId,
    pub child_run_id: RunId,
    /// Checkpoint tree SHA the evidence was checked against, when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    /// True when evidence has no missing required items and Accept is allowed.
    pub can_accept: bool,
    /// Number of missing required evidence items.
    #[serde(default)]
    pub missing_count: u32,
    /// 1-based attempt number in the logical rework chain, when tracked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework_attempts_used: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_rework_attempts: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_progress_streak: Option<u32>,
    /// Set when this decision was escalated because bounded rework halted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<DelegatedReworkStopReason>,
    /// Distinct revisions recorded across attempts in this logical chain (oldest first).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prior_revisions: Vec<String>,
}

impl AcceptanceDecisionAttention {
    /// Deterministic attention identity scoped to this exact task, Worker run, and revision.
    pub fn request_id(&self) -> String {
        match self.revision.as_deref() {
            Some(rev) if !rev.is_empty() => {
                format!("acceptance:{}:{}:{rev}", self.task_id, self.child_run_id)
            }
            _ => format!("acceptance:{}:{}", self.task_id, self.child_run_id),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptedSummary {
    /// Result version to pass back in `LeadResummarize`.
    pub child_run_id: RunId,
    /// Queued or running re-summarize turn that already covers this result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_run_id: Option<RunId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ShellStreamMessage {
    #[serde(rename_all = "camelCase")]
    Snapshot {
        seq: u64,
        projects: Vec<ProjectShell>,
        threads: Vec<ThreadShell>,
        #[serde(default)]
        topics: Vec<TopicShell>,
        #[serde(default)]
        pending_attention: Vec<PendingAttentionItem>,
    },
    #[serde(rename_all = "camelCase")]
    ProjectUpserted { seq: u64, project: ProjectShell },
    #[serde(rename_all = "camelCase")]
    ProjectRemoved { seq: u64, project_id: ProjectId },
    #[serde(rename_all = "camelCase")]
    ThreadUpserted { seq: u64, thread: ThreadShell },
    #[serde(rename_all = "camelCase")]
    ThreadRemoved { seq: u64, thread_id: ThreadId },
    #[serde(rename_all = "camelCase")]
    TopicUpserted { seq: u64, topic: TopicShell },
    #[serde(rename_all = "camelCase")]
    TopicMemoryCandidateUpdated {
        seq: u64,
        candidate: TopicMemoryCandidate,
    },
    #[serde(rename_all = "camelCase")]
    AttentionUpdated {
        seq: u64,
        items: Vec<PendingAttentionItem>,
    },
    #[serde(rename_all = "camelCase")]
    Synchronized { seq: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPreviewState {
    pub thread_id: ThreadId,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewport_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewport_height: Option<u32>,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ThreadStreamMessage {
    #[serde(rename_all = "camelCase")]
    Snapshot { seq: u64, detail: ThreadDetail },
    #[serde(rename_all = "camelCase")]
    ThreadUpdated { seq: u64, thread: ThreadShell },
    #[serde(rename_all = "camelCase")]
    RunUpdated { seq: u64, run: RunRecord },
    #[serde(rename_all = "camelCase")]
    ItemUpserted { seq: u64, item: TurnItem },
    #[serde(rename_all = "camelCase")]
    TextDelta {
        seq: u64,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        item_id: TurnItemId,
        delta: String,
        is_reasoning: bool,
    },
    #[serde(rename_all = "camelCase")]
    RequestUpdated { seq: u64, request: RuntimeRequest },
    #[serde(rename_all = "camelCase")]
    DelegatedTaskUpdated { seq: u64, task: DelegatedTaskRecord },
    #[serde(rename_all = "camelCase")]
    DelegationContextUpdated {
        seq: u64,
        context: DelegationContextRecord,
    },
    #[serde(rename_all = "camelCase")]
    PreviewStateUpdated {
        seq: u64,
        state: ThreadPreviewState,
    },
    #[serde(rename_all = "camelCase")]
    Synchronized { seq: u64 },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureScratchProjectRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureScratchProjectResponse {
    pub project: ProjectShell,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneProjectRequest {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneProjectResponse {
    pub project: ProjectShell,
    pub path: String,
    pub remote_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectFromThreadRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectFromThreadResponse {
    pub project: ProjectShell,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkThreadRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub up_to_run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_mode: Option<WorkspaceMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkThreadResponse {
    pub thread_id: ThreadId,
    pub thread: ThreadShell,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchHit {
    pub thread_id: ThreadId,
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    pub thread_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<TurnItemId>,
    pub snippet: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchResult {
    pub query: String,
    pub hits: Vec<ThreadSearchHit>,
}
