//! Pure synchronous single-lock state machine for an ACP session.
//!
//! This module contains no `async`, no I/O, and no RPC calls. All per-session mutable state
//! lives inside [`SessionState`], protected by a single `std::sync::Mutex` owned by the
//! session handle so locks are never held across `.await`.

use std::collections::{HashMap, HashSet};

use cgear_contracts::adapter::{
    LeadGatingPolicy, ProviderAdapterError, ProviderEvent, SessionActivityState,
};
use cgear_contracts::ids::{IsoDateTime, RequestId, RunId, SessionId, ThreadId, TurnItemId};
use cgear_contracts::orchestration::{
    ApprovalDecision, RuntimeRequestKind, TokenUsage, ToolCallStatus,
};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::{ModelSelection, ProviderOptionValue};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::attachments::AcpPromptCapabilities;
use crate::capabilities::{LodyCapabilities, LodySteeringCapability};
use crate::protocol::{
    ACP_DEFAULT_MODEL, PermissionDisposition, find_mode_config_option_id,
    find_model_config_option_id, find_thinking_config_option, flatten_select_option_values,
    option_id_for_kind, parse_usage, permission_disposition, permission_response_for_decision,
};
use cgear_acp_rpc::{json_i32, json_str};

pub(crate) struct OpenToolCall {
    pub item_id: TurnItemId,
    pub kind: String,
    pub output: Option<Value>,
    pub exit_code: Option<i32>,
}

pub(crate) struct PendingPermissionRequest {
    pub native_id: Value,
    pub options: Vec<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StreamKind {
    Message,
    Reasoning,
}

pub(crate) struct ActiveTurn {
    pub thread_id: ThreadId,
    pub run_id: RunId,
    pub native_turn_id: Option<String>,
    pub interrupted: bool,
    pub in_flight_prompts: usize,
    pub pending_failure: Option<(String, Option<String>)>,
    pub current_stream: Option<(StreamKind, TurnItemId)>,
    pub plan_item_id: Option<TurnItemId>,
    pub open_tools: HashMap<String, OpenToolCall>,
    pub emitted_compaction_ids: HashSet<String>,
    pub pending_steer_acks: HashMap<String, oneshot::Sender<()>>,
    pub usage: Option<TokenUsage>,
    pub prompt_usage: Option<TokenUsage>,
}

impl ActiveTurn {
    fn new(thread_id: ThreadId, run_id: RunId) -> Self {
        Self {
            thread_id,
            run_id,
            native_turn_id: None,
            interrupted: false,
            in_flight_prompts: 1,
            pending_failure: None,
            current_stream: None,
            plan_item_id: None,
            open_tools: HashMap::new(),
            emitted_compaction_ids: HashSet::new(),
            pending_steer_acks: HashMap::new(),
            usage: None,
            prompt_usage: None,
        }
    }

    fn stream_item_id(&mut self, kind: StreamKind) -> TurnItemId {
        if let Some((current, id)) = &self.current_stream
            && *current == kind
        {
            return id.clone();
        }
        let id = TurnItemId::generate();
        self.current_stream = Some((kind, id.clone()));
        id
    }

    fn break_stream(&mut self) {
        self.current_stream = None;
    }
}

/// Explicit turn lifecycle state so idle sessions cannot carry active-turn fields.
pub(crate) enum TurnPhase {
    Idle,
    Starting {
        run_id: RunId,
        interrupted: bool,
        prev_interaction_mode: InteractionMode,
    },
    Active(ActiveTurn),
}

pub(crate) enum PromoteOutcome {
    Started {
        native_session_id: String,
        pending_instructions: Option<String>,
    },
    Cancelled {
        settled: SettledTurn,
    },
}

pub(crate) struct SettledTurn {
    pub events: Vec<ProviderEvent>,
    pub cancel_ids: Vec<Value>,
}

pub(crate) struct InterruptPlan {
    pub native_session_id: String,
    pub cancel_ids: Vec<Value>,
}

pub(crate) enum PermissionDecision {
    Respond { native_id: Value, body: Value },
    Emit(ProviderEvent),
}

pub(crate) enum PromptOutcome {
    Ok(Value),
    Err {
        message: String,
        code: Option<String>,
    },
}

pub(crate) struct ModeApplyPlan {
    pub native_session_id: String,
    pub target_mode: String,
    pub config_option_id: Option<String>,
}

pub(crate) struct ModelApplyPlan {
    pub native_session_id: String,
    pub model_config_id: Option<String>,
    pub target_model: Option<String>,
}

pub(crate) struct ThinkingApplyPlan {
    pub native_session_id: String,
    pub config_option_id: String,
    pub target_level: String,
}

pub(crate) struct SessionStateInit {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub native_session_id: String,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub lead_gating: Option<LeadGatingPolicy>,
    pub available_modes: Vec<String>,
    pub current_mode: Option<String>,
    pub config_options: Vec<Value>,
    pub initial_model_id: Option<String>,
    pub pending_developer_instructions: Option<String>,
    pub prompt_capabilities: AcpPromptCapabilities,
    pub lody: LodyCapabilities,
}

/// Single cohesive container for all mutable state belonging to an open ACP session.
pub(crate) struct SessionState {
    session_id: SessionId,
    thread_id: ThreadId,
    native_session_id: String,
    runtime_mode: RuntimeMode,
    interaction_mode: InteractionMode,
    lead_gating: Option<LeadGatingPolicy>,
    available_modes: Vec<String>,
    current_mode: Option<String>,
    config_options: Vec<Value>,
    initial_model_id: Option<String>,
    applied_model: Option<String>,
    applied_thought_level: Option<String>,
    pending_developer_instructions: Option<String>,
    prompt_capabilities: AcpPromptCapabilities,
    lody: LodyCapabilities,
    turn_phase: TurnPhase,
    pending_requests: HashMap<RequestId, PendingPermissionRequest>,
    closed_emitted: bool,
}

impl SessionState {
    pub(crate) fn new(init: SessionStateInit) -> Self {
        Self {
            session_id: init.session_id,
            thread_id: init.thread_id,
            native_session_id: init.native_session_id,
            runtime_mode: init.runtime_mode,
            interaction_mode: init.interaction_mode,
            lead_gating: init.lead_gating,
            available_modes: init.available_modes,
            current_mode: init.current_mode,
            config_options: init.config_options,
            applied_model: init.initial_model_id.clone(),
            initial_model_id: init.initial_model_id,
            applied_thought_level: None,
            pending_developer_instructions: init.pending_developer_instructions,
            prompt_capabilities: init.prompt_capabilities,
            lody: init.lody,
            turn_phase: TurnPhase::Idle,
            pending_requests: HashMap::new(),
            closed_emitted: false,
        }
    }

    pub(crate) fn session_id(&self) -> &SessionId {
        &self.session_id
    }

    pub(crate) fn thread_id(&self) -> &ThreadId {
        &self.thread_id
    }

    pub(crate) fn native_session_id(&self) -> &str {
        &self.native_session_id
    }

    pub(crate) fn lody(&self) -> LodyCapabilities {
        self.lody
    }

    pub(crate) fn active_run_id(&self) -> Option<RunId> {
        match &self.turn_phase {
            TurnPhase::Active(turn) => Some(turn.run_id.clone()),
            TurnPhase::Starting { run_id, .. } => Some(run_id.clone()),
            TurnPhase::Idle => None,
        }
    }

    pub(crate) fn is_turn_active(&self) -> bool {
        matches!(self.turn_phase, TurnPhase::Active(_))
    }

    pub(crate) fn ensure_idle(&self) -> Result<(), ProviderAdapterError> {
        if !matches!(self.turn_phase, TurnPhase::Idle) {
            Err(ProviderAdapterError::TurnStartFailed(
                "a turn is already active on this ACP session".into(),
            ))
        } else {
            Ok(())
        }
    }

    /// Atomically reserves the session before async pre-prompt config RPCs run.
    pub(crate) fn reserve_turn(
        &mut self,
        run_id: RunId,
        interaction_mode: InteractionMode,
    ) -> Result<(), ProviderAdapterError> {
        self.ensure_idle()?;
        let prev_interaction_mode = self.interaction_mode;
        self.interaction_mode = interaction_mode;
        self.turn_phase = TurnPhase::Starting {
            run_id,
            interrupted: false,
            prev_interaction_mode,
        };
        Ok(())
    }

    /// Rolls back a `Starting` reservation on pre-prompt config failure.
    pub(crate) fn rollback_starting_turn(&mut self, run_id: &RunId) {
        if let TurnPhase::Starting {
            run_id: current,
            prev_interaction_mode,
            ..
        } = &self.turn_phase
            && current == run_id
        {
            self.interaction_mode = *prev_interaction_mode;
            self.turn_phase = TurnPhase::Idle;
        }
    }

    pub(crate) fn starting_prompt_inputs(
        &self,
        run_id: &RunId,
    ) -> Result<(AcpPromptCapabilities, Option<String>), ProviderAdapterError> {
        match &self.turn_phase {
            TurnPhase::Starting {
                run_id: current, ..
            } if current == run_id => Ok((
                self.prompt_capabilities,
                self.pending_developer_instructions.clone(),
            )),
            _ => Err(ProviderAdapterError::TurnStartFailed(format!(
                "run `{run_id}` is not reserved on this ACP session"
            ))),
        }
    }

