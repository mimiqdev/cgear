//! Background ACP subprocess event/request pump, prompt completion watcher, and guaranteed
//! session registry eviction on exit.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, RwLock, Weak};
use std::time::Duration;

use cgear_contracts::adapter::{ProviderEvent, ProviderRateLimitWindow};
use cgear_contracts::ids::{IsoDateTime, ProviderInstanceId, RunId, SessionId};
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc, oneshot};
use tracing::debug;

use crate::protocol::{
    extract_compaction_reason, parse_lody_activity_update, parse_lody_rate_limits_update,
    parse_lody_subagent_event, parse_lody_usage_update, parse_usage, session_id_matches_params,
};
use cgear_acp_rpc::{AcpIncomingEvent, AcpRpcConnection, AcpRpcError, json_str};
use crate::session_state::{PermissionDecision, PromptOutcome, SessionState, SettledTurn, StreamKind};

const EOF_PROMPT_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct PromptCompletion {
    pub run_id: RunId,
    pub is_steering: bool,
    pub outcome: PromptOutcome,
}

pub(crate) type SessionRegistry = Arc<AsyncMutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>;
pub(crate) type WeakSessionRegistry = Weak<AsyncMutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>;

pub(crate) struct AcpSessionHandle {
    pub instance_id: ProviderInstanceId,
    pub conn: Arc<AcpRpcConnection>,
    pub state: Arc<StdMutex<SessionState>>,
    pub events: mpsc::UnboundedSender<ProviderEvent>,
    pub prompt_done_tx: mpsc::UnboundedSender<PromptCompletion>,
    pub turn_state_notify: Arc<Notify>,
    pub cached_rate_limits: Arc<RwLock<Option<Vec<ProviderRateLimitWindow>>>>,
}

impl AcpSessionHandle {
    pub(crate) fn lock_state(&self) -> std::sync::MutexGuard<'_, SessionState> {
        self.state.lock().expect("ACP session state lock poisoned")
    }

    pub(crate) fn notify_turn_state_changed(&self) {
        self.turn_state_notify.notify_waiters();
    }

    pub(crate) async fn dispatch_settled(
        &self,
        settled: SettledTurn,
        cancel_pending_on_wire: bool,
    ) {
        if cancel_pending_on_wire {
            for native_id in settled.cancel_ids {
                let _ = self
                    .conn
                    .respond(native_id, json!({ "outcome": { "outcome": "cancelled" } }))
                    .await;
            }
        }
        for event in settled.events {
            let _ = self.events.send(event);
        }
    }

    pub(crate) async fn settle_active_turn(
        &self,
        expected_run_id: Option<&RunId>,
        failure: Option<String>,
        code: Option<String>,
        cancel_pending_on_wire: bool,
    ) {
        let settled = {
            let mut st = self.lock_state();
            st.settle_turn(expected_run_id, failure, code)
        };
        if let Some(settled) = settled {
            self.notify_turn_state_changed();
            self.dispatch_settled(settled, cancel_pending_on_wire).await;
        }
    }

    pub(crate) fn emit_session_closed_once(&self, reason: Option<String>) {
        let events = {
            let mut st = self.lock_state();
            st.take_session_closed_events(reason)
        };
        if let Some(events) = events {
            for event in events {
                let _ = self.events.send(event);
            }
        }
    }
}

pub(crate) fn prompt_outcome_from_rpc(result: Result<Value, AcpRpcError>) -> PromptOutcome {
    match result {
        Ok(resp) => PromptOutcome::Ok(resp),
        Err(err) => {
            let code = match &err {
                AcpRpcError::Remote { code, .. } => code.map(|c| c.to_string()),
                _ => None,
            };
            PromptOutcome::Err {
                message: err.to_string(),
                code,
            }
        }
    }
}

