//! Background ACP subprocess event/request pump, prompt completion watcher, and guaranteed
//! session registry eviction on exit.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, RwLock, Weak};

use cgear_contracts::adapter::{ProviderEvent, ProviderRateLimitWindow};
use cgear_contracts::ids::{IsoDateTime, ProviderInstanceId, RunId, SessionId};
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};
use tracing::debug;

use crate::protocol::{
    extract_compaction_reason, parse_lody_activity_update, parse_lody_rate_limits_update,
    parse_lody_subagent_event, parse_lody_usage_update, parse_usage,
};
use crate::rpc::{AcpIncomingEvent, AcpRpcConnection, AcpRpcError, json_str};
use crate::session_state::{
    PermissionDecision, PromptOutcome, SessionState, SettledTurn, StreamKind,
    payload_has_explicit_context,
};

pub(crate) type SessionRegistry = Arc<AsyncMutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>;
pub(crate) type WeakSessionRegistry = Weak<AsyncMutex<HashMap<SessionId, Arc<AcpSessionHandle>>>>;

pub(crate) struct AcpSessionHandle {
    pub instance_id: ProviderInstanceId,
    pub conn: Arc<AcpRpcConnection>,
    pub state: Arc<StdMutex<SessionState>>,
    pub events: mpsc::UnboundedSender<ProviderEvent>,
    pub flush_tx: mpsc::UnboundedSender<oneshot::Sender<()>>,
    pub cached_rate_limits: Arc<RwLock<Option<Vec<ProviderRateLimitWindow>>>>,
}

impl AcpSessionHandle {
    pub(crate) fn lock_state(&self) -> std::sync::MutexGuard<'_, SessionState> {
        self.state.lock().expect("ACP session state lock poisoned")
    }

    pub(crate) async fn flush_event_pump(&self) {
        let (tx, rx) = oneshot::channel();
        if self.flush_tx.send(tx).is_ok() {
            let _ = rx.await;
        }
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

pub(crate) fn spawn_prompt_completion(
    handle: Arc<AcpSessionHandle>,
    run_id: RunId,
    key: String,
    rx: oneshot::Receiver<Result<Value, AcpRpcError>>,
) {
    tokio::spawn(async move {
        let result = handle.conn.await_response(&key, rx).await;
        handle.flush_event_pump().await;

        let outcome = match result {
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
        };

        let settled = {
            let mut st = handle.lock_state();
            st.complete_prompt(&run_id, outcome)
        };

        if let Some(settled) = settled {
            handle.dispatch_settled(settled, true).await;
        }
    });
}

pub(crate) fn spawn_event_pump(
    handle: Arc<AcpSessionHandle>,
    incoming_rx: mpsc::UnboundedReceiver<AcpIncomingEvent>,
    flush_rx: mpsc::UnboundedReceiver<oneshot::Sender<()>>,
    sessions: WeakSessionRegistry,
    session_id: SessionId,
) {
    tokio::spawn(async move {
        run_event_pump(handle, incoming_rx, flush_rx, sessions, session_id).await;
    });
}

async fn run_event_pump(
    handle: Arc<AcpSessionHandle>,
    mut incoming_rx: mpsc::UnboundedReceiver<AcpIncomingEvent>,
    mut flush_rx: mpsc::UnboundedReceiver<oneshot::Sender<()>>,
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
            maybe_flush = flush_rx.recv() => {
                if let Some(ack) = maybe_flush {
                    while let Ok(event) = incoming_rx.try_recv() {
                        handle_incoming_event(&handle, event).await;
                    }
                    let _ = ack.send(());
                } else {
                    break;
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

    handle
        .settle_active_turn(None, Some("ACP process exited".into()), None, false)
        .await;
    handle.emit_session_closed_once(Some("process exited".into()));
}

fn emit_compaction_if_negotiated(handle: &Arc<AcpSessionHandle>, payload: &Value) {
    let Some(reason) = extract_compaction_reason(payload) else {
        return;
    };
    let event = {
        let st = handle.lock_state();
        if !st.lody().compaction {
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

async fn handle_incoming_event(handle: &Arc<AcpSessionHandle>, event: AcpIncomingEvent) {
    match event {
        AcpIncomingEvent::Notification { method, params } => match method.as_str() {
            "session/update" => {
                handle_session_update(handle, &params);
                emit_compaction_if_negotiated(handle, &params);
            }
            "usage_update" => {
                let update = params.get("update").unwrap_or(&params);
                emit_usage_update(handle, update);
            }
            "_lody/session/activity_update" => {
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
                let event = {
                    let mut st = handle.lock_state();
                    if !st.lody().usage {
                        return;
                    }
                    let session_id = st.session_id().clone();
                    let thread_id = st.thread_id().clone();
                    let active_run_id = st.active_run_id();
                    let has_explicit_context = payload_has_explicit_context(&params);
                    let mut ev =
                        parse_lody_usage_update(session_id, thread_id, active_run_id, &params);
                    if let Some(ProviderEvent::UsageUpdated { usage, .. }) = ev.as_mut()
                        && let Some(merged) = st.record_usage_update(*usage, has_explicit_context)
                    {
                        *usage = merged;
                    }
                    ev
                };
                if let Some(ev) = event {
                    let _ = handle.events.send(ev);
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
                emit_compaction_if_negotiated(handle, &params);
                debug!(method, "ignoring unhandled ACP notification");
            }
        },
        AcpIncomingEvent::Request { id, method, params } => {
            if method == "session/request_permission" {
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
    let has_explicit_context = payload_has_explicit_context(update);
    let event = {
        let mut st = handle.lock_state();
        st.record_usage_update(usage, has_explicit_context)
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
