use std::collections::HashSet;
use std::fmt;
use std::time::Duration;

use cgear_contracts::ids::{RunId, SessionId, ThreadId};
use cgear_contracts::permissions::RuntimeMode;
use serde_json::{Map, Value, json};

use crate::rpc::{CodexRpcConnection, CodexRpcError};

const MAX_REVERT_HISTORY_PAGES: usize = 1024;
const MAX_TURNS_LIST_LIMIT: usize = 100;

#[derive(Debug, Clone, PartialEq)]
pub enum CodexRevertError {
    Unconfirmed(String),
    InvalidRequest(String),
    SessionClosed(String),
    ThreadBusy(String),
    ThreadIdMismatch {
        context: String,
        expected: String,
        actual: String,
    },
    ForeignTurn {
        thread_id: String,
        turn_thread_id: String,
        run_id: String,
    },
    UnknownTargetTurn {
        thread_id: String,
        run_id: String,
    },
    TargetTurnIdMismatch {
        run_id: String,
        expected: String,
        actual: Option<String>,
    },
    MissingNativeTurnIds(String),
    TurnNotFound {
        thread_id: String,
        turn_id: String,
    },
    UnknownKnownTurns {
        thread_id: String,
        requested: Vec<String>,
    },
    InsufficientTurns {
        thread_id: String,
        requested: usize,
        available: usize,
    },
    UnsupportedHistoryMode {
        thread_id: String,
        mode: Option<String>,
    },
    ThreadNotLoaded {
        thread_id: String,
    },
    RepeatedCursor {
        thread_id: String,
    },
    InvalidPayload {
        method: String,
        detail: String,
    },
    Rpc(CodexRpcError),
}