pub(crate) fn spawn_prompt_completion(
    handle: Arc<AcpSessionHandle>,
    run_id: RunId,
    is_steering: bool,
    key: String,
    rx: oneshot::Receiver<Result<Value, AcpRpcError>>,
) {
    tokio::spawn(async move {
        let result = handle.conn.await_response(&key, rx).await;
        let outcome = prompt_outcome_from_rpc(result);

        // Route prompt settlement through the event pump so preceding notifications
        // and valid responses arriving right before stdout EOF settle in order.
        let _ = handle.prompt_done_tx.send(PromptCompletion {
            run_id,
            is_steering,
            outcome,
        });
    });
}

pub(crate) fn spawn_event_pump(
    handle: Arc<AcpSessionHandle>,
    incoming_rx: mpsc::UnboundedReceiver<AcpIncomingEvent>,
    prompt_done_rx: mpsc::UnboundedReceiver<PromptCompletion>,
    sessions: WeakSessionRegistry,
    session_id: SessionId,
) {
    tokio::spawn(async move {
        run_event_pump(handle, incoming_rx, prompt_done_rx, sessions, session_id).await;
    });
}

async fn apply_prompt_completion(
    handle: &Arc<AcpSessionHandle>,
    incoming_rx: &mut mpsc::UnboundedReceiver<AcpIncomingEvent>,
    done: PromptCompletion,
    cancel_pending_on_wire: bool,
) {
    while let Ok(event) = incoming_rx.try_recv() {
        handle_incoming_event(handle, event).await;
    }
    let settled =
        handle
            .lock_state()
            .complete_prompt(&done.run_id, done.is_steering, done.outcome);
    if let Some(settled) = settled {
        handle.notify_turn_state_changed();
        handle.dispatch_settled(settled, cancel_pending_on_wire).await;
    }
}