    /// Atomically promotes `Starting` to `Active`, or settles immediately as interrupted if
    /// `interrupt_turn` fired during pre-prompt configuration.
    pub(crate) fn promote_starting_to_active(
        &mut self,
        thread_id: ThreadId,
        run_id: RunId,
    ) -> Result<PromoteOutcome, ProviderAdapterError> {
        let interrupted = match &self.turn_phase {
            TurnPhase::Starting {
                run_id: current,
                interrupted,
                ..
            } if current == &run_id => *interrupted,
            _ => {
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "run `{run_id}` is not reserved on this ACP session"
                )));
            }
        };

        if interrupted {
            self.turn_phase = TurnPhase::Idle;
            let settled = SettledTurn {
                events: vec![ProviderEvent::TurnSettled {
                    thread_id,
                    run_id,
                    native_turn_id: None,
                    summary: Some("Interrupted".to_owned()),
                    usage: None,
                    completed_at: IsoDateTime::now(),
                }],
                cancel_ids: Vec::new(),
            };
            return Ok(PromoteOutcome::Cancelled { settled });
        }

        let prev = self.pending_developer_instructions.take();
        self.turn_phase = TurnPhase::Active(ActiveTurn::new(thread_id, run_id));
        Ok(PromoteOutcome::Started {
            native_session_id: self.native_session_id.clone(),
            pending_instructions: prev,
        })
    }

    #[cfg(test)]
    pub(crate) fn prompt_inputs_preview(
        &self,
    ) -> Result<(AcpPromptCapabilities, Option<String>), ProviderAdapterError> {
        self.ensure_idle()?;
        Ok((
            self.prompt_capabilities,
            self.pending_developer_instructions.clone(),
        ))
    }

    /// Atomically transitions from `Idle` to `Active` and consumes pending developer instructions.
    #[cfg(test)]
    pub(crate) fn begin_turn(
        &mut self,
        thread_id: ThreadId,
        run_id: RunId,
    ) -> Result<(String, Option<String>), ProviderAdapterError> {
        self.ensure_idle()?;
        let prev = self.pending_developer_instructions.take();
        self.turn_phase = TurnPhase::Active(ActiveTurn::new(thread_id, run_id));
        Ok((self.native_session_id.clone(), prev))
    }

    /// Rolls back a failed `session/prompt` send for the matching `run_id`.
    pub(crate) fn rollback_begin_turn(
        &mut self,
        run_id: &RunId,
        restored_instructions: Option<String>,
    ) {
        if matches!(&self.turn_phase, TurnPhase::Active(turn) if &turn.run_id == run_id) {
            self.turn_phase = TurnPhase::Idle;
        }
        self.pending_developer_instructions = restored_instructions;
    }

    /// Validates that `run_id` is the active, non-interrupted turn and returns steering metadata.
    pub(crate) fn validate_steer_target(
        &self,
        run_id: &RunId,
    ) -> Result<(String, Option<LodySteeringCapability>), ProviderAdapterError> {
        let _ = self.active_turn_for_steer(run_id)?;
        Ok((self.native_session_id.clone(), self.lody.steering))
    }

    /// Atomically increments `in_flight_prompts` for an overlapping `prompt` steering request
    /// and optionally registers a `_lody/session/steer_applied` waiter.
    pub(crate) fn begin_prompt_steer_with_waiter(
        &mut self,
        run_id: &RunId,
        steer_id: String,
        ack_tx: oneshot::Sender<()>,
    ) -> Result<(), ProviderAdapterError> {
        let turn = match &mut self.turn_phase {
            TurnPhase::Idle | TurnPhase::Starting { .. } => {
                return Err(ProviderAdapterError::SteerFailed(
                    "no active ACP turn to steer".into(),
                ));
            }
            TurnPhase::Active(turn) if &turn.run_id != run_id => {
                return Err(ProviderAdapterError::SteerFailed(format!(
                    "run `{run_id}` is not the active turn"
                )));
            }
            TurnPhase::Active(turn) if turn.interrupted => {
                return Err(ProviderAdapterError::SteerFailed(
                    "active ACP turn is already being interrupted".into(),
                ));
            }
            TurnPhase::Active(turn) => turn,
        };
        turn.in_flight_prompts += 1;
        turn.pending_steer_acks.insert(steer_id, ack_tx);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn begin_prompt_steer(&mut self, run_id: &RunId) -> Result<(), ProviderAdapterError> {
        let (tx, _rx) = oneshot::channel();
        self.begin_prompt_steer_with_waiter(run_id, format!("test-steer-{}", run_id), tx)
    }

    pub(crate) fn register_steer_waiter(&mut self, steer_id: String, ack_tx: oneshot::Sender<()>) {
        if let TurnPhase::Active(turn) = &mut self.turn_phase {
            turn.pending_steer_acks.insert(steer_id, ack_tx);
        }
    }

    pub(crate) fn remove_steer_waiter(&mut self, steer_id: &str) {
        if let TurnPhase::Active(turn) = &mut self.turn_phase {
            turn.pending_steer_acks.remove(steer_id);
        }
    }

    pub(crate) fn ack_steer_applied(&mut self, steer_id: &str) {
        if let TurnPhase::Active(turn) = &mut self.turn_phase
            && let Some(tx) = turn.pending_steer_acks.remove(steer_id)
        {
            let _ = tx.send(());
        }
    }

    /// Rolls back a failed overlapping steer send, settling the turn if `in_flight_prompts` reaches `0`.
    pub(crate) fn rollback_prompt_steer(&mut self, run_id: &RunId) -> Option<SettledTurn> {
        let should_settle = match &mut self.turn_phase {
            TurnPhase::Active(turn) if &turn.run_id == run_id => {
                turn.in_flight_prompts = turn.in_flight_prompts.saturating_sub(1);
                turn.in_flight_prompts == 0
            }
            _ => false,
        };
        if should_settle {
            self.settle_turn(Some(run_id), None, None)
        } else {
            None
        }
    }

    fn active_turn_for_steer(&self, run_id: &RunId) -> Result<&ActiveTurn, ProviderAdapterError> {
        match &self.turn_phase {
            TurnPhase::Idle | TurnPhase::Starting { .. } => {
                Err(ProviderAdapterError::SteerFailed(
                    "no active ACP turn to steer".into(),
                ))
            }
            TurnPhase::Active(turn) if &turn.run_id != run_id => {
                Err(ProviderAdapterError::SteerFailed(format!(
                    "run `{run_id}` is not the active turn"
                )))
            }
            TurnPhase::Active(turn) if turn.interrupted => Err(ProviderAdapterError::SteerFailed(
                "active ACP turn is already being interrupted".into(),
            )),
            TurnPhase::Active(turn) => Ok(turn),
        }
    }

    /// Records completion of one in-flight `session/prompt` request.
    ///
    /// Transitions to `TurnPhase::Idle` and returns [`SettledTurn`] when `in_flight_prompts`
    /// Transitions to `TurnPhase::Idle` and returns [`SettledTurn`] only when `in_flight_prompts`
    /// reaches `0`.
    pub(crate) fn complete_prompt(
        &mut self,
        run_id: &RunId,
        is_steering: bool,
        outcome: PromptOutcome,
    ) -> Option<SettledTurn> {
        let settle_params = {
            let turn = match &mut self.turn_phase {
                TurnPhase::Active(turn) if &turn.run_id == run_id => turn,
                _ => return None,
            };
            turn.in_flight_prompts = turn.in_flight_prompts.saturating_sub(1);
            match outcome {
                PromptOutcome::Ok(resp) => {
                    let stop_reason = json_str(&resp, "stopReason").unwrap_or("end_turn");
                    if let Some(turn_id) = extract_native_turn_id(&resp) {
                        turn.native_turn_id = Some(turn_id);
                    }
                    if let Some(usage) = parse_usage(&resp) {
                        turn.prompt_usage = Some(add_token_usage(turn.prompt_usage.take(), usage));
                    }
                    if !is_steering && stop_reason == "cancelled" {
                        turn.interrupted = true;
                    }
                }
                PromptOutcome::Err { message, code } => {
                    if is_steering {
                        tracing::warn!(
                            run_id = %turn.run_id,
                            code = ?code,
                            "promptMeta steering request failed without failing primary turn: {message}"
                        );
                    } else if !turn.interrupted {
                        turn.pending_failure.get_or_insert((message, code));
                    }
                }
            }

            if turn.in_flight_prompts == 0 {
                if turn.interrupted {
                    Some((None, None))
                } else {
                    Some(
                        turn.pending_failure
                            .take()
                            .map_or((None, None), |(m, c)| (Some(m), c)),
                    )
                }
            } else {
                None
            }
        };

        let (failure, code) = settle_params?;
        self.settle_turn(Some(run_id), failure, code)
    }

    /// Transitions the matching active turn (or any active turn when `expected_run_id` is `None`)
    /// to `TurnPhase::Idle` and returns all closing tool, permission-cancel, and terminal events.
    pub(crate) fn settle_turn(
        &mut self,
        expected_run_id: Option<&RunId>,
        failure: Option<String>,
        code: Option<String>,
    ) -> Option<SettledTurn> {
        let matches = match (&self.turn_phase, expected_run_id) {
            (TurnPhase::Active(turn), Some(run_id)) => &turn.run_id == run_id,
            (TurnPhase::Active(_), None) => true,
            (TurnPhase::Idle | TurnPhase::Starting { .. }, _) => false,
        };
        if !matches {
            return None;
        }
        let TurnPhase::Active(mut turn) = std::mem::replace(&mut self.turn_phase, TurnPhase::Idle)
        else {
            unreachable!("matched TurnPhase::Active above");
        };

        let now = IsoDateTime::now();
        let interrupted = turn.interrupted;
        let tool_status = if interrupted {
            ToolCallStatus::Cancelled
        } else if failure.is_some() {
            ToolCallStatus::Failed
        } else {
            ToolCallStatus::Completed
        };

        let mut events = Vec::new();
        for (_, open) in turn.open_tools.drain() {
            events.push(ProviderEvent::ToolCallCompleted {
                thread_id: turn.thread_id.clone(),
                run_id: turn.run_id.clone(),
                item_id: open.item_id,
                output: open.output,
                exit_code: open.exit_code,
                status: tool_status,
                completed_at: now.clone(),
            });
        }

        if let Some(plan_id) = turn.plan_item_id.take() {
            events.push(ProviderEvent::ToolCallCompleted {
                thread_id: turn.thread_id.clone(),
                run_id: turn.run_id.clone(),
                item_id: plan_id,
                output: None,
                exit_code: None,
                status: tool_status,
                completed_at: now.clone(),
            });
        }

        let cancel_ids: Vec<Value> = self
            .pending_requests
            .drain()
            .map(|(_, req)| req.native_id)
            .collect();

        if let Some(message) = failure
            && !interrupted
        {
            events.push(ProviderEvent::TurnFailed {
                thread_id: turn.thread_id,
                run_id: turn.run_id,
                native_turn_id: turn.native_turn_id,
                message,
                code,
                retryable: false,
                failed_at: now,
            });
        } else {
            let latest_context_tokens = turn.usage.as_ref().and_then(|u| u.context_tokens);
            let usage = match turn.prompt_usage.take() {
                Some(mut prompt_usage) => {
                    if latest_context_tokens.is_some() {
                        prompt_usage.context_tokens = latest_context_tokens;
                    }
                    Some(prompt_usage)
                }
                None => turn.usage.take(),
            };
            events.push(ProviderEvent::TurnSettled {
                thread_id: turn.thread_id,
                run_id: turn.run_id,
                native_turn_id: turn.native_turn_id,
                summary: if interrupted {
                    Some("Interrupted".to_owned())
                } else {
                    None
                },
                usage,
                completed_at: now,
            });
        }

        Some(SettledTurn { events, cancel_ids })
    }

    /// Marks the active or starting turn interrupted and drains pending permission requests
    /// only if `run_id` matches. Returns `None` for `Starting` so no `session/cancel` is sent
    /// before a prompt is on the wire.
    pub(crate) fn interrupt_if_matching(&mut self, run_id: &RunId) -> Option<InterruptPlan> {
        match &mut self.turn_phase {
            TurnPhase::Starting {
                run_id: current,
                interrupted,
                ..
            } if current == run_id => {
                *interrupted = true;
                None
            }
            TurnPhase::Active(turn) if &turn.run_id == run_id => {
                turn.interrupted = true;
                let cancel_ids: Vec<Value> = self
                    .pending_requests
                    .drain()
                    .map(|(_, req)| req.native_id)
                    .collect();
                Some(InterruptPlan {
                    native_session_id: self.native_session_id.clone(),
                    cancel_ids,
                })
            }
            _ => None,
        }
    }

    /// Atomically evaluates an incoming `session/request_permission` against active-turn state,
    /// interrupt status, and permission policy. Auto-approves strictly `allow_once`.
    pub(crate) fn decide_permission_request(
        &mut self,
        native_id: Value,
        params: &Value,
    ) -> PermissionDecision {
        let (thread_id, run_id) = match &self.turn_phase {
            TurnPhase::Active(turn) if !turn.interrupted => {
                (turn.thread_id.clone(), turn.run_id.clone())
            }
            _ => {
                return PermissionDecision::Respond {
                    native_id,
                    body: json!({ "outcome": { "outcome": "cancelled" } }),
                };
            }
        };

        let options = params
            .get("options")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        match permission_disposition(
            self.runtime_mode,
            self.interaction_mode,
            self.lead_gating,
            params,
        ) {
            PermissionDisposition::Allow => {
                if let Some(opt_id) = option_id_for_kind(&options, "allow_once") {
                    PermissionDecision::Respond {
                        native_id,
                        body: json!({ "outcome": { "outcome": "selected", "optionId": opt_id } }),
                    }
                } else {
                    self.register_permission_prompt(thread_id, run_id, native_id, options, params)
                }
            }
            PermissionDisposition::Deny => PermissionDecision::Respond {
                native_id,
                body: permission_response_for_decision(&options, ApprovalDecision::Decline),
            },
            PermissionDisposition::Ask => {
                self.register_permission_prompt(thread_id, run_id, native_id, options, params)
            }
        }
    }

    fn register_permission_prompt(
        &mut self,
        thread_id: ThreadId,
        run_id: RunId,
        native_id: Value,
        options: Vec<Value>,
        params: &Value,
    ) -> PermissionDecision {
        let tool_call = params.get("toolCall").unwrap_or(&Value::Null);
        let request_id = RequestId::generate();
        let native_request_id = match &native_id {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let tc_kind = params
            .get("subject")
            .and_then(|s| json_str(s, "type"))
            .and_then(|t| if t == "command" { Some("execute") } else { None })
            .or_else(|| json_str(tool_call, "kind"))
            .unwrap_or("other");
        let kind = match tc_kind {
            "execute" => RuntimeRequestKind::Command,
            "read" | "search" => RuntimeRequestKind::FileRead,
            "edit" | "delete" | "move" => RuntimeRequestKind::FileChange,
            _ => RuntimeRequestKind::Permission,
        };
        let prompt = params
            .get("subject")
            .and_then(|s| json_str(s, "command"))
            .or_else(|| json_str(tool_call, "title"))
            .map(ToOwned::to_owned);
        let tool_name = json_str(tool_call, "title")
            .or_else(|| json_str(tool_call, "kind"))
            .map(ToOwned::to_owned);
        let input = tool_call.get("rawInput").cloned();

        self.pending_requests.insert(
            request_id.clone(),
            PendingPermissionRequest { native_id, options },
        );
        PermissionDecision::Emit(ProviderEvent::RuntimeRequestOpened {
            thread_id,
            run_id,
            request_id,
            native_request_id: Some(native_request_id),
            kind,
            prompt,
            reason: None,
            tool_name,
            input,
            questions: Vec::new(),
            created_at: IsoDateTime::now(),
        })
    }

    pub(crate) fn take_pending_request(
        &mut self,
        request_id: &RequestId,
    ) -> Option<PendingPermissionRequest> {
        self.pending_requests.remove(request_id)
    }

    /// Merges an incoming usage snapshot (delta, context-only, or cumulative) into the active turn.
    /// When `event_run_id` is `Some`, it must match the active turn's `run_id` so late events
    /// from an older run never pollute the current turn.
    pub(crate) fn record_usage_update(
        &mut self,
        event_run_id: Option<&RunId>,
        mut usage: TokenUsage,
        delta: Option<TokenUsage>,
    ) -> Option<TokenUsage> {
        let TurnPhase::Active(turn) = &mut self.turn_phase else {
            return None;
        };
        if let Some(rid) = event_run_id
            && rid != &turn.run_id
        {
            return None;
        }
        if let Some(step) = delta {
            let mut next = match turn.usage {
                Some(prev) => prev.accumulate(step),
                None => step,
            };
            next.context_tokens = usage
                .context_tokens
                .or(step.context_tokens)
                .or_else(|| turn.usage.and_then(|u| u.context_tokens));
            turn.usage = Some(next);
            return turn.usage;
        }
        if let Some(prev) = turn.usage {
            let has_cumulative = usage.input_tokens > 0
                || usage.output_tokens > 0
                || usage.cache_read_tokens > 0
                || usage.cache_write_tokens > 0
                || usage.total_tokens > 0;
            if !has_cumulative {
                usage.input_tokens = prev.input_tokens;
                usage.output_tokens = prev.output_tokens;
                usage.cache_read_tokens = prev.cache_read_tokens;
                usage.cache_write_tokens = prev.cache_write_tokens;
                usage.total_tokens = prev.total_tokens;
            }
            if usage.context_tokens.is_none() {
                usage.context_tokens = prev.context_tokens;
            }
        }
        turn.usage = Some(usage);
        turn.usage
    }

    pub(crate) fn update_config_options(&mut self, opts: Vec<Value>) {
        self.config_options = opts;

        // Keep applied_model in sync with live config snapshots while preserving initial_model_id.
        if let Some(model_id) = find_model_config_option_id(&self.config_options)
            && let Some(value) = self.config_options.iter().find_map(|opt| {
                if json_str(opt, "id") == Some(model_id.as_str()) {
                    json_str(opt, "currentValue")
                        .filter(|s| !s.trim().is_empty())
                        .map(ToOwned::to_owned)
                } else {
                    None
                }
            })
        {
            self.applied_model = Some(value);
        }

        // Keep available_modes and current_mode in sync with live mode config option.
        if let Some(mode_id) = find_mode_config_option_id(&self.config_options)
            && let Some(mode_opt) = self
                .config_options
                .iter()
                .find(|opt| json_str(opt, "id") == Some(mode_id.as_str()))
        {
            let modes: Vec<String> = flatten_select_option_values(mode_opt)
                .into_iter()
                .map(|(value, _, _)| value)
                .filter(|v| !v.is_empty())
                .collect();
            if !modes.is_empty() {
                self.available_modes = modes;
            }
            if let Some(current) = json_str(mode_opt, "currentValue").filter(|s| !s.trim().is_empty())
            {
                self.current_mode = Some(current.to_owned());
            }
        }

        // Keep applied_thought_level in sync (clearing if removed or empty).
        self.applied_thought_level = find_thinking_config_option(&self.config_options).and_then(
            |(_, opt)| {
                json_str(opt, "currentValue")
                    .filter(|s| !s.trim().is_empty())
                    .map(ToOwned::to_owned)
            },
        );
    }

    pub(crate) fn update_current_mode(&mut self, mode_id: String) {
        self.current_mode = Some(mode_id);
    }

    pub(crate) fn plan_mode_change(
        &mut self,
        runtime_mode: RuntimeMode,
        interaction_mode: InteractionMode,
    ) -> Result<Option<ModeApplyPlan>, ProviderAdapterError> {
        let unrestricted =
            runtime_mode == RuntimeMode::FullAccess && interaction_mode != InteractionMode::Plan;
        let max_level = requested_permission_level(runtime_mode, interaction_mode);
        let current_exceeds = !unrestricted
            && self
                .current_mode
                .as_deref()
                .is_some_and(|m| native_mode_permission_level(m) > max_level);

        let target = pick_mode_candidate(runtime_mode, interaction_mode, &self.available_modes);

        let Some(target) = target else {
            if current_exceeds {
                let current = self.current_mode.as_deref().unwrap_or("unknown");
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "cannot enforce {runtime_mode:?} ({interaction_mode:?}) because ACP agent is in more permissive native mode `{current}` and advertises no compatible safer mode"
                )));
            }
            self.runtime_mode = runtime_mode;
            return Ok(None);
        };

        if current_exceeds && native_mode_permission_level(&target) > max_level {
            let current = self.current_mode.as_deref().unwrap_or("unknown");
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "cannot enforce {runtime_mode:?} ({interaction_mode:?}) because ACP agent is in more permissive native mode `{current}` and candidate mode `{target}` exceeds requested policy"
            )));
        }

        if self.current_mode.as_deref() == Some(target.as_str()) {
            self.runtime_mode = runtime_mode;
            return Ok(None);
        }

        Ok(Some(ModeApplyPlan {
            native_session_id: self.native_session_id.clone(),
            target_mode: target,
            config_option_id: find_mode_config_option_id(&self.config_options),
        }))
    }

    pub(crate) fn record_mode_applied(
        &mut self,
        runtime_mode: RuntimeMode,
        interaction_mode: InteractionMode,
        target_mode: String,
        config_options: Option<Vec<Value>>,
    ) -> Result<(), ProviderAdapterError> {
        let unrestricted =
            runtime_mode == RuntimeMode::FullAccess && interaction_mode != InteractionMode::Plan;
        let max_level = requested_permission_level(runtime_mode, interaction_mode);
        self.current_mode = Some(target_mode);
        if let Some(opts) = config_options {
            self.update_config_options(opts);
        }
        if !unrestricted
            && self
                .current_mode
                .as_deref()
                .is_some_and(|m| native_mode_permission_level(m) > max_level)
        {
            let effective = self.current_mode.as_deref().unwrap_or("unknown");
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "cannot enforce {runtime_mode:?} ({interaction_mode:?}) because ACP agent remained in more permissive native mode `{effective}` after mode switch"
            )));
        }
        self.runtime_mode = runtime_mode;
        self.interaction_mode = interaction_mode;
        Ok(())
    }

    pub(crate) fn plan_model_change(
        &self,
        selection: &ModelSelection,
    ) -> Result<ModelApplyPlan, ProviderAdapterError> {
        let raw_model = selection.model.trim();
        let wants_default =
            raw_model.is_empty() || raw_model == ACP_DEFAULT_MODEL || raw_model == "default";

        let target_model = if wants_default {
            if self.applied_model == self.initial_model_id {
                None
            } else if let Some(ref initial) = self.initial_model_id {
                Some(initial.clone())
            } else {
                return Err(ProviderAdapterError::TurnStartFailed(
                    "cannot restore default ACP model because the initial model ID is unknown"
                        .into(),
                ));
            }
        } else if self.applied_model.as_deref() == Some(raw_model) {
            None
        } else {
            Some(raw_model.to_owned())
        };

        Ok(ModelApplyPlan {
            native_session_id: self.native_session_id.clone(),
            model_config_id: find_model_config_option_id(&self.config_options),
            target_model,
        })
    }

    pub(crate) fn record_model_applied(
        &mut self,
        model: String,
        config_options: Option<Vec<Value>>,
    ) {
        self.applied_model = Some(model);
        if let Some(opts) = config_options {
            self.update_config_options(opts);
        }
    }

    /// Derives the negotiated reasoning/thought_level config option ID and current value
    /// directly from live `config_options`.
    pub(crate) fn resolve_thinking_config_option(&self) -> (Option<String>, Option<String>) {
        let opt = find_thinking_config_option(&self.config_options);
        let id = opt.as_ref().map(|(id, _)| id.clone());
        let current = opt
            .and_then(|(_, opt)| json_str(opt, "currentValue").map(ToOwned::to_owned))
            .or_else(|| self.applied_thought_level.clone());
        (id, current)
    }

    /// Resolves the requested reasoning/thinking value using the currently negotiated
    /// `thought_level` option ID as well as the canonical `"thought_level"` / `"thinking"` IDs.
    pub(crate) fn extract_requested_thinking(&self, selection: &ModelSelection) -> Option<String> {
        let (thinking_config_id, _) = self.resolve_thinking_config_option();
        selection.options.iter().find_map(|opt| {
            let matches_id = thinking_config_id
                .as_deref()
                .is_some_and(|id| opt.id == id)
                || opt.id == "thought_level"
                || opt.id == "thinking";
            if matches_id {
                match &opt.value {
                    ProviderOptionValue::String(s) if !s.trim().is_empty() => {
                        Some(s.trim().to_owned())
                    }
                    _ => None,
                }
            } else {
                None
            }
        })
    }

    pub(crate) fn plan_thinking_change(
        &self,
        selection: &ModelSelection,
        pre_switch_requested: Option<&str>,
    ) -> Option<ThinkingApplyPlan> {
        // If the target model advertises no thought_level option, never fabricate one.
        let (thinking_config_id, thinking_opt) =
            find_thinking_config_option(&self.config_options)?;
        let current_thought = json_str(thinking_opt, "currentValue")
            .map(ToOwned::to_owned)
            .or_else(|| self.applied_thought_level.clone());
        let requested_thought = self
            .extract_requested_thinking(selection)
            .or_else(|| pre_switch_requested.map(ToOwned::to_owned))?;

        // Validate against the refreshed post-switch allowed values when non-empty.
        let allowed = flatten_select_option_values(thinking_opt);
        if !allowed.is_empty()
            && !allowed
                .iter()
                .any(|(value, _, _)| value == &requested_thought)
        {
            return None;
        }

        if current_thought.as_deref() == Some(requested_thought.as_str()) {
            return None;
        }

        Some(ThinkingApplyPlan {
            native_session_id: self.native_session_id.clone(),
            config_option_id: thinking_config_id,
            target_level: requested_thought,
        })
    }

    pub(crate) fn record_thinking_applied(
        &mut self,
        level: String,
        config_options: Option<Vec<Value>>,
    ) {
        self.applied_thought_level = Some(level);
        if let Some(opts) = config_options {
            self.update_config_options(opts);
        }
    }

    pub(crate) fn record_native_turn_id(&mut self, turn_id: String) {
        if let TurnPhase::Active(turn) = &mut self.turn_phase {
            turn.native_turn_id = Some(turn_id);
        }
    }

    pub(crate) fn mark_compaction_emitted(&mut self, tool_call_id: &str) -> bool {
        let TurnPhase::Active(turn) = &mut self.turn_phase else {
            return true;
        };
        turn.emitted_compaction_ids.insert(tool_call_id.to_owned())
    }

    pub(crate) fn emit_stream_chunk(
        &mut self,
        kind: StreamKind,
        delta: String,
    ) -> Option<ProviderEvent> {
        let TurnPhase::Active(turn) = &mut self.turn_phase else {
            return None;
        };
        let item_id = turn.stream_item_id(kind);
        Some(match kind {
            StreamKind::Message => ProviderEvent::TextDelta {
                thread_id: turn.thread_id.clone(),
                run_id: turn.run_id.clone(),
                item_id,
                delta,
            },
            StreamKind::Reasoning => ProviderEvent::ReasoningDelta {
                thread_id: turn.thread_id.clone(),
                run_id: turn.run_id.clone(),
                item_id,
                delta,
            },
        })
    }

    pub(crate) fn apply_tool_call_update(
        &mut self,
        native_id: &str,
        update: &Value,
    ) -> Vec<ProviderEvent> {
        let TurnPhase::Active(turn) = &mut self.turn_phase else {
            return Vec::new();
        };
        turn.break_stream();
        let now = IsoDateTime::now();
        let mut out = Vec::new();

        let raw_status = json_str(update, "status");
        let exit_code = extract_exit_code(update);
        let output = extract_tool_output(update);
        let input = update.get("rawInput").cloned();
        let update_kind = json_str(update, "kind");
        let update_title = json_str(update, "title");

        if !turn.open_tools.contains_key(native_id) {
            let tool_kind = update_kind.unwrap_or("other").to_owned();
            let tool_name = update_title.or(update_kind).unwrap_or("tool").to_owned();
            let item_id = TurnItemId::generate();
            let init_input = input.unwrap_or_else(|| json!({}));
            out.push(ProviderEvent::ToolCallStarted {
                thread_id: turn.thread_id.clone(),
                run_id: turn.run_id.clone(),
                item_id: item_id.clone(),
                native_item_id: Some(native_id.to_owned()),
                tool_name,
                input: init_input,
                started_at: now.clone(),
            });
            let status = parse_tool_status(raw_status, &tool_kind, exit_code);
            if is_terminal_tool_status(status) {
                out.push(ProviderEvent::ToolCallCompleted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    output,
                    exit_code,
                    status,
                    completed_at: now,
                });
            } else {
                turn.open_tools.insert(
                    native_id.to_owned(),
                    OpenToolCall {
                        item_id,
                        kind: tool_kind,
                        output,
                        exit_code,
                    },
                );
            }
        } else {
            let entry = turn.open_tools.get_mut(native_id).expect("checked exists");
            if let Some(k) = update_kind {
                entry.kind = k.to_owned();
            }
            if let Some(out_val) = output {
                entry.output = Some(out_val);
            }
            if exit_code.is_some() {
                entry.exit_code = exit_code;
            }
            let status = parse_tool_status(raw_status, &entry.kind, entry.exit_code);
            if is_terminal_tool_status(status) {
                let closed = turn.open_tools.remove(native_id).expect("checked exists");
                out.push(ProviderEvent::ToolCallCompleted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id: closed.item_id,
                    output: closed.output,
                    exit_code: closed.exit_code,
                    status,
                    completed_at: now,
                });
            } else {
                out.push(ProviderEvent::ToolCallUpdated {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id: entry.item_id.clone(),
                    output: entry.output.clone(),
                    status,
                    updated_at: now,
                });
            }
        }
        out
    }

    pub(crate) fn apply_plan_update(&mut self, entries: Value) -> Option<ProviderEvent> {
        let TurnPhase::Active(turn) = &mut self.turn_phase else {
            return None;
        };
        turn.break_stream();
        let now = IsoDateTime::now();
        let payload = json!({ "entries": entries });
        Some(match turn.plan_item_id.clone() {
            None => {
                let item_id = TurnItemId::generate();
                turn.plan_item_id = Some(item_id.clone());
                ProviderEvent::ToolCallStarted {
                    thread_id: turn.thread_id.clone(),
                    run_id: turn.run_id.clone(),
                    item_id,
                    native_item_id: None,
                    tool_name: "plan".to_owned(),
                    input: payload,
                    started_at: now,
                }
            }
            Some(item_id) => ProviderEvent::ToolCallUpdated {
                thread_id: turn.thread_id.clone(),
                run_id: turn.run_id.clone(),
                item_id,
                output: Some(payload),
                status: ToolCallStatus::InProgress,
                updated_at: now,
            },
        })
    }

    pub(crate) fn take_session_closed_events(
        &mut self,
        reason: Option<String>,
    ) -> Option<Vec<ProviderEvent>> {
        if self.closed_emitted {
            return None;
        }
        self.closed_emitted = true;
        let mut out = Vec::with_capacity(2);
        if self.lody.session_activity {
            out.push(ProviderEvent::SessionActivityChanged {
                session_id: self.session_id.clone(),
                thread_id: self.thread_id.clone(),
                state: SessionActivityState::Idle,
                background_task_count: 0,
            });
        }
        out.push(ProviderEvent::SessionClosed {
            session_id: self.session_id.clone(),
            thread_id: self.thread_id.clone(),
            reason,
            closed_at: IsoDateTime::now(),
        });
        Some(out)
    }
}