impl fmt::Display for CodexRevertError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unconfirmed(msg) => write!(f, "unconfirmed Codex rewind: {msg}"),
            Self::InvalidRequest(msg) => write!(f, "invalid Codex revert request: {msg}"),
            Self::SessionClosed(msg) => write!(f, "Codex session closed: {msg}"),
            Self::ThreadBusy(msg) => write!(f, "Codex thread is busy: {msg}"),
            Self::ThreadIdMismatch {
                context,
                expected,
                actual,
            } => write!(
                f,
                "Codex {context} mismatch: expected `{expected}`, got `{actual}`"
            ),
            Self::ForeignTurn {
                thread_id,
                turn_thread_id,
                run_id,
            } => write!(
                f,
                "known turn `{run_id}` belongs to thread `{turn_thread_id}`, not `{thread_id}`"
            ),
            Self::UnknownTargetTurn { thread_id, run_id } => write!(
                f,
                "target turn `{run_id}` was not found in known turns for thread `{thread_id}`"
            ),
            Self::TargetTurnIdMismatch {
                run_id,
                expected,
                actual,
            } => write!(
                f,
                "target turn `{run_id}` native turn id mismatch: expected `{expected}`, got `{}`",
                actual.as_deref().unwrap_or("<none>")
            ),
            Self::MissingNativeTurnIds(msg) => write!(f, "missing Codex native turn IDs: {msg}"),
            Self::TurnNotFound { thread_id, turn_id } => {
                write!(f, "Turn {turn_id} is not in Codex thread {thread_id}.")
            }
            Self::UnknownKnownTurns {
                thread_id,
                requested,
            } => write!(
                f,
                "none of the known native turn IDs ({}) exist in Codex thread {thread_id}",
                requested.join(", ")
            ),
            Self::InsufficientTurns {
                thread_id,
                requested,
                available,
            } => write!(
                f,
                "cannot revert {requested} turns from Codex thread {thread_id}: only {available} turns available"
            ),
            Self::UnsupportedHistoryMode { thread_id, mode } => write!(
                f,
                "cannot roll back Codex thread {thread_id}: unsupported historyMode `{}` (requires `paginated`)",
                mode.as_deref().unwrap_or("<missing>")
            ),
            Self::ThreadNotLoaded { thread_id } => {
                write!(
                    f,
                    "Codex thread {thread_id} is not loaded (status=notLoaded)"
                )
            }
            Self::RepeatedCursor { thread_id } => {
                write!(
                    f,
                    "Codex thread {thread_id} history pagination repeated a cursor."
                )
            }
            Self::InvalidPayload { method, detail } => {
                write!(f, "invalid Codex {method} response payload: {detail}")
            }
            Self::Rpc(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for CodexRevertError {}

impl From<CodexRpcError> for CodexRevertError {
    fn from(value: CodexRpcError) -> Self {
        Self::Rpc(value)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexThreadHistoryMode {
    Paginated,
    Legacy,
    Other(String),
}

impl CodexThreadHistoryMode {
    fn from_raw(raw: &str) -> Self {
        match raw {
            "paginated" => Self::Paginated,
            "legacy" => Self::Legacy,
            other => Self::Other(other.to_owned()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::Paginated => "paginated",
            Self::Legacy => "legacy",
            Self::Other(other) => other.as_str(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CodexThreadHistoryMetadata {
    pub thread_id: String,
    pub history_mode: Option<CodexThreadHistoryMode>,
    pub loaded: bool,
    pub status_type: Option<String>,
    pub cwd: Option<String>,
    pub updated_at: Option<Value>,
    pub thread: Value,
}

impl CodexThreadHistoryMetadata {
    pub fn is_active(&self) -> bool {
        self.status_type.as_deref() == Some("active")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexKnownTurnStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Interrupted,
    Cancelled,
}

impl CodexKnownTurnStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Interrupted | Self::Cancelled
        )
    }

    pub fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexKnownTurn {
    pub thread_id: ThreadId,
    pub run_id: RunId,
    pub ordinal: u64,
    pub status: CodexKnownTurnStatus,
    pub native_turn_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexRollbackTarget {
    ThreadStart,
    AfterTurn {
        run_id: RunId,
        expected_native_turn_id: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MissingKnownTurnsPolicy {
    /// Reject when none of the known native turn IDs are found in Codex history.
    #[default]
    Reject,
    /// Mirror upstream retry behavior: if none are found, treat as already reverted via `thread/read`.
    ReadOnlyIfAlreadyReverted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexRollbackThreadInput {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub expected_native_thread_id: String,
    pub target: CodexRollbackTarget,
    pub known_turns: Vec<CodexKnownTurn>,
    pub missing_known_turns_policy: MissingKnownTurnsPolicy,
    pub resume_if_not_loaded: bool,
    pub resume_cwd: Option<String>,
    pub resume_model: Option<String>,
    pub resume_runtime_mode: Option<RuntimeMode>,
    pub resume_developer_instructions: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexRevertStrategy {
    /// Verified no-op (`thread/read` only, no `thread/revert`).
    NoOp,
    /// Reverts every turn newer than `kept_native_turn_id` (retry-safe).
    AfterTurn {
        kept_native_turn_id: String,
        expected_reverted_turns: usize,
    },
    /// Reverts from the oldest recorded native turn still present in Codex history.
    FromKnownTurns {
        native_turn_ids: Vec<String>,
        missing_policy: MissingKnownTurnsPolicy,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexRollbackPlan {
    pub kept_native_turn_id: Option<String>,
    pub resolved_rollback_turn_count: usize,
    pub strategy: CodexRevertStrategy,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CodexRevertResult {
    pub native_thread_id: String,
    pub reverted: bool,
    pub before_turn_id: Option<String>,
    pub reverted_turn_count: usize,
    pub matched_known_turn_ids: Vec<String>,
    pub missing_known_turn_ids: Vec<String>,
    pub updated_at: Option<Value>,
    pub turns_backwards_cursor: Option<String>,
    pub items_backwards_cursor: Option<String>,
    pub thread: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CodexRollbackThreadOutput {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub native_thread_id: String,
    pub kept_native_turn_id: Option<String>,
    pub before_turn_id: Option<String>,
    pub resolved_rollback_turn_count: usize,
    pub reverted_turn_count: usize,
    pub matched_known_turn_ids: Vec<String>,
    pub missing_known_turn_ids: Vec<String>,
    pub reverted: bool,
    pub resumed_before_revert: bool,
    pub updated_at: Option<Value>,
    pub turns_backwards_cursor: Option<String>,
    pub items_backwards_cursor: Option<String>,
    pub thread: Value,
}

fn non_empty_str<'a>(value: Option<&'a Value>) -> Option<&'a str> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
}

fn validate_non_empty_id(value: &str, label: &str) -> Result<String, CodexRevertError> {
    if value.trim().is_empty() {
        return Err(CodexRevertError::InvalidRequest(format!(
            "{label} must not be empty"
        )));
    }
    Ok(value.to_owned())
}

fn parse_optional_cursor(
    obj: &Map<String, Value>,
    field: &str,
    method: &str,
) -> Result<Option<String>, CodexRevertError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if !s.is_empty() => Ok(Some(s.clone())),
        Some(Value::String(_)) => Err(CodexRevertError::InvalidPayload {
            method: method.to_owned(),
            detail: format!("`{field}` must not be an empty string"),
        }),
        Some(_) => Err(CodexRevertError::InvalidPayload {
            method: method.to_owned(),
            detail: format!("`{field}` must be a string or null"),
        }),
    }
}

fn parse_thread_response(
    response: &Value,
    method: &str,
    expected_thread_id: &str,
    require_empty_turns: bool,
) -> Result<(Value, Option<Value>, Option<String>, Option<String>), CodexRevertError> {
    let obj = response
        .as_object()
        .ok_or_else(|| CodexRevertError::InvalidPayload {
            method: method.to_owned(),
            detail: "expected JSON object".to_owned(),
        })?;
    let thread = obj.get("thread").filter(|v| v.is_object()).ok_or_else(|| {
        CodexRevertError::InvalidPayload {
            method: method.to_owned(),
            detail: "missing `thread` object".to_owned(),
        }
    })?;
    let thread_obj = thread.as_object().expect("checked is_object");
    let actual_id =
        non_empty_str(thread_obj.get("id")).ok_or_else(|| CodexRevertError::InvalidPayload {
            method: method.to_owned(),
            detail: "missing non-empty `thread.id`".to_owned(),
        })?;
    if actual_id != expected_thread_id {
        return Err(CodexRevertError::ThreadIdMismatch {
            context: format!("{method} response thread.id"),
            expected: expected_thread_id.to_owned(),
            actual: actual_id.to_owned(),
        });
    }
    if require_empty_turns {
        match thread_obj.get("turns") {
            None | Some(Value::Null) => {}
            Some(Value::Array(turns)) if turns.is_empty() => {}
            Some(Value::Array(turns)) => {
                return Err(CodexRevertError::InvalidPayload {
                    method: method.to_owned(),
                    detail: format!(
                        "expected empty `thread.turns` after revert, got {} entries",
                        turns.len()
                    ),
                });
            }
            Some(_) => {
                return Err(CodexRevertError::InvalidPayload {
                    method: method.to_owned(),
                    detail: "`thread.turns` must be an array or null".to_owned(),
                });
            }
        }
    }
    let updated_at = thread_obj.get("updatedAt").cloned();
    let turns_backwards_cursor = parse_optional_cursor(obj, "turnsBackwardsCursor", method)?;
    let items_backwards_cursor = parse_optional_cursor(obj, "itemsBackwardsCursor", method)?;
    Ok((
        thread.clone(),
        updated_at,
        turns_backwards_cursor,
        items_backwards_cursor,
    ))
}

fn parse_thread_history_metadata_value(
    response: &Value,
    method: &str,
    expected_thread_id: &str,
) -> Result<CodexThreadHistoryMetadata, CodexRevertError> {
    let (thread, updated_at, _, _) =
        parse_thread_response(response, method, expected_thread_id, false)?;
    let thread_obj = thread.as_object().expect("validated thread object");

    let history_mode = match thread_obj.get("historyMode") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => Some(CodexThreadHistoryMode::from_raw(raw)),
        Some(_) => {
            return Err(CodexRevertError::InvalidPayload {
                method: method.to_owned(),
                detail: "`thread.historyMode` must be a string".to_owned(),
            });
        }
    };

    let status_type = match thread_obj.get("status") {
        None | Some(Value::Null) => None,
        Some(Value::Object(status_obj)) => match status_obj.get("type") {
            Some(Value::String(raw)) if !raw.is_empty() => Some(raw.clone()),
            _ => {
                return Err(CodexRevertError::InvalidPayload {
                    method: method.to_owned(),
                    detail: "`thread.status.type` must be a non-empty string".to_owned(),
                });
            }
        },
        Some(_) => {
            return Err(CodexRevertError::InvalidPayload {
                method: method.to_owned(),
                detail: "`thread.status` must be an object".to_owned(),
            });
        }
    };

    let cwd = match thread_obj.get("cwd") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            return Err(CodexRevertError::InvalidPayload {
                method: method.to_owned(),
                detail: "`thread.cwd` must be a string".to_owned(),
            });
        }
    };

    let loaded = status_type.as_deref() != Some("notLoaded");
    Ok(CodexThreadHistoryMetadata {
        thread_id: expected_thread_id.to_owned(),
        history_mode,
        loaded,
        status_type,
        cwd,
        updated_at,
        thread,
    })
}

fn parse_turns_list_page(
    response: &Value,
) -> Result<(Vec<String>, Option<String>), CodexRevertError> {
    let method = "thread/turns/list";
    let obj = response
        .as_object()
        .ok_or_else(|| CodexRevertError::InvalidPayload {
            method: method.to_owned(),
            detail: "expected JSON object".to_owned(),
        })?;
    let data = obj.get("data").and_then(Value::as_array).ok_or_else(|| {
        CodexRevertError::InvalidPayload {
            method: method.to_owned(),
            detail: "missing `data` array".to_owned(),
        }
    })?;
    let mut turn_ids = Vec::with_capacity(data.len());
    for (idx, item) in data.iter().enumerate() {
        let turn_obj = item
            .as_object()
            .ok_or_else(|| CodexRevertError::InvalidPayload {
                method: method.to_owned(),
                detail: format!("`data[{idx}]` must be an object"),
            })?;
        let id =
            non_empty_str(turn_obj.get("id")).ok_or_else(|| CodexRevertError::InvalidPayload {
                method: method.to_owned(),
                detail: format!("`data[{idx}].id` must be a non-empty string"),
            })?;
        turn_ids.push(id.to_owned());
    }
    let next_cursor = parse_optional_cursor(obj, "nextCursor", method)?;
    Ok((turn_ids, next_cursor))
}

async fn read_thread_no_op_result(
    conn: &CodexRpcConnection,
    thread_id: &str,
    timeout: Duration,
    matched_known_turn_ids: Vec<String>,
    missing_known_turn_ids: Vec<String>,
) -> Result<CodexRevertResult, CodexRevertError> {
    let response = conn
        .request_with_timeout(
            "thread/read",
            json!({ "threadId": thread_id, "includeTurns": false }),
            timeout,
        )
        .await?;
    let meta = parse_thread_history_metadata_value(&response, "thread/read", thread_id)?;
    if meta.is_active() {
        return Err(CodexRevertError::ThreadBusy(format!(
            "Codex thread {thread_id} is active"
        )));
    }
    Ok(CodexRevertResult {
        native_thread_id: meta.thread_id,
        reverted: false,
        before_turn_id: None,
        reverted_turn_count: 0,
        matched_known_turn_ids,
        missing_known_turn_ids,
        updated_at: meta.updated_at,
        turns_backwards_cursor: None,
        items_backwards_cursor: None,
        thread: meta.thread,
    })
}

async fn execute_thread_revert(
    conn: &CodexRpcConnection,
    thread_id: &str,
    before_turn_id: &str,
    reverted_turn_count: usize,
    matched_known_turn_ids: Vec<String>,
    missing_known_turn_ids: Vec<String>,
    timeout: Duration,
) -> Result<CodexRevertResult, CodexRevertError> {
    let response = conn
        .request_with_timeout(
            "thread/revert",
            json!({
                "threadId": thread_id,
                "beforeTurnId": before_turn_id,
            }),
            timeout,
        )
        .await?;
    let (thread, updated_at, turns_backwards_cursor, items_backwards_cursor) =
        parse_thread_response(&response, "thread/revert", thread_id, true)?;
    Ok(CodexRevertResult {
        native_thread_id: thread_id.to_owned(),
        reverted: true,
        before_turn_id: Some(before_turn_id.to_owned()),
        reverted_turn_count,
        matched_known_turn_ids,
        missing_known_turn_ids,
        updated_at,
        turns_backwards_cursor,
        items_backwards_cursor,
        thread,
    })
}

/// Validates caller-supplied known turns and computes the exact Codex revert strategy.
pub fn resolve_codex_rollback_plan(
    input: &CodexRollbackThreadInput,
) -> Result<CodexRollbackPlan, CodexRevertError> {
    validate_non_empty_id(
        &input.expected_native_thread_id,
        "expected_native_thread_id",
    )?;

    let mut seen_run_ids = HashSet::new();
    let mut seen_ordinals = HashSet::new();
    let mut seen_native_ids = HashSet::new();
    for turn in &input.known_turns {
        if turn.thread_id != input.thread_id {
            return Err(CodexRevertError::ForeignTurn {
                thread_id: input.thread_id.to_string(),
                turn_thread_id: turn.thread_id.to_string(),
                run_id: turn.run_id.to_string(),
            });
        }
        if !seen_run_ids.insert(&turn.run_id) {
            return Err(CodexRevertError::InvalidRequest(format!(
                "duplicate known run_id `{}`",
                turn.run_id
            )));
        }
        if !seen_ordinals.insert(turn.ordinal) {
            return Err(CodexRevertError::InvalidRequest(format!(
                "duplicate known turn ordinal {}",
                turn.ordinal
            )));
        }
        if let Some(native_id) = turn.native_turn_id.as_deref() {
            let trimmed = native_id.trim();
            if trimmed.is_empty() {
                return Err(CodexRevertError::InvalidRequest(format!(
                    "known turn `{}` has an empty native_turn_id",
                    turn.run_id
                )));
            }
            if !seen_native_ids.insert(trimmed) {
                return Err(CodexRevertError::InvalidRequest(format!(
                    "duplicate known native_turn_id `{trimmed}`"
                )));
            }
        }
    }

    let mut ordered: Vec<&CodexKnownTurn> = input.known_turns.iter().collect();
    ordered.sort_by_key(|turn| turn.ordinal);

    let (kept_native_turn_id, turns_after): (Option<String>, Vec<&CodexKnownTurn>) =
        match &input.target {
            CodexRollbackTarget::ThreadStart => (None, ordered),
            CodexRollbackTarget::AfterTurn {
                run_id,
                expected_native_turn_id,
            } => {
                let boundary = ordered
                    .iter()
                    .copied()
                    .find(|turn| turn.run_id == *run_id)
                    .ok_or_else(|| CodexRevertError::UnknownTargetTurn {
                        thread_id: input.thread_id.to_string(),
                        run_id: run_id.to_string(),
                    })?;
                if let Some(expected) = expected_native_turn_id {
                    validate_non_empty_id(expected, "expected_native_turn_id")?;
                    if boundary.native_turn_id.as_deref() != Some(expected.as_str()) {
                        return Err(CodexRevertError::TargetTurnIdMismatch {
                            run_id: run_id.to_string(),
                            expected: expected.clone(),
                            actual: boundary.native_turn_id.clone(),
                        });
                    }
                }
                if boundary.status.is_active() {
                    return Err(CodexRevertError::ThreadBusy(format!(
                        "target turn `{run_id}` is still active"
                    )));
                }
                let after = ordered
                    .into_iter()
                    .filter(|turn| turn.ordinal > boundary.ordinal)
                    .collect();
                (boundary.native_turn_id.clone(), after)
            }
        };

    if let Some(active_after) = turns_after.iter().find(|turn| turn.status.is_active()) {
        return Err(CodexRevertError::ThreadBusy(format!(
            "turn `{}` after rollback target is still active",
            active_after.run_id
        )));
    }

    let terminal_after: Vec<&CodexKnownTurn> = turns_after
        .into_iter()
        .filter(|turn| turn.status.is_terminal())
        .collect();
    if terminal_after.is_empty() {
        return Ok(CodexRollbackPlan {
            kept_native_turn_id,
            resolved_rollback_turn_count: 0,
            strategy: CodexRevertStrategy::NoOp,
        });
    }

    let native_turn_ids: Vec<String> = terminal_after
        .iter()
        .filter_map(|turn| turn.native_turn_id.clone())
        .collect();
    if kept_native_turn_id.is_none() && native_turn_ids.is_empty() {
        return Err(CodexRevertError::MissingNativeTurnIds(format!(
            "cannot roll back Codex thread {}: no recorded native turn IDs are available for the {} turn(s) being removed",
            input.expected_native_thread_id,
            terminal_after.len()
        )));
    }

    let resolved_rollback_turn_count = native_turn_ids.len();
    let strategy = match kept_native_turn_id.clone() {
        Some(kept_id) => CodexRevertStrategy::AfterTurn {
            kept_native_turn_id: kept_id,
            expected_reverted_turns: resolved_rollback_turn_count,
        },
        None => CodexRevertStrategy::FromKnownTurns {
            native_turn_ids,
            missing_policy: input.missing_known_turns_policy,
        },
    };

    Ok(CodexRollbackPlan {
        kept_native_turn_id,
        resolved_rollback_turn_count,
        strategy,
    })
}

/// Reads `thread/read` metadata (without turns) and validates returned `thread.id`.
pub async fn read_thread_history_metadata(
    conn: &CodexRpcConnection,
    expected_thread_id: &str,
    timeout: Duration,
) -> Result<CodexThreadHistoryMetadata, CodexRevertError> {
    let thread_id = validate_non_empty_id(expected_thread_id, "thread_id")?;
    let response = conn
        .request_with_timeout(
            "thread/read",
            json!({ "threadId": thread_id, "includeTurns": false }),
            timeout,
        )
        .await?;
    parse_thread_history_metadata_value(&response, "thread/read", &thread_id)
}

/// Resumes a `notLoaded` thread with `excludeTurns: true` and strictly verifies the returned ID.
pub(crate) async fn resume_thread_for_revert(
    conn: &CodexRpcConnection,
    expected_thread_id: &str,
    cwd: Option<&str>,
    model: Option<&str>,
    approval_policy: Option<&str>,
    sandbox: Option<&str>,
    developer_instructions: Option<&str>,
    timeout: Duration,
) -> Result<CodexThreadHistoryMetadata, CodexRevertError> {
    let thread_id = validate_non_empty_id(expected_thread_id, "thread_id")?;
    let mut params = Map::new();
    params.insert("threadId".to_owned(), json!(thread_id));
    params.insert("excludeTurns".to_owned(), json!(true));
    if let Some(cwd) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        params.insert("cwd".to_owned(), json!(cwd));
    }
    if let Some(model) = model.map(str::trim).filter(|s| !s.is_empty()) {
        params.insert("model".to_owned(), json!(model));
    }
    if let Some(approval_policy) = approval_policy {
        params.insert("approvalPolicy".to_owned(), json!(approval_policy));
    }
    if let Some(sandbox) = sandbox {
        params.insert("sandbox".to_owned(), json!(sandbox));
    }
    if let Some(instructions) = developer_instructions
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        params.insert("developerInstructions".to_owned(), json!(instructions));
    }
    let response = conn
        .request_with_timeout("thread/resume", Value::Object(params), timeout)
        .await?;
    parse_thread_history_metadata_value(&response, "thread/resume", &thread_id)
}

/// Reverts `num_turns` newest turns by scanning `thread/turns/list` (newest-first).
///
/// Rejects explicitly when fewer than `num_turns` exist instead of reverting a smaller prefix.
pub async fn revert_codex_thread(
    conn: &CodexRpcConnection,
    thread_id: &str,
    num_turns: usize,
    timeout: Duration,
) -> Result<CodexRevertResult, CodexRevertError> {
    let thread_id = validate_non_empty_id(thread_id, "thread_id")?;
    if num_turns == 0 {
        return read_thread_no_op_result(conn, &thread_id, timeout, Vec::new(), Vec::new()).await;
    }

    let mut remaining = num_turns;
    let mut seen_count = 0usize;
    let mut before_turn_id: Option<String> = None;
    let mut cursor: Option<String> = None;
    let mut visited_cursors = HashSet::new();
    let mut seen_turn_ids = HashSet::new();

    let mut pages = 0usize;
    while remaining > 0 {
        if pages >= MAX_REVERT_HISTORY_PAGES {
            return Err(CodexRevertError::InvalidPayload {
                method: "thread/turns/list".to_owned(),
                detail: format!("exceeded max pagination depth ({MAX_REVERT_HISTORY_PAGES})"),
            });
        }
        if !visited_cursors.insert(cursor.clone()) {
            return Err(CodexRevertError::RepeatedCursor { thread_id });
        }
        pages += 1;
        let limit = remaining.min(MAX_TURNS_LIST_LIMIT);
        let response = conn
            .request_with_timeout(
                "thread/turns/list",
                json!({
                    "threadId": thread_id,
                    "cursor": cursor,
                    "limit": limit,
                    "sortDirection": "desc",
                    "itemsView": "summary",
                }),
                timeout,
            )
            .await?;
        let (turn_ids, next_cursor) = parse_turns_list_page(&response)?;
        for turn_id in turn_ids {
            if !seen_turn_ids.insert(turn_id.clone()) {
                return Err(CodexRevertError::InvalidPayload {
                    method: "thread/turns/list".to_owned(),
                    detail: format!("duplicate turn id `{turn_id}` in pagination"),
                });
            }
            before_turn_id = Some(turn_id);
            seen_count += 1;
            remaining -= 1;
            if remaining == 0 {
                break;
            }
        }
        cursor = next_cursor;
        if cursor.is_none() {
            break;
        }
    }

    if remaining > 0 {
        return Err(CodexRevertError::InsufficientTurns {
            thread_id,
            requested: num_turns,
            available: seen_count,
        });
    }

    let boundary = before_turn_id.ok_or_else(|| CodexRevertError::InsufficientTurns {
        thread_id: thread_id.clone(),
        requested: num_turns,
        available: 0,
    })?;
    execute_thread_revert(
        conn,
        &thread_id,
        &boundary,
        num_turns,
        Vec::new(),
        Vec::new(),
        timeout,
    )
    .await
}

/// Reverts every turn newer than `kept_turn_id` in the live thread.
///
/// Matches upstream `revertCodexThreadAfterTurn`: `expected_reverted_turns` is a page-size hint;
/// if `kept_turn_id` is already the newest turn, performs a validated `thread/read` no-op.
/// If `kept_turn_id` is not present in Codex's history, rejects without calling `thread/revert`.
pub async fn revert_codex_thread_after_turn(
    conn: &CodexRpcConnection,
    thread_id: &str,
    kept_turn_id: &str,
    expected_reverted_turns: usize,
    timeout: Duration,
) -> Result<CodexRevertResult, CodexRevertError> {
    revert_checked_suffix(
        conn,
        thread_id,
        kept_turn_id,
        expected_reverted_turns,
        timeout,
        None,
    )
    .await
}

pub(crate) async fn revert_checked_suffix(
    conn: &CodexRpcConnection,
    thread_id: &str,
    kept_turn_id: &str,
    expected_reverted_turns: usize,
    timeout: Duration,
    expected_newest_first: Option<(&[String], bool)>,
) -> Result<CodexRevertResult, CodexRevertError> {
    let thread_id = validate_non_empty_id(thread_id, "thread_id")?;
    let kept_turn_id = validate_non_empty_id(kept_turn_id, "kept_turn_id")?;
    let limit = expected_reverted_turns
        .saturating_add(1)
        .clamp(1, MAX_TURNS_LIST_LIMIT);

    let mut oldest_reverted_turn_id: Option<String> = None;
    let mut reverted_count = 0usize;
    let mut cursor: Option<String> = None;
    let mut visited_cursors = HashSet::new();
    let mut seen_turn_ids = HashSet::new();

    let mut pages = 0usize;
    loop {
        if pages >= MAX_REVERT_HISTORY_PAGES {
            return Err(CodexRevertError::InvalidPayload {
                method: "thread/turns/list".to_owned(),
                detail: format!("exceeded max pagination depth ({MAX_REVERT_HISTORY_PAGES})"),
            });
        }
        if !visited_cursors.insert(cursor.clone()) {
            return Err(CodexRevertError::RepeatedCursor { thread_id });
        }
        pages += 1;
        let response = conn
            .request_with_timeout(
                "thread/turns/list",
                json!({
                    "threadId": thread_id,
                    "cursor": cursor,
                    "limit": limit,
                    "sortDirection": "desc",
                    "itemsView": "summary",
                }),
                timeout,
            )
            .await?;
        let (turn_ids, next_cursor) = parse_turns_list_page(&response)?;
        for turn_id in turn_ids {
            if !seen_turn_ids.insert(turn_id.clone()) {
                return Err(CodexRevertError::InvalidPayload {
                    method: "thread/turns/list".to_owned(),
                    detail: format!("duplicate turn id `{turn_id}` in pagination"),
                });
            }
            // The integrated checkpoint path may only remove the exact recorded
            // suffix. A previous attempt can already have reached the boundary.
            if let Some((expected, retry)) = expected_newest_first {
                let matches = if turn_id == kept_turn_id {
                    (retry && reverted_count == 0) || reverted_count == expected.len()
                } else {
                    expected.get(reverted_count) == Some(&turn_id)
                };
                if !matches {
                    return Err(CodexRevertError::InvalidRequest(
                        "Codex history diverged from the recorded checkpoint turns".into(),
                    ));
                }
            }
            if turn_id == kept_turn_id {
                return match oldest_reverted_turn_id {
                    None => {
                        read_thread_no_op_result(conn, &thread_id, timeout, Vec::new(), Vec::new())
                            .await
                    }
                    Some(boundary) => execute_thread_revert(
                        conn,
                        &thread_id,
                        &boundary,
                        reverted_count,
                        Vec::new(),
                        Vec::new(),
                        timeout,
                    )
                    .await
                    .map_err(|err| {
                        if expected_newest_first.is_some() {
                            CodexRevertError::Unconfirmed(err.to_string())
                        } else {
                            err
                        }
                    }),
                };
            }
            oldest_reverted_turn_id = Some(turn_id);
            reverted_count += 1;
        }
        cursor = next_cursor;
        if cursor.is_none() {
            return Err(CodexRevertError::TurnNotFound {
                thread_id,
                turn_id: kept_turn_id,
            });
        }
    }
}

/// Rewinds from the oldest recorded native turn still present in Codex's history.
///
/// Rejects empty `native_turn_ids`. When none of the supplied IDs appear in history, either
/// rejects (`MissingKnownTurnsPolicy::Reject`) or performs a validated `thread/read` no-op
/// (`MissingKnownTurnsPolicy::ReadOnlyIfAlreadyReverted`).
pub async fn revert_codex_thread_from_known_turns(
    conn: &CodexRpcConnection,
    thread_id: &str,
    native_turn_ids: &[String],
    missing_policy: MissingKnownTurnsPolicy,
    timeout: Duration,
) -> Result<CodexRevertResult, CodexRevertError> {
    let thread_id = validate_non_empty_id(thread_id, "thread_id")?;
    if native_turn_ids.is_empty() {
        return Err(CodexRevertError::InvalidRequest(
            "native_turn_ids must not be empty".to_owned(),
        ));
    }
    let mut remaining = HashSet::new();
    let mut requested_unique = Vec::new();
    for id in native_turn_ids {
        let valid = validate_non_empty_id(id, "native_turn_id")?;
        if remaining.insert(valid.clone()) {
            requested_unique.push(valid);
        }
    }

    let mut before_turn_id: Option<String> = None;
    let mut before_turn_seen_index: Option<usize> = None;
    let mut seen_count = 0usize;
    let mut matched_known = Vec::new();
    let mut cursor: Option<String> = None;
    let mut visited_cursors = HashSet::new();
    let mut seen_turn_ids = HashSet::new();

    let mut pages = 0usize;
    while !remaining.is_empty() {
        if pages >= MAX_REVERT_HISTORY_PAGES {
            return Err(CodexRevertError::InvalidPayload {
                method: "thread/turns/list".to_owned(),
                detail: format!("exceeded max pagination depth ({MAX_REVERT_HISTORY_PAGES})"),
            });
        }
        if !visited_cursors.insert(cursor.clone()) {
            return Err(CodexRevertError::RepeatedCursor { thread_id });
        }
        pages += 1;
        let response = conn
            .request_with_timeout(
                "thread/turns/list",
                json!({
                    "threadId": thread_id,
                    "cursor": cursor,
                    "limit": MAX_TURNS_LIST_LIMIT,
                    "sortDirection": "desc",
                    "itemsView": "summary",
                }),
                timeout,
            )
            .await?;
        let (turn_ids, next_cursor) = parse_turns_list_page(&response)?;
        for turn_id in turn_ids {
            if !seen_turn_ids.insert(turn_id.clone()) {
                return Err(CodexRevertError::InvalidPayload {
                    method: "thread/turns/list".to_owned(),
                    detail: format!("duplicate turn id `{turn_id}` in pagination"),
                });
            }
            seen_count += 1;
            if remaining.remove(&turn_id) {
                matched_known.push(turn_id.clone());
                before_turn_id = Some(turn_id);
                before_turn_seen_index = Some(seen_count);
            }
        }
        cursor = next_cursor;
        if cursor.is_none() {
            break;
        }
    }

    let missing_known: Vec<String> = requested_unique
        .iter()
        .filter(|id| remaining.contains(id.as_str()))
        .cloned()
        .collect();

    match before_turn_id {
        None => match missing_policy {
            MissingKnownTurnsPolicy::Reject => Err(CodexRevertError::UnknownKnownTurns {
                thread_id,
                requested: requested_unique,
            }),
            MissingKnownTurnsPolicy::ReadOnlyIfAlreadyReverted => {
                read_thread_no_op_result(conn, &thread_id, timeout, matched_known, missing_known)
                    .await
            }
        },
        Some(boundary) => {
            let reverted_count = before_turn_seen_index.unwrap_or(matched_known.len());
            execute_thread_revert(
                conn,
                &thread_id,
                &boundary,
                reverted_count,
                matched_known,
                missing_known,
                timeout,
            )
            .await
        }
    }
}