async fn run_event_pump(
    handle: Arc<AcpSessionHandle>,
    mut incoming_rx: mpsc::UnboundedReceiver<AcpIncomingEvent>,
    mut prompt_done_rx: mpsc::UnboundedReceiver<PromptCompletion>,
    sessions: WeakSessionRegistry,
    session_id: SessionId,
) {
    loop {
        tokio::select! {
            biased;
            maybe_event = incoming_rx.recv() => {
                match maybe_event {
                    Some(event) => handle_incoming_event(&handle, event).await,
                    None => break,
                }
            }
            maybe_done = prompt_done_rx.recv() => {
                if let Some(done) = maybe_done {
                    apply_prompt_completion(&handle, &mut incoming_rx, done, true).await;
                }
            }
        }
    }

    if let Some(sessions) = sessions.upgrade() {
        let mut map = sessions.lock().await;
        if map
            .get(&session_id)
            .is_some_and(|live| Arc::ptr_eq(live, &handle))
        {
            map.remove(&session_id);
        }
    }

    // Drain any already-ready prompt completions (e.g. response followed immediately by EOF)
    // before falling back to an EOF failure for turns that never received a response.
    let deadline = tokio::time::Instant::now() + EOF_PROMPT_DRAIN_TIMEOUT;
    loop {
        let notified = handle.turn_state_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        while let Ok(done) = prompt_done_rx.try_recv() {
            apply_prompt_completion(&handle, &mut incoming_rx, done, false).await;
        }
        if !handle.lock_state().is_turn_active() {
            break;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let wait_res = tokio::time::timeout(remaining, async {
            tokio::select! {
                biased;
                maybe_done = prompt_done_rx.recv() => maybe_done,
                () = notified => None,
            }
        })
        .await;
        match wait_res {
            Ok(Some(done)) => {
                apply_prompt_completion(&handle, &mut incoming_rx, done, false).await;
            }
            Ok(None) => continue,
            Err(_) => break,
        }
    }

    handle
        .settle_active_turn(None, Some("ACP process exited".into()), None, false)
        .await;
    handle.emit_session_closed_once(Some("process exited".into()));
}

fn emit_compaction_if_negotiated(handle: &Arc<AcpSessionHandle>, params: &Value, tool_call_id: &str) {
    let Some(reason) = extract_compaction_reason(params) else {
        return;
    };
    let event = {
        let mut st = handle.lock_state();
        if !st.lody().compaction || !st.mark_compaction_emitted(tool_call_id) {
            return;
        }
        ProviderEvent::ContextCompacted {
            session_id: st.session_id().clone(),
            thread_id: st.thread_id().clone(),
            run_id: st.active_run_id(),
            reason,
            compacted_at: IsoDateTime::now(),
        }
    };
    let _ = handle.events.send(event);
}

fn session_id_matches(handle: &Arc<AcpSessionHandle>, params: &Value) -> bool {
    let expected = handle.lock_state().native_session_id().to_owned();
    session_id_matches_params(&expected, params)
}

async fn handle_incoming_event(handle: &Arc<AcpSessionHandle>, event: AcpIncomingEvent) {
    match event {
        AcpIncomingEvent::Notification { method, params, .. } => match method.as_str() {
            "session/update" => {
                if !session_id_matches(handle, &params) {
                    debug!("dropping session/update with mismatched sessionId");
                    return;
                }
                handle_session_update(handle, &params);
            }
            "usage_update" => {
                if !session_id_matches(handle, &params) {
                    debug!("dropping usage_update with mismatched sessionId");
                    return;
                }
                let update = params.get("update").unwrap_or(&params);
                emit_usage_update(handle, update);
            }
            "_lody/session/activity_update" => {
                if !session_id_matches(handle, &params) {
                    return;
                }
                let event = {
                    let st = handle.lock_state();
                    if !st.lody().session_activity {
                        return;
                    }
                    parse_lody_activity_update(
                        st.session_id().clone(),
                        st.thread_id().clone(),
                        &params,
                    )
                };
                if let Some(ev) = event {
                    let _ = handle.events.send(ev);
                }
            }
            "_lody/session/usage_update" => {
                if !session_id_matches(handle, &params) {
                    return;
                }
                let event = {
                    let mut st = handle.lock_state();
                    if !st.lody().usage {
                        return;
                    }
                    let session_id = st.session_id().clone();
                    let thread_id = st.thread_id().clone();
                    let active_run_id = st.active_run_id();
                    let mut ev =
                        parse_lody_usage_update(session_id, thread_id, active_run_id.clone(), &params);
                    if let Some(ProviderEvent::UsageUpdated {
                        usage,
                        delta,
                        run_id,
                        ..
                    }) = ev.as_mut()
                    {
                        if let Some(rid) = run_id.as_ref()
                            && active_run_id.as_ref().is_some_and(|active| active != rid)
                        {
                            // Drop stale usage event from an older run instead of forwarding.
                            return;
                        }
                        if let Some(merged) =
                            st.record_usage_update(run_id.as_ref(), *usage, *delta)
                            && delta.is_none()
                        {
                            *usage = merged;
                        }
                    }
                    ev
                };
                if let Some(ev) = event {
                    let _ = handle.events.send(ev);
                }
            }
            "_lody/session/steer_applied" => {
                if !session_id_matches(handle, &params) {
                    return;
                }
                if let Some(steer_id) = json_str(&params, "steerId") {
                    handle.lock_state().ack_steer_applied(steer_id);
                }
            }
            "_lody/rate_limits/update" => {
                if !handle.lock_state().lody().rate_limits {
                    return;
                }
                if let Some((windows, ev)) =
                    parse_lody_rate_limits_update(handle.instance_id.clone(), &params)
                {
                    if let Ok(mut guard) = handle.cached_rate_limits.write() {
                        *guard = Some(windows);
                    }
                    let _ = handle.events.send(ev);
                }
            }
            "_lody/subagents/event" => {
                if !session_id_matches(handle, &params) {
                    return;
                }
                let event = {
                    let st = handle.lock_state();
                    if !st.lody().subagent_events {
                        return;
                    }
                    parse_lody_subagent_event(
                        st.session_id().clone(),
                        st.thread_id().clone(),
                        &params,
                    )
                };
                if let Some(ev) = event {
                    let _ = handle.events.send(ev);
                }
            }
            _ => {
                debug!(method, "ignoring unhandled ACP notification");
            }
        },
        AcpIncomingEvent::Request { id, method, params, .. } => {
            if method == "session/request_permission" {
                if !session_id_matches(handle, &params) {
                    debug!("cancelling session/request_permission with mismatched sessionId");
                    let _ = handle
                        .conn
                        .respond(id, json!({ "outcome": { "outcome": "cancelled" } }))
                        .await;
                    return;
                }
                let decision = handle.lock_state().decide_permission_request(id, &params);
                match decision {
                    PermissionDecision::Respond { native_id, body } => {
                        let _ = handle.conn.respond(native_id, body).await;
                    }
                    PermissionDecision::Emit(ev) => {
                        let _ = handle.events.send(ev);
                    }
                }
            } else {
                let _ = handle
                    .conn
                    .respond_error(id, -32601, &format!("Method not implemented: {method}"))
                    .await;
            }
        }
    }
}

fn emit_usage_update(handle: &Arc<AcpSessionHandle>, update: &Value) {
    let Some(usage) = parse_usage(update) else {
        return;
    };
    let event = {
        let mut st = handle.lock_state();
        st.record_usage_update(None, usage, None)
            .map(|recorded| ProviderEvent::UsageUpdated {
                session_id: st.session_id().clone(),
                thread_id: st.thread_id().clone(),
                run_id: st.active_run_id(),
                usage: recorded,
                model_usage: None,
                delta: None,
                scope_id: None,
            })
    };
    if let Some(ev) = event {
        let _ = handle.events.send(ev);
    }
}

fn extract_chunk_text(update: &Value) -> Option<String> {
    let content = update.get("content")?;
    if let Some(text) = json_str(content, "text") {
        return Some(text.to_owned());
    }
    content.as_str().map(ToOwned::to_owned)
}

fn handle_session_update(handle: &Arc<AcpSessionHandle>, params: &Value) {
    let Some(update) = params.get("update") else {
        return;
    };
    let Some(kind) = json_str(update, "sessionUpdate") else {
        return;
    };

    match kind {
        "usage_update" => emit_usage_update(handle, update),
        "config_option_update" => {
            if let Some(opts) = update.get("configOptions").and_then(Value::as_array) {
                handle.lock_state().update_config_options(opts.clone());
            }
        }
        "current_mode_update" => {
            if let Some(mode_id) = json_str(update, "currentModeId") {
                handle.lock_state().update_current_mode(mode_id.to_owned());
            }
        }
        "agent_message_chunk" | "agent_thought_chunk" => {
            // Capture native turn boundary BEFORE filtering empty text chunks (pi-connection.ts emits empty turn-boundary chunks).
            if kind == "agent_message_chunk"
                && let Some(turn_id) = update
                    .pointer("/_meta/lody/turnId")
                    .or_else(|| params.pointer("/_meta/lody/turnId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                handle.lock_state().record_native_turn_id(turn_id.to_owned());
            }
            let Some(delta) = extract_chunk_text(update).filter(|d| !d.is_empty()) else {
                return;
            };
            let stream_kind = if kind == "agent_message_chunk" {
                StreamKind::Message
            } else {
                StreamKind::Reasoning
            };
            let event = handle.lock_state().emit_stream_chunk(stream_kind, delta);
            if let Some(ev) = event {
                let _ = handle.events.send(ev);
            }
        }
        "tool_call" | "tool_call_update" => {
            let Some(native_id) = json_str(update, "toolCallId") else {
                return;
            };
            let events = handle
                .lock_state()
                .apply_tool_call_update(native_id, update);
            for ev in events {
                let _ = handle.events.send(ev);
            }
            emit_compaction_if_negotiated(handle, params, native_id);
        }
        "plan" => {
            let entries = update.get("entries").cloned().unwrap_or_else(|| json!([]));
            let event = handle.lock_state().apply_plan_update(entries);
            if let Some(ev) = event {
                let _ = handle.events.send(ev);
            }
        }
        _ => {
            debug!(session_update = kind, "ignoring unhandled ACP session update");
        }
    }
}