fn add_token_usage(existing: Option<TokenUsage>, next: TokenUsage) -> TokenUsage {
    match existing {
        None => next,
        Some(prev) => prev.accumulate(next),
    }
}

fn extract_native_turn_id(resp: &Value) -> Option<String> {
    json_str(resp, "turnId")
        .or_else(|| json_str(resp, "turn_id"))
        .or_else(|| resp.pointer("/_meta/lody/turnId").and_then(Value::as_str))
        .or_else(|| resp.pointer("/_meta/lody/turn_id").and_then(Value::as_str))
        .or_else(|| json_str(resp, "id"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum NativePermissionLevel {
    Plan,
    ApprovalRequired,
    AutoAcceptEdits,
    FullAccess,
    /// Unrecognized mode IDs are treated as potentially permissive so restrictive
    /// policies fail closed when no recognized safer mode can be enforced.
    Unknown,
}

fn native_mode_permission_level(mode_id: &str) -> NativePermissionLevel {
    let normalized = mode_id.trim().to_ascii_lowercase().replace(['-', ' '], "_");
    match normalized.as_str() {
        "plan" | "read_only" | "readonly" => NativePermissionLevel::Plan,
        "default"
        | "ask"
        | "manual"
        | "approval"
        | "approval_required"
        | "approvalrequired"
        | "suggest"
        | "safe"
        | "restricted" => NativePermissionLevel::ApprovalRequired,
        "auto_edit" | "auto_edits" | "autoedit" | "autoedits" | "accept_edits" | "acceptedits"
        | "agent" | "agent_auto_review" | "agentautoreview" => {
            NativePermissionLevel::AutoAcceptEdits
        }
        "yolo"
        | "bypass"
        | "bypass_permissions"
        | "bypasspermissions"
        | "full_access"
        | "fullaccess"
        | "agent_full_access"
        | "agentfullaccess"
        | "dangerously_skip_permissions"
        | "dangerouslyskippermissions"
        | "unrestricted"
        | "allow_all"
        | "allowall" => NativePermissionLevel::FullAccess,
        _ => NativePermissionLevel::Unknown,
    }
}

fn requested_permission_level(
    runtime_mode: RuntimeMode,
    interaction_mode: InteractionMode,
) -> NativePermissionLevel {
    if interaction_mode == InteractionMode::Plan {
        return NativePermissionLevel::Plan;
    }
    match runtime_mode {
        RuntimeMode::FullAccess => NativePermissionLevel::FullAccess,
        RuntimeMode::AutoAcceptEdits => NativePermissionLevel::AutoAcceptEdits,
        RuntimeMode::Auto | RuntimeMode::ApprovalRequired => NativePermissionLevel::ApprovalRequired,
    }
}

fn pick_mode_candidate(
    runtime_mode: RuntimeMode,
    interaction_mode: InteractionMode,
    available_modes: &[String],
) -> Option<String> {
    let max_level = requested_permission_level(runtime_mode, interaction_mode);
    if interaction_mode == InteractionMode::Plan {
        return ["plan", "read-only", "read_only", "readonly"]
            .iter()
            .find_map(|cand| {
                available_modes
                    .iter()
                    .find(|m| m.eq_ignore_ascii_case(cand))
                    .cloned()
            });
    }

    let candidates: &[&str] = match runtime_mode {
        RuntimeMode::FullAccess => &[
            "agent-full-access",
            "agent_full_access",
            "yolo",
            "bypass",
            "full-access",
            "default",
        ],
        RuntimeMode::AutoAcceptEdits => &[
            "auto_edit",
            "acceptEdits",
            "agent",
            "agent-auto-review",
            "default",
        ],
        RuntimeMode::Auto => &["auto", "default", "read-only", "read_only"],
        RuntimeMode::ApprovalRequired => &["default", "ask", "manual", "read-only", "read_only"],
    };
    candidates.iter().find_map(|cand| {
        available_modes
            .iter()
            .find(|m| m.eq_ignore_ascii_case(cand) && native_mode_permission_level(m) <= max_level)
            .cloned()
    })
}

fn parse_tool_status(status: Option<&str>, kind: &str, exit_code: Option<i32>) -> ToolCallStatus {
    match status {
        Some("pending") => ToolCallStatus::Pending,
        Some("in_progress") => ToolCallStatus::InProgress,
        Some("completed") => {
            if kind == "execute" && matches!(exit_code, Some(code) if code != 0) {
                ToolCallStatus::Failed
            } else {
                ToolCallStatus::Completed
            }
        }
        Some("failed") => ToolCallStatus::Failed,
        Some("cancelled") | Some("canceled") => ToolCallStatus::Cancelled,
        Some("declined") => ToolCallStatus::Declined,
        _ => ToolCallStatus::InProgress,
    }
}

fn is_terminal_tool_status(status: ToolCallStatus) -> bool {
    matches!(
        status,
        ToolCallStatus::Completed
            | ToolCallStatus::Failed
            | ToolCallStatus::Cancelled
            | ToolCallStatus::Declined
    )
}

fn extract_exit_code(update: &Value) -> Option<i32> {
    let raw_output = update.get("rawOutput")?;
    json_i32(raw_output, "exitCode").or_else(|| json_i32(raw_output, "exit_code"))
}

fn extract_tool_output(update: &Value) -> Option<Value> {
    if let Some(raw) = update.get("rawOutput")
        && !raw.is_null()
    {
        return Some(raw.clone());
    }
    if let Some(content) = update.get("content")
        && !content.is_null()
    {
        return Some(content.clone());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::ids::ProviderInstanceId;
    use cgear_contracts::provider::ProviderOptionSelection;

    fn make_state(runtime_mode: RuntimeMode, config_options: Vec<Value>) -> SessionState {
        SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_1"),
            thread_id: ThreadId::new("thread_1"),
            native_session_id: "native_1".to_owned(),
            runtime_mode,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec!["default".to_owned(), "auto_edit".to_owned()],
            current_mode: Some("default".to_owned()),
            config_options,
            initial_model_id: Some("model-a".to_owned()),
            pending_developer_instructions: Some("be concise".to_owned()),
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        })
    }

    #[test]
    fn begin_turn_and_rollback_preserve_instructions_and_reject_double_start() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run1 = RunId::new("run_1");
        let run2 = RunId::new("run_2");

        let (native_id, prev) = st.begin_turn(tid.clone(), run1.clone()).expect("begin turn");
        assert_eq!(native_id, "native_1");
        assert_eq!(prev.as_deref(), Some("be concise"));
        assert!(st.begin_turn(tid.clone(), run2.clone()).is_err());

        // Mismatched rollback leaves active turn intact.
        st.rollback_begin_turn(&run2, None);
        assert!(st.is_turn_active());

        st.rollback_begin_turn(&run1, prev);
        assert!(!st.is_turn_active());
        assert_eq!(
            st.prompt_inputs_preview().unwrap().1.as_deref(),
            Some("be concise")
        );
    }

    #[test]
    fn concurrent_steer_keeps_turn_active_until_in_flight_reaches_zero() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run = RunId::new("run_1");
        let stale = RunId::new("run_old");

        st.begin_turn(tid, run.clone()).unwrap();
        assert!(st.begin_prompt_steer(&stale).is_err());
        st.begin_prompt_steer(&run).unwrap();

        // First prompt completes with error while steer is still in flight -> no settlement yet.
        assert!(
            st.complete_prompt(
                &run,
                false,
                PromptOutcome::Err {
                    message: "boom".to_owned(),
                    code: Some("-32000".to_owned()),
                },
            )
            .is_none()
        );
        assert!(st.is_turn_active());

        // Second prompt completes cleanly -> settles with captured pending_failure.
        let settled = st
            .complete_prompt(&run, true, PromptOutcome::Ok(json!({"stopReason": "end_turn"})))
            .expect("should settle when in_flight reaches zero");
        assert!(!st.is_turn_active());
        assert!(matches!(
            settled.events.last(),
            Some(ProviderEvent::TurnFailed { message, code, .. })
                if message == "boom" && code.as_deref() == Some("-32000")
        ));
    }

    #[test]
    fn rollback_prompt_steer_settles_only_at_zero() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run = RunId::new("run_1");
        st.begin_turn(tid, run.clone()).unwrap();
        st.begin_prompt_steer(&run).unwrap();

        assert!(st.rollback_prompt_steer(&run).is_none());
        assert!(st.is_turn_active());

        let settled = st
            .rollback_prompt_steer(&run)
            .expect("rolling back last in-flight prompt settles turn");
        assert!(!st.is_turn_active());
        assert!(matches!(
            settled.events.last(),
            Some(ProviderEvent::TurnSettled { .. })
        ));
    }

    #[test]
    fn interrupt_if_matching_ignores_stale_run_and_drains_pending_requests() {
        let mut st = make_state(RuntimeMode::ApprovalRequired, Vec::new());
        let tid = ThreadId::new("thread_1");
        let active = RunId::new("run_active");
        let stale = RunId::new("run_stale");
        st.begin_turn(tid, active.clone()).unwrap();

        let decision = st.decide_permission_request(
            json!(42),
            &json!({
                "toolCall": {"kind": "execute", "title": "echo hi"},
                "options": [{"kind": "allow_once", "optionId": "yes"}]
            }),
        );
        assert!(matches!(decision, PermissionDecision::Emit(_)));

        assert!(st.interrupt_if_matching(&stale).is_none());
        let plan = st
            .interrupt_if_matching(&active)
            .expect("matching run interrupts");
        assert_eq!(plan.native_session_id, "native_1");
        assert_eq!(plan.cancel_ids, vec![json!(42)]);

        // Subsequent permission request after interrupt is cancelled atomically.
        let late = st.decide_permission_request(
            json!(43),
            &json!({
                "toolCall": {"kind": "read", "title": "cat a"},
                "options": [{"kind": "allow_once", "optionId": "yes"}]
            }),
        );
        assert!(matches!(
            late,
            PermissionDecision::Respond { native_id, body }
                if native_id == json!(43) && body["outcome"]["outcome"] == "cancelled"
        ));
    }

    #[test]
    fn permission_decision_auto_approves_strictly_allow_once() {
        let mut st = make_state(RuntimeMode::AutoAcceptEdits, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run = RunId::new("run_1");

        // Idle session always cancels.
        let idle = st.decide_permission_request(json!(1), &json!({}));
        assert!(matches!(
            idle,
            PermissionDecision::Respond { body, .. } if body["outcome"]["outcome"] == "cancelled"
        ));

        st.begin_turn(tid, run).unwrap();

        // Only allow_always present -> must ask user instead of auto-approving.
        let only_always = st.decide_permission_request(
            json!(2),
            &json!({
                "toolCall": {"kind": "edit", "title": "write file"},
                "options": [{"kind": "allow_always", "optionId": "always"}]
            }),
        );
        assert!(matches!(only_always, PermissionDecision::Emit(_)));

        // allow_once present -> auto-approved.
        let with_once = st.decide_permission_request(
            json!(3),
            &json!({
                "toolCall": {"kind": "edit", "title": "write file"},
                "options": [
                    {"kind": "allow_always", "optionId": "always"},
                    {"kind": "allow_once", "optionId": "once"}
                ]
            }),
        );
        assert!(matches!(
            with_once,
            PermissionDecision::Respond { body, .. }
                if body["outcome"]["outcome"] == "selected" && body["outcome"]["optionId"] == "once"
        ));
    }

    #[test]
    fn record_usage_update_merges_context_and_cumulative_in_both_orders() {
        let cumulative = TokenUsage {
            input_tokens: 300,
            output_tokens: 70,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 370,
            context_tokens: None,
        };
        let context_only = TokenUsage {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 0,
            context_tokens: Some(4500),
        };

        for cumulative_first in [true, false] {
            let mut st = make_state(RuntimeMode::Auto, Vec::new());
            st.begin_turn(ThreadId::new("thread_1"), RunId::new("run_1"))
                .unwrap();
            let merged = if cumulative_first {
                st.record_usage_update(None, cumulative, None);
                st.record_usage_update(None, context_only, None).unwrap()
            } else {
                st.record_usage_update(None, context_only, None);
                st.record_usage_update(None, cumulative, None).unwrap()
            };
            assert_eq!(merged.input_tokens, 300);
            assert_eq!(merged.output_tokens, 70);
            assert_eq!(merged.total_tokens, 370);
            assert_eq!(merged.context_tokens, Some(4500));
        }
    }

    #[test]
    fn resolve_thinking_config_option_recomputes_after_model_switch() {
        let mut st = make_state(
            RuntimeMode::Auto,
            vec![json!({
                "id": "reasoning_mode",
                "category": "thought_level",
                "type": "select",
                "currentValue": "low"
            })],
        );
        assert_eq!(
            st.resolve_thinking_config_option(),
            (Some("reasoning_mode".to_owned()), Some("low".to_owned()))
        );

        st.record_model_applied(
            "model-b".to_owned(),
            Some(vec![json!({
                "id": "effort",
                "category": "thought_level",
                "type": "select",
                "currentValue": "medium"
            })]),
        );
        assert_eq!(
            st.resolve_thinking_config_option(),
            (Some("effort".to_owned()), Some("medium".to_owned()))
        );

        let selection = ModelSelection {
            instance_id: ProviderInstanceId::new("acp-test"),
            model: "model-b".to_owned(),
            options: vec![ProviderOptionSelection {
                id: "thought_level".to_owned(),
                value: ProviderOptionValue::String("high".to_owned()),
            }],
        };
        let plan = st
            .plan_thinking_change(&selection, None)
            .expect("should plan thinking update against new option id");
        assert_eq!(plan.config_option_id, "effort");
        assert_eq!(plan.target_level, "high");
    }

    #[test]
    fn config_option_update_syncs_model_mode_and_thought_level() {
        let mut st = make_state(
            RuntimeMode::ApprovalRequired,
            vec![
                json!({
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "model-a",
                    "options": [{"value": "model-a"}, {"value": "model-b"}]
                }),
                json!({
                    "id": "mode",
                    "category": "mode",
                    "type": "select",
                    "currentValue": "default",
                    "options": [{"value": "default"}, {"value": "auto_edit"}]
                }),
                json!({
                    "id": "reasoningEffort",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "low",
                    "options": [{"value": "low"}, {"value": "high"}]
                }),
            ],
        );

        // Agent changes model A -> B, mode default -> auto_edit, thought low -> high via notification.
        st.update_config_options(vec![
            json!({
                "id": "model",
                "category": "model",
                "type": "select",
                "currentValue": "model-b",
                "options": [{"value": "model-a"}, {"value": "model-b"}]
            }),
            json!({
                "id": "mode",
                "category": "mode",
                "type": "select",
                "currentValue": "auto_edit",
                "options": [{"value": "default"}, {"value": "auto_edit"}, {"value": "yolo"}]
            }),
            json!({
                "id": "effort",
                "category": "thought_level",
                "type": "select",
                "currentValue": "high",
                "options": [{"value": "low"}, {"value": "high"}]
            }),
        ]);

        // Requesting model-a (or default) must now plan a switch back to model-a.
        let model_plan = st
            .plan_model_change(&ModelSelection {
                instance_id: ProviderInstanceId::new("acp-test"),
                model: "model-a".to_owned(),
                options: Vec::new(),
            })
            .unwrap();
        assert_eq!(model_plan.target_model.as_deref(), Some("model-a"));

        let default_plan = st
            .plan_model_change(&ModelSelection {
                instance_id: ProviderInstanceId::new("acp-test"),
                model: ACP_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            })
            .unwrap();
        assert_eq!(default_plan.target_model.as_deref(), Some("model-a"));

        // Requesting ApprovalRequired (default) must plan a switch back from auto_edit.
        let mode_plan = st
            .plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Default)
            .expect("mode plan succeeds")
            .expect("must switch mode back to default");
        assert_eq!(mode_plan.target_mode, "default");

        // Newly advertised mode ("yolo") must also be available.
        let yolo_plan = st
            .plan_mode_change(RuntimeMode::FullAccess, InteractionMode::Default)
            .expect("mode plan succeeds")
            .expect("must pick up newly advertised yolo mode");
        assert_eq!(yolo_plan.target_mode, "yolo");

        // Thought level reflects the live snapshot.
        assert_eq!(
            st.resolve_thinking_config_option(),
            (Some("effort".to_owned()), Some("high".to_owned()))
        );
    }

    #[test]
    fn plan_thinking_change_skips_invalid_or_missing_post_switch_option() {
        let mut st = make_state(
            RuntimeMode::Auto,
            vec![json!({
                "id": "reasoningEffort",
                "category": "thought_level",
                "type": "select",
                "currentValue": "low",
                "options": [{"value": "low"}, {"value": "high"}]
            })],
        );

        let selection = ModelSelection {
            instance_id: ProviderInstanceId::new("acp-test"),
            model: "model-b".to_owned(),
            options: vec![ProviderOptionSelection {
                id: "reasoningEffort".to_owned(),
                value: ProviderOptionValue::String("low".to_owned()),
            }],
        };
        let pre_switch = st.extract_requested_thinking(&selection);
        assert_eq!(pre_switch.as_deref(), Some("low"));

        // (a) Target model only supports medium/high -> invalid "low" must be skipped.
        st.record_model_applied(
            "model-b".to_owned(),
            Some(vec![json!({
                "id": "effort",
                "category": "thought_level",
                "type": "select",
                "currentValue": "medium",
                "options": [{"value": "medium"}, {"value": "high"}]
            })]),
        );
        assert!(
            st.plan_thinking_change(&selection, pre_switch.as_deref())
                .is_none()
        );

        // (b) Target model has no thought_level option -> must not fabricate one.
        st.record_model_applied("model-c".to_owned(), Some(Vec::new()));
        assert!(
            st.plan_thinking_change(&selection, pre_switch.as_deref())
                .is_none()
        );
    }

    #[test]
    fn plan_mode_change_fails_closed_when_permissive_mode_cannot_be_lowered() {
        let mut st = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_yolo"),
            thread_id: ThreadId::new("thread_yolo"),
            native_session_id: "native_yolo".to_owned(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec!["yolo".to_owned(), "plan".to_owned()],
            current_mode: Some("yolo".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });

        let err = st
            .plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Default)
            .err()
            .expect("must fail closed when yolo cannot be lowered for ApprovalRequired");
        assert!(matches!(err, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("yolo")));

        let err_edit = st
            .plan_mode_change(RuntimeMode::AutoAcceptEdits, InteractionMode::Default)
            .err()
            .expect("must fail closed when yolo cannot be lowered for AutoAcceptEdits");
        assert!(
            matches!(err_edit, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("yolo"))
        );

        // RuntimeMode::Auto must also require a non-permissive mode and fail closed.
        let err_auto = st
            .plan_mode_change(RuntimeMode::Auto, InteractionMode::Default)
            .err()
            .expect("must fail closed when yolo cannot be lowered for Auto");
        assert!(
            matches!(err_auto, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("yolo"))
        );

        // Server remaining in permissive mode after set_mode must also fail closed.
        let err_after = st
            .record_mode_applied(
                RuntimeMode::ApprovalRequired,
                InteractionMode::Default,
                "default".to_owned(),
                Some(vec![json!({
                    "id": "mode",
                    "category": "mode",
                    "type": "select",
                    "currentValue": "bypassPermissions",
                    "options": [{"value": "bypassPermissions"}, {"value": "default"}]
                })]),
            )
            .expect_err("must fail closed when server stays in permissive mode");
        assert!(
            matches!(err_after, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("bypassPermissions"))
        );
    }

    #[test]
    fn plan_interaction_mode_prioritizes_native_plan_and_excludes_permissive() {
        let mut st = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_plan"),
            thread_id: ThreadId::new("thread_plan"),
            native_session_id: "native_plan".to_owned(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec![
                "default".to_owned(),
                "plan".to_owned(),
                "yolo".to_owned(),
            ],
            current_mode: Some("yolo".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });

        let full_plan = st
            .plan_mode_change(RuntimeMode::FullAccess, InteractionMode::Plan)
            .expect("FullAccess + Plan succeeds")
            .expect("must switch away from yolo to plan");
        assert_eq!(full_plan.target_mode, "plan");

        let approval_plan = st
            .plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Plan)
            .expect("ApprovalRequired + Plan succeeds")
            .expect("must switch to plan");
        assert_eq!(approval_plan.target_mode, "plan");

        // Without plan or safe mode, FullAccess + Plan must exclude yolo and fail closed.
        let mut yolo_only = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_plan_yolo"),
            thread_id: ThreadId::new("thread_plan_yolo"),
            native_session_id: "native_plan_yolo".to_owned(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec!["yolo".to_owned()],
            current_mode: Some("yolo".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });
        assert!(
            yolo_only
                .plan_mode_change(RuntimeMode::FullAccess, InteractionMode::Plan)
                .is_err()
        );
    }

    #[test]
    fn ordered_permission_levels_fail_closed_for_auto_edit_under_approval_required_or_plan() {
        for mode in ["auto_edit", "acceptEdits"] {
            let mut st = SessionState::new(SessionStateInit {
                session_id: SessionId::new("sess_auto_edit"),
                thread_id: ThreadId::new("thread_auto_edit"),
                native_session_id: "native_auto_edit".to_owned(),
                runtime_mode: RuntimeMode::AutoAcceptEdits,
                interaction_mode: InteractionMode::Default,
                lead_gating: None,
                available_modes: vec![mode.to_owned(), "yolo".to_owned()],
                current_mode: Some(mode.to_owned()),
                config_options: Vec::new(),
                initial_model_id: None,
                pending_developer_instructions: None,
                prompt_capabilities: AcpPromptCapabilities::default(),
                lody: LodyCapabilities::default(),
            });

            assert!(
                st.plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Default)
                    .is_err(),
                "{mode} must fail closed under ApprovalRequired without default/ask/manual"
            );
            assert!(
                st.plan_mode_change(RuntimeMode::Auto, InteractionMode::Default)
                    .is_err(),
                "{mode} must fail closed under Auto without default/auto"
            );
            assert!(
                st.plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Plan)
                    .is_err(),
                "{mode} must fail closed under Plan without native plan mode"
            );
            assert!(
                st.record_mode_applied(
                    RuntimeMode::ApprovalRequired,
                    InteractionMode::Default,
                    "default".to_owned(),
                    Some(vec![json!({
                        "id": "mode",
                        "category": "mode",
                        "type": "select",
                        "currentValue": mode,
                        "options": [{"value": mode}, {"value": "default"}]
                    })]),
                )
                .is_err(),
                "remaining in {mode} after switch must fail closed under ApprovalRequired"
            );
        }
    }

    #[test]
    fn cancelled_prompt_waits_for_all_in_flight_prompts_before_settling() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run = RunId::new("run_1");
        st.begin_turn(tid, run.clone()).unwrap();
        st.begin_prompt_steer(&run).unwrap();

        // First prompt returns cancelled while steer prompt is still in flight.
        assert!(
            st.complete_prompt(&run, false, PromptOutcome::Ok(json!({"stopReason": "cancelled"})))
                .is_none()
        );
        assert!(st.is_turn_active());

        // Second prompt completes -> now turn settles as Interrupted/Cancelled.
        let settled = st
            .complete_prompt(&run, true, PromptOutcome::Ok(json!({"stopReason": "end_turn"})))
            .expect("must settle once all in-flight prompts complete");
        assert!(!st.is_turn_active());
        assert!(matches!(
            settled.events.last(),
            Some(ProviderEvent::TurnSettled { summary: Some(s), .. }) if s == "Interrupted"
        ));
    }

    #[test]
    fn record_usage_update_ignores_stale_run_id() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run_a = RunId::new("run_a");
        let run_b = RunId::new("run_b");
        st.begin_turn(tid, run_b.clone()).unwrap();

        let run_b_usage = TokenUsage {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 120,
            context_tokens: Some(4000),
        };
        let stale_usage = TokenUsage {
            input_tokens: 9999,
            output_tokens: 9999,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 19998,
            context_tokens: Some(99999),
        };
        assert_eq!(st.record_usage_update(Some(&run_b), run_b_usage, None), Some(run_b_usage));
        assert_eq!(st.record_usage_update(Some(&run_a), stale_usage, None), None);

        let settled = st
            .settle_turn(Some(&run_b), None, None)
            .expect("settle run_b");
        assert!(matches!(
            settled.events.last(),
            Some(ProviderEvent::TurnSettled { usage: Some(u), .. })
                if u.total_tokens == 120 && u.context_tokens == Some(4000)
        ));
    }

    #[test]
    fn reserve_turn_interrupt_prevents_prompt_promotion() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run1 = RunId::new("run_1");
        let run2 = RunId::new("run_2");

        st.reserve_turn(run1.clone(), InteractionMode::Plan).unwrap();
        // Second turn cannot start while Starting.
        assert!(st.reserve_turn(run2, InteractionMode::Default).is_err());

        // Interrupting during Starting returns None (no session/cancel sent yet).
        assert!(st.interrupt_if_matching(&run1).is_none());

        // Promoting now cancels immediately instead of transitioning to Active.
        match st.promote_starting_to_active(tid, run1).unwrap() {
            PromoteOutcome::Cancelled { settled } => {
                assert!(!st.is_turn_active());
                assert!(matches!(
                    settled.events.last(),
                    Some(ProviderEvent::TurnSettled { summary: Some(s), .. }) if s == "Interrupted"
                ));
            }
            PromoteOutcome::Started { .. } => {
                panic!("interrupted Starting turn must not promote to Active");
            }
        }
    }

    #[test]
    fn failed_steering_prompt_does_not_fail_primary_turn() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run = RunId::new("run_1");
        st.begin_turn(tid, run.clone()).unwrap();
        st.begin_prompt_steer(&run).unwrap();

        // Rejected promptMeta steering request must not poison pending_failure.
        assert!(
            st.complete_prompt(
                &run,
                true,
                PromptOutcome::Err {
                    message: "steer rejected".to_owned(),
                    code: Some("-32602".to_owned()),
                },
            )
            .is_none()
        );
        // Primary prompt succeeds -> turn settles as Completed (TurnSettled), not TurnFailed.
        let settled = st
            .complete_prompt(&run, false, PromptOutcome::Ok(json!({"stopReason": "end_turn"})))
            .expect("settle on primary completion");
        assert!(matches!(
            settled.events.last(),
            Some(ProviderEvent::TurnSettled { summary: None, .. })
        ));
    }

    #[test]
    fn codex_modes_and_unknown_modes_enforce_ordered_levels_fail_closed() {
        let mut st = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_codex"),
            thread_id: ThreadId::new("thread_codex"),
            native_session_id: "native_codex".to_owned(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec![
                "read-only".to_owned(),
                "agent".to_owned(),
                "agent-auto-review".to_owned(),
                "agent-full-access".to_owned(),
            ],
            current_mode: Some("agent-full-access".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });

        let plan = st
            .plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Default)
            .expect("ApprovalRequired lowers to read-only")
            .expect("must switch mode");
        assert_eq!(plan.target_mode, "read-only");

        let mut no_ro = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_codex_noro"),
            thread_id: ThreadId::new("thread_codex_noro"),
            native_session_id: "native_codex_noro".to_owned(),
            runtime_mode: RuntimeMode::AutoAcceptEdits,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec!["agent".to_owned(), "agent-full-access".to_owned()],
            current_mode: Some("agent".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });
        assert!(
            no_ro
                .plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Default)
                .is_err()
        );

        let mut unknown = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_unknown"),
            thread_id: ThreadId::new("thread_unknown"),
            native_session_id: "native_unknown".to_owned(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec!["custom-opaque-mode".to_owned()],
            current_mode: Some("custom-opaque-mode".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });
        assert!(
            unknown
                .plan_mode_change(RuntimeMode::ApprovalRequired, InteractionMode::Default)
                .is_err(),
            "unknown mode must fail closed under ApprovalRequired"
        );

        let mut skip_unknown = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_skip_unknown"),
            thread_id: ThreadId::new("thread_skip_unknown"),
            native_session_id: "native_skip_unknown".to_owned(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec![
                "auto".to_owned(),
                "default".to_owned(),
                "read-only".to_owned(),
                "agent-full-access".to_owned(),
            ],
            current_mode: Some("agent-full-access".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });
        let auto_plan = skip_unknown
            .plan_mode_change(RuntimeMode::Auto, InteractionMode::Default)
            .expect("Auto skips unknown `auto` and selects `default`")
            .expect("must switch mode");
        assert_eq!(auto_plan.target_mode, "default");

        // Unrestricted FullAccess + Default allows ACP v1 custom modes like `code`.
        let mut custom_full = SessionState::new(SessionStateInit {
            session_id: SessionId::new("sess_custom_full"),
            thread_id: ThreadId::new("thread_custom_full"),
            native_session_id: "native_custom_full".to_owned(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lead_gating: None,
            available_modes: vec![
                "ask".to_owned(),
                "architect".to_owned(),
                "code".to_owned(),
            ],
            current_mode: Some("code".to_owned()),
            config_options: Vec::new(),
            initial_model_id: None,
            pending_developer_instructions: None,
            prompt_capabilities: AcpPromptCapabilities::default(),
            lody: LodyCapabilities::default(),
        });
        assert!(
            custom_full
                .plan_mode_change(RuntimeMode::FullAccess, InteractionMode::Default)
                .expect("FullAccess + Default must accept unknown current mode")
                .is_none()
        );
        custom_full
            .record_mode_applied(
                RuntimeMode::FullAccess,
                InteractionMode::Default,
                "code".to_owned(),
                None,
            )
            .expect("FullAccess + Default must accept unknown effective mode");
    }

    #[test]
    fn record_usage_update_accumulates_deltas_across_multi_request_turn() {
        let mut st = make_state(RuntimeMode::Auto, Vec::new());
        let tid = ThreadId::new("thread_1");
        let run = RunId::new("run_1");
        st.begin_turn(tid, run.clone()).unwrap();

        let d1 = TokenUsage {
            input_tokens: 80,
            output_tokens: 20,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 100,
            context_tokens: None,
        };
        let d2 = TokenUsage {
            input_tokens: 150,
            output_tokens: 50,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 200,
            context_tokens: None,
        };
        st.record_usage_update(Some(&run), d1, Some(d1));
        let acc = st.record_usage_update(Some(&run), d2, Some(d2)).unwrap();
        assert_eq!(acc.input_tokens, 230);
        assert_eq!(acc.output_tokens, 70);
        assert_eq!(acc.total_tokens, 300);

        let settled = st
            .complete_prompt(&run, false, PromptOutcome::Ok(json!({"stopReason": "end_turn"})))
            .expect("settle turn");
        assert!(matches!(
            settled.events.last(),
            Some(ProviderEvent::TurnSettled { usage: Some(u), .. }) if u.total_tokens == 300
        ));
    }
}
