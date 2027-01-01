use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::Duration;

use cgear_contracts::adapter::{
    NativeForkAtTurnRequest, ProviderAdapter, ProviderAdapterError, ProviderEvent,
    ProviderInterruptTurnInput, ProviderOpenSessionInput, ProviderRespondRequestInput,
    ProviderRuntimePolicy, ProviderStartTurnInput, ProviderSteerTurnInput, ProviderTurnMessage,
    SessionActivityState, SessionOpenDisposition, SubagentEventKind,
};
use cgear_contracts::ids::{ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{Actor, ApprovalDecision, CreationSource, ToolCallStatus};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::{
    ModelSelection, ProviderCapabilitiesSource, ProviderDriverKind,
};
use cgear_provider_acp::{AcpAdapterConfig, AcpProviderAdapter};
use tokio::sync::mpsc;

fn write_fake_acp_script(name: &str, body: &str) -> (PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "cgear-provider-acp-test-{name}-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    let script = dir.join("fake-acp.py");
    fs::write(&script, body).expect("write fake acp script");
    let mut perms = fs::metadata(&script).expect("stat script").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script, perms).expect("chmod script");
    (dir, script)
}

fn runtime_policy(cwd: &str, runtime_mode: RuntimeMode) -> ProviderRuntimePolicy {
    ProviderRuntimePolicy {
        runtime_mode,
        interaction_mode: InteractionMode::Default,
        cwd: Some(cwd.to_owned()),
        max_runtime_mode: None,
        env: BTreeMap::new(),
        lead_gating: None,
        isolate_external_mcp: false,
    }
}

fn model_selection(instance_id: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

async fn recv_until<F>(
    rx: &mut mpsc::UnboundedReceiver<ProviderEvent>,
    timeout: Duration,
    mut predicate: F,
) -> ProviderEvent
where
    F: FnMut(&ProviderEvent) -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            panic!("timed out waiting for expected ProviderEvent");
        }
        let ev = tokio::time::timeout(remaining, rx.recv())
            .await
            .expect("timeout waiting for event")
            .expect("event channel closed unexpectedly");
        if predicate(&ev) {
            return ev;
        }
    }
}

const STANDARD_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

lock = threading.Lock()
pending_prompt_id = None
pending_perm_response = None
perm_event = threading.Event()

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentInfo": {"name": "std-fake", "version": "1.0.0"},
                "agentCapabilities": {
                    "loadSession": True,
                    "promptCapabilities": {"image": False}
                }
            }
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "sessionId": "std-sess-1",
                "models": {
                    "currentModelId": "std-model-a",
                    "availableModels": [
                        {"modelId": "std-model-a", "name": "Std Model A"}
                    ]
                }
            }
        })
    elif method == "session/prompt":
        prompt_text = params["prompt"][0]["text"]
        if prompt_text == "wait-cancel":
            pending_prompt_id = req_id
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "std-sess-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "working..."}
                    }
                }
            })
        else:
            def run_turn(pid):
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "std-sess-1",
                        "update": {
                            "sessionUpdate": "agent_thought_chunk",
                            "content": {"type": "text", "text": "thinking"}
                        }
                    }
                })
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "std-sess-1",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": "hello "}
                        }
                    }
                })
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "std-sess-1",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "tc-1",
                            "kind": "execute",
                            "title": "bash",
                            "status": "in_progress",
                            "rawInput": {"command": "echo hi"}
                        }
                    }
                })
                send({
                    "jsonrpc": "2.0",
                    "id": 9001,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "std-sess-1",
                        "toolCall": {
                            "toolCallId": "tc-1",
                            "kind": "execute",
                            "title": "Run echo hi",
                            "rawInput": {"command": "echo hi"}
                        },
                        "options": [
                            {"optionId": "allow_1", "kind": "allow_once", "name": "Allow once"},
                            {"optionId": "reject_1", "kind": "reject_once", "name": "Reject once"}
                        ]
                    }
                })
                perm_event.wait(timeout=5)
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "std-sess-1",
                        "update": {
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": "tc-1",
                            "status": "completed",
                            "rawOutput": {"exitCode": 0, "stdout": "hi"}
                        }
                    }
                })
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "std-sess-1",
                        "update": {
                            "sessionUpdate": "usage_update",
                            "used": 1200,
                            "size": 128000
                        }
                    }
                })
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "std-sess-1",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": "done"}
                        }
                    }
                })
                send({
                    "jsonrpc": "2.0",
                    "id": pid,
                    "result": {"stopReason": "end_turn"}
                })
            threading.Thread(target=run_turn, args=(req_id,), daemon=True).start()
    elif method == "session/cancel":
        if pending_prompt_id is not None:
            pid = pending_prompt_id
            pending_prompt_id = None
            send({
                "jsonrpc": "2.0",
                "id": pid,
                "result": {"stopReason": "cancelled"}
            })
    elif method is None and req_id == 9001:
        pending_perm_response = msg.get("result")
        perm_event.set()
"#;

#[tokio::test]
async fn standard_acp_agent_full_lifecycle_without_lody() {
    let (dir, script) = write_fake_acp_script("std", STANDARD_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-std"), script.to_string_lossy())
            .with_display_name("Standard ACP"),
    );

    assert_eq!(adapter.driver(), ProviderDriverKind::Acp);
    assert_eq!(
        adapter.capabilities().source,
        Some(ProviderCapabilitiesSource::Static)
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_std");
    let tid = ThreadId::new("thread_std");
    let opened = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-std", "std-model-a"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open standard ACP session");

    assert_eq!(opened.native_thread_id, "std-sess-1");
    assert_eq!(opened.disposition, SessionOpenDisposition::Created);

    let caps = adapter.capabilities();
    assert_eq!(caps.source, Some(ProviderCapabilitiesSource::Negotiated));
    assert!(caps.sessions.can_resume_after_restart);
    assert!(!caps.turns.supports_active_steering);
    assert!(!caps.turns.steering_applied_ack);
    assert!(!caps.structured_usage);
    assert!(!caps.rate_limits);
    assert!(!caps.emits_compaction_signal);
    assert!(!caps.session_activity);
    assert!(!caps.subagent_events);
    assert!(!caps.native_fork_at_turn);

    assert_eq!(adapter.query_rate_limits().await.unwrap(), None);

    let run1 = RunId::new("run_1");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run1.clone(),
            model_selection: model_selection("acp-std", "std-model-a"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "run demo".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn 1");

    // Undeclared steering must return Unsupported so C-Gear falls back to queue.
    let steer_err = adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run1.clone(),
            message: ProviderTurnMessage {
                text: "steer me".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect_err("undeclared steering must fail");
    assert!(matches!(steer_err, ProviderAdapterError::Unsupported(_)));

    let fork_err = adapter
        .native_fork_at_turn(NativeForkAtTurnRequest {
            source_session_id: Some(sid.clone()),
            source_native_thread_id: "std-sess-1".to_owned(),
            target_thread_id: ThreadId::new("thread_fork"),
            up_to_run_id: None,
            up_to_native_turn_id: None,
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            model_selection: model_selection("acp-std", "std-model-a"),
        })
        .await
        .expect_err("undeclared forkAtTurn must fail");
    assert!(matches!(fork_err, ProviderAdapterError::Unsupported(_)));

    let mut saw_reasoning = false;
    let mut saw_text = false;
    let mut saw_tool_start = false;
    let mut saw_tool_done = false;
    let mut saw_usage_ctx = false;
    let mut settled = false;

    while !settled {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::ReasoningDelta { delta, .. } if delta == "thinking" => {
                saw_reasoning = true;
            }
            ProviderEvent::TextDelta { delta, .. } if delta.contains("hello") || delta.contains("done") => {
                saw_text = true;
            }
            ProviderEvent::ToolCallStarted { tool_name, .. } if tool_name == "bash" => {
                saw_tool_start = true;
            }
            ProviderEvent::ToolCallCompleted { status, exit_code, .. } => {
                assert_eq!(status, ToolCallStatus::Completed);
                assert_eq!(exit_code, Some(0));
                saw_tool_done = true;
            }
            ProviderEvent::RuntimeRequestOpened { request_id, .. } => {
                adapter
                    .respond_to_request(ProviderRespondRequestInput {
                        session_id: sid.clone(),
                        request_id,
                        native_request_id: None,
                        decision: Some(ApprovalDecision::Accept),
                        feedback: None,
                        answers: None,
                    })
                    .await
                    .expect("approve permission request");
            }
            ProviderEvent::UsageUpdated { usage, .. } => {
                if usage.context_tokens == Some(1200) && usage.total_tokens == 0 {
                    saw_usage_ctx = true;
                }
            }
            ProviderEvent::TurnSettled { .. } => {
                settled = true;
            }
            _ => {}
        }
    }

    assert!(saw_reasoning);
    assert!(saw_text);
    assert!(saw_tool_start);
    assert!(saw_tool_done);
    assert!(saw_usage_ctx);

    // Verify cancellation via session/cancel
    let run2 = RunId::new("run_2");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run2.clone(),
            model_selection: model_selection("acp-std", "std-model-a"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "wait-cancel".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn 2");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta.contains("working"))
    })
    .await;

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run2,
        })
        .await
        .expect("interrupt turn");

    let cancel_ev = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    match cancel_ev {
        ProviderEvent::TurnSettled { summary, .. } => {
            assert_eq!(summary.as_deref(), Some("Interrupted"));
        }
        _ => unreachable!(),
    }

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const LODY_METHOD_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

lock = threading.Lock()
prompt_id = None

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentInfo": {"name": "lody-fake", "version": "1.0.0"},
                "agentCapabilities": {
                    "loadSession": True,
                    "_meta": {
                        "lody": {
                            "steering": {"version": 1, "transport": "method"},
                            "usage": {"version": 1},
                            "rateLimits": {"version": 1},
                            "compaction": {"version": 1},
                            "sessionActivity": {"version": 1},
                            "subagentEvents": {"version": 1},
                            "forkAtTurn": {"version": 1}
                        }
                    }
                }
            }
        })
    elif method == "session/new":
        origin = ((params.get("_meta") or {}).get("lody") or {}).get("worktreeProject", {}).get("originProjectPath")
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": f"lody-sess:{origin or 'none'}"}
        })
    elif method == "session/fork":
        up_to = params.get("upToTurnId") or "latest"
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": f"lody-forked:{up_to}"}
        })
    elif method == "session/prompt":
        prompt_id = req_id
        send({
            "jsonrpc": "2.0",
            "method": "_lody/session/activity_update",
            "params": {"state": "requires_action", "backgroundTaskCount": 2}
        })
        send({
            "jsonrpc": "2.0",
            "method": "_lody/session/usage_update",
            "params": {
                "usage": {
                    "inputTokens": 200,
                    "outputTokens": 50,
                    "totalTokens": 250,
                    "contextTokens": 1800
                },
                "modelUsage": {
                    "kimi-k2": {"inputTokens": 200, "outputTokens": 50, "totalTokens": 250}
                },
                "delta": {"inputTokens": 20, "outputTokens": 5, "totalTokens": 25},
                "scopeId": "main"
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "_lody/rate_limits/update",
            "params": {
                "windows": [
                    {
                        "windowId": "kimi:5h",
                        "label": "5h",
                        "usedPercent": 42.5,
                        "remaining": 57,
                        "limit": 100,
                        "resetsAt": "2027-01-01T15:00:00Z",
                        "status": "ok"
                    }
                ]
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "_lody/subagents/event",
            "params": {
                "runId": "sub-1",
                "kind": "progress",
                "label": "researcher",
                "status": "running",
                "summary": "scanning files"
            }
        })
        # started phase must NOT emit ContextCompacted
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "_meta": {"lody": {"activity": {"type": "compaction", "phase": "started"}}},
                "update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "compacting"}}
            }
        })
        # completed phase MUST emit ContextCompacted
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "_meta": {"lody": {"activity": {"type": "compaction", "phase": "completed", "reason": "auto"}}},
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "ready"}}
            }
        })
    elif method == "_lody/session/steer":
        steer_text = params.get("text", "")
        send({"jsonrpc": "2.0", "id": req_id, "result": {"applied": True}})
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"text": f"steered:{steer_text}"}
                }
            }
        })
        if prompt_id is not None:
            pid = prompt_id
            prompt_id = None
            send({"jsonrpc": "2.0", "id": pid, "result": {"stopReason": "end_turn", "turnId": "lody-turn-7"}})
"#;

#[tokio::test]
async fn lody_v1_agent_negotiates_capabilities_and_maps_all_extensions() {
    let (dir, script) = write_fake_acp_script("lody", LODY_METHOD_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-kimi"), script.to_string_lossy())
            .with_display_name("Kimi ACP")
            .with_origin_project_path(Some("/repo/origin".to_owned())),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_lody");
    let tid = ThreadId::new("thread_lody");
    let opened = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-kimi", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open lody ACP session");

    assert_eq!(opened.native_thread_id, "lody-sess:/repo/origin");

    let caps = adapter.capabilities();
    assert_eq!(caps.source, Some(ProviderCapabilitiesSource::Negotiated));
    assert!(caps.turns.supports_active_steering);
    assert!(caps.turns.steering_applied_ack);
    assert!(caps.structured_usage);
    assert!(caps.rate_limits);
    assert!(caps.emits_compaction_signal);
    assert!(caps.session_activity);
    assert!(caps.subagent_events);
    assert!(caps.native_fork_at_turn);

    let run = RunId::new("run_lody");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-kimi", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "go".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    let mut saw_activity = false;
    let mut saw_usage = false;
    let mut saw_rate_limit = false;
    let mut saw_subagent = false;
    let mut compaction_count = 0usize;

    while !(saw_activity && saw_usage && saw_rate_limit && saw_subagent && compaction_count == 1) {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::SessionActivityChanged {
                state,
                background_task_count,
                ..
            } => {
                assert_eq!(state, SessionActivityState::RequiresAction);
                assert_eq!(background_task_count, 2);
                saw_activity = true;
            }
            ProviderEvent::UsageUpdated {
                usage,
                model_usage,
                delta,
                scope_id,
                ..
            } => {
                assert_eq!(usage.context_tokens, Some(1800));
                assert_eq!(usage.total_tokens, 250);
                assert!(model_usage.as_ref().is_some_and(|m| m.contains_key("kimi-k2")));
                assert_eq!(delta.as_ref().map(|d| d.total_tokens), Some(25));
                assert_eq!(scope_id.as_deref(), Some("main"));
                saw_usage = true;
            }
            ProviderEvent::RateLimitsUpdated { windows, .. } => {
                assert_eq!(windows.len(), 1);
                assert_eq!(windows[0].window_id, "kimi:5h");
                saw_rate_limit = true;
            }
            ProviderEvent::SubagentEvent {
                run_id,
                kind,
                label,
                ..
            } => {
                assert_eq!(run_id, "sub-1");
                assert_eq!(kind, SubagentEventKind::Progress);
                assert_eq!(label.as_deref(), Some("researcher"));
                saw_subagent = true;
            }
            ProviderEvent::ContextCompacted { reason, .. } => {
                assert_eq!(reason.as_deref(), Some("auto"));
                compaction_count += 1;
            }
            _ => {}
        }
    }

    let cached_limits = adapter
        .query_rate_limits()
        .await
        .expect("query rate limits")
        .expect("rate limits cached");
    assert_eq!(cached_limits.len(), 1);
    assert_eq!(cached_limits[0].used_percent, Some(42.5));

    // Steering via `_lody/session/steer`
    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            message: ProviderTurnMessage {
                text: "focus".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect("method steer succeeds");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "steered:focus")
    })
    .await;
    let settled_ev = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    let emitted_turn_id = match settled_ev {
        ProviderEvent::TurnSettled { native_turn_id, .. } => {
            assert_eq!(native_turn_id.as_deref(), Some("lody-turn-7"));
            native_turn_id.expect("emitted native_turn_id")
        }
        _ => unreachable!(),
    };

    // Historical fork without a recorded native_turn_id must fail closed with Unsupported.
    let missing_turn_err = adapter
        .native_fork_at_turn(NativeForkAtTurnRequest {
            source_session_id: Some(sid.clone()),
            source_native_thread_id: opened.native_thread_id.clone(),
            target_thread_id: ThreadId::new("thread_forked_bad"),
            up_to_run_id: Some(run.clone()),
            up_to_native_turn_id: None,
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            model_selection: model_selection("acp-kimi", "default"),
        })
        .await
        .expect_err("historical fork without native_turn_id must return Unsupported");
    assert!(matches!(missing_turn_err, ProviderAdapterError::Unsupported(_)));

    // Native forkAtTurn via `session/fork` using the captured native_turn_id.
    let forked = adapter
        .native_fork_at_turn(NativeForkAtTurnRequest {
            source_session_id: Some(sid.clone()),
            source_native_thread_id: opened.native_thread_id.clone(),
            target_thread_id: ThreadId::new("thread_forked"),
            up_to_run_id: Some(run),
            up_to_native_turn_id: Some(emitted_turn_id),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            model_selection: model_selection("acp-kimi", "default"),
        })
        .await
        .expect("native forkAtTurn succeeds");
    assert_eq!(forked.native_thread_id, "lody-forked:lody-turn-7");

    // Closing resets sessionActivity to Idle / 0 background tasks before SessionClosed
    adapter.close_session(&sid).await.expect("close session");
    let reset = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            ProviderEvent::SessionActivityChanged {
                state: SessionActivityState::Idle,
                background_task_count: 0,
                ..
            }
        )
    })
    .await;
    assert!(matches!(reset, ProviderEvent::SessionActivityChanged { .. }));
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::SessionClosed { .. })
    })
    .await;

    let _ = fs::remove_dir_all(&dir);
}

const LODY_PROMPT_META_AND_V2_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "_meta": {
                        "lody": {
                            "steering": {"version": 1, "transport": "promptMeta"},
                            "usage": {"version": 2},
                            "rateLimits": {"version": "1"},
                            "compaction": {"version": 1.0},
                            "sessionActivity": {"version": 2},
                            "subagentEvents": {"version": True},
                            "forkAtTurn": {"version": 99}
                        }
                    }
                }
            }
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "pm-sess-1"}
        }), flush=True)
    elif method == "session/prompt":
        is_steer = bool(((params.get("_meta") or {}).get("lody") or {}).get("steer"))
        # Emit notifications for rejected v2 extensions; adapter must drop them.
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "_lody/session/activity_update",
            "params": {"state": "running", "backgroundTaskCount": 9}
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "_lody/rate_limits/update",
            "params": {"windows": [{"windowId": "bad"}]}
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "_lody/subagents/event",
            "params": {"runId": "bad", "kind": "progress"}
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "_meta": {"lody": {"activity": {"type": "compaction", "phase": "completed"}}},
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"text": "steer-ok" if is_steer else "turn-ok"}
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"stopReason": "end_turn"}
        }), flush=True)
"#;

#[tokio::test]
async fn lody_prompt_meta_steering_and_unknown_version_rejection() {
    let (dir, script) = write_fake_acp_script("prompt-meta", LODY_PROMPT_META_AND_V2_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-omp"),
        script.to_string_lossy(),
    ));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_pm");
    let tid = ThreadId::new("thread_pm");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-omp", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::FullAccess),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open promptMeta session");

    let caps = adapter.capabilities();
    assert_eq!(caps.source, Some(ProviderCapabilitiesSource::Negotiated));
    assert!(caps.turns.supports_active_steering);
    assert!(!caps.turns.steering_applied_ack);
    assert!(!caps.structured_usage);
    assert!(!caps.rate_limits);
    assert!(!caps.emits_compaction_signal);
    assert!(!caps.session_activity);
    assert!(!caps.subagent_events);
    assert!(!caps.native_fork_at_turn);

    let run = RunId::new("run_pm");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-omp", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::FullAccess),
            message: ProviderTurnMessage {
                text: "start".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
            message: ProviderTurnMessage {
                text: "redirect".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect("promptMeta steer succeeds");

    let mut saw_steer_ok = false;
    let mut settled = false;
    while !settled {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::SessionActivityChanged { .. } => {
                panic!("rejected v2 sessionActivity must not emit events");
            }
            ProviderEvent::RateLimitsUpdated { .. } => {
                panic!("rejected string v1 rateLimits must not emit events");
            }
            ProviderEvent::SubagentEvent { .. } => {
                panic!("rejected bool subagentEvents must not emit events");
            }
            ProviderEvent::ContextCompacted { .. } => {
                panic!("rejected float 1.0 compaction must not emit events");
            }
            ProviderEvent::TextDelta { delta, .. } if delta == "steer-ok" => {
                saw_steer_ok = true;
            }
            ProviderEvent::TurnSettled { .. } => {
                settled = true;
            }
            _ => {}
        }
    }
    assert!(saw_steer_ok);

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const EXIT_WITH_ACTIVITY_SCRIPT: &str = r#"#!/usr/bin/env python3
import json, sys, time

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "_meta": {"lody": {"sessionActivity": {"version": 1}}}
                }
            }
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "exit-sess"}
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "_lody/session/activity_update",
            "params": {"state": "running", "backgroundTaskCount": 3}
        }), flush=True)
        time.sleep(0.05)
        sys.exit(0)
"#;

#[tokio::test]
async fn lody_session_activity_resets_to_idle_on_unexpected_exit() {
    let (dir, script) = write_fake_acp_script("exit-idle", EXIT_WITH_ACTIVITY_SCRIPT);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-exit"),
        script.to_string_lossy(),
    ));

    let (tx, mut rx) = mpsc::unbounded_channel();
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_exit"),
                thread_id: ThreadId::new("thread_exit"),
                model_selection: model_selection("acp-exit", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            ProviderEvent::SessionActivityChanged {
                state: SessionActivityState::Running,
                background_task_count: 3,
                ..
            }
        )
    })
    .await;

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            ProviderEvent::SessionActivityChanged {
                state: SessionActivityState::Idle,
                background_task_count: 0,
                ..
            }
        )
    })
    .await;

    let _ = fs::remove_dir_all(&dir);
}

const LOAD_REPLAY_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {"loadSession": True}
            }
        }), flush=True)
    elif method == "session/load":
        # Emit historical replay updates before returning session/load response.
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "hist-1",
                "update": {
                    "sessionUpdate": "agent_thought_chunk",
                    "content": {"type": "text", "text": "OLD_THOUGHT"}
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "hist-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "old-tc",
                    "kind": "execute",
                    "title": "old-tc",
                    "status": "in_progress"
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "hist-1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "OLD_REPLAY"}
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "hist-1"}
        }), flush=True)
    elif method == "session/prompt":
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "hist-1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "FRESH_REPLY"}
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"stopReason": "end_turn"}
        }), flush=True)
"#;

#[tokio::test]
async fn session_load_replay_is_drained_and_does_not_contaminate_next_turn() {
    let (dir, script) = write_fake_acp_script("load-replay", LOAD_REPLAY_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-replay"),
        script.to_string_lossy(),
    ));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_replay");
    let tid = ThreadId::new("thread_replay");
    let opened = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-replay", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: Some("hist-1".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open resumed session");
    assert_eq!(opened.disposition, SessionOpenDisposition::Resumed);

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_fresh"),
            model_selection: model_selection("acp-replay", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "fresh".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start fresh turn");

    let mut saw_fresh = false;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::TextDelta { delta, .. } => {
                assert!(!delta.contains("OLD_REPLAY"), "replay leaked into turn: {delta}");
                if delta == "FRESH_REPLY" {
                    saw_fresh = true;
                }
            }
            ProviderEvent::ReasoningDelta { delta, .. } => {
                assert!(!delta.contains("OLD_THOUGHT"), "replay thought leaked: {delta}");
            }
            ProviderEvent::ToolCallStarted { tool_name, .. } => {
                assert_ne!(tool_name, "old-tc", "replay tool call leaked");
            }
            ProviderEvent::TurnSettled { .. } => break,
            _ => {}
        }
    }
    assert!(saw_fresh);

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const GRANDCHILD_HOLDING_STDOUT_SCRIPT: &str = r#"#!/usr/bin/env python3
import json, os, subprocess, sys

pidfile = os.environ["GRANDCHILD_PIDFILE"]

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "_meta": {"lody": {"sessionActivity": {"version": 1}}}
                }
            }
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "gc-sess"}
        }), flush=True)
    elif method == "session/prompt":
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "_lody/session/activity_update",
            "params": {"state": "running", "backgroundTaskCount": 1}
        }), flush=True)
        # Spawn a descendant inheriting stdout so pipe EOF never arrives when the leader exits.
        child = subprocess.Popen(
            ["sleep", "30"],
            stdout=sys.stdout,
            stderr=sys.stderr,
            close_fds=False,
        )
        with open(pidfile, "w") as f:
            f.write(str(child.pid))
        sys.exit(1)
"#;

#[tokio::test]
async fn child_exit_with_grandchild_holding_stdout_fails_prompt_promptly() {
    let (dir, script) =
        write_fake_acp_script("grandchild-stdout", GRANDCHILD_HOLDING_STDOUT_SCRIPT);
    let pidfile = dir.join("grandchild.pid");
    let mut env = BTreeMap::new();
    env.insert(
        "GRANDCHILD_PIDFILE".to_owned(),
        pidfile.to_string_lossy().into_owned(),
    );

    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-gc"), script.to_string_lossy())
            .with_env(env),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_gc");
    let tid = ThreadId::new("thread_gc");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-gc", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    let start = tokio::time::Instant::now();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid,
            thread_id: tid,
            run_id: RunId::new("run_gc"),
            model_selection: model_selection("acp-gc", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "crash-with-child".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    let mut saw_failed = false;
    let mut saw_idle = false;
    let mut saw_closed = false;
    while !(saw_failed && saw_idle && saw_closed) {
        let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("must settle promptly despite grandchild holding stdout")
            .expect("channel open");
        match ev {
            ProviderEvent::TurnFailed { .. } => saw_failed = true,
            ProviderEvent::SessionActivityChanged {
                state: SessionActivityState::Idle,
                background_task_count: 0,
                ..
            } => saw_idle = true,
            ProviderEvent::SessionClosed { .. } => saw_closed = true,
            _ => {}
        }
    }
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "turn failure took too long: {:?}",
        start.elapsed()
    );

    if let Ok(raw_pid) = fs::read_to_string(&pidfile)
        && let Ok(gc_pid) = raw_pid.trim().parse::<i32>()
    {
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Ensure grandchild was killed along with the process group.
        // SAFETY: signal 0 only checks liveness.
        let alive = unsafe { libc::kill(gc_pid, 0) == 0 };
        if alive {
            unsafe {
                libc::kill(gc_pid, libc::SIGKILL);
            }
            panic!("grandchild process {gc_pid} survived leader exit");
        }
    }

    let _ = fs::remove_dir_all(&dir);
}

const IMAGE_CAPABLE_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, os, sys

image_cap = os.environ.get("FAKE_IMAGE_CAP", "1") == "1"

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "promptCapabilities": {"image": image_cap, "embeddedContext": True}
                }
            }
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "img-sess"}
        }), flush=True)
    elif method == "session/prompt":
        blocks = params.get("prompt") or []
        images = [b for b in blocks if b.get("type") == "image"]
        summary = f"images={len(images)}:{images[0]['mimeType']}:{images[0]['data']}" if images else "images=0"
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": summary}
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"stopReason": "end_turn"}
        }), flush=True)
"#;

#[tokio::test]
async fn prompt_attachments_forward_images_and_reject_when_unsupported() {
    use cgear_contracts::orchestration::ChatAttachment;

    let sample_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let make_image = || ChatAttachment {
        id: "att_1".to_owned(),
        name: "dot.png".to_owned(),
        mime_type: "image/png".to_owned(),
        data_base64: Some(format!("data:image/png;base64,{sample_b64}")),
        file_path: None,
        size_bytes: None,
    };

    // Case (a): promptCapabilities.image == true forwards the image block.
    let (dir_ok, script_ok) = write_fake_acp_script("img-ok", IMAGE_CAPABLE_FAKE_ACP);
    let mut env_ok = BTreeMap::new();
    env_ok.insert("FAKE_IMAGE_CAP".to_owned(), "1".to_owned());
    let adapter_ok = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-img-ok"), script_ok.to_string_lossy())
            .with_env(env_ok),
    );
    let (tx_ok, mut rx_ok) = mpsc::unbounded_channel();
    let sid_ok = SessionId::new("sess_img_ok");
    let tid_ok = ThreadId::new("thread_img_ok");
    adapter_ok
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid_ok.clone(),
                thread_id: tid_ok.clone(),
                model_selection: model_selection("acp-img-ok", "default"),
                runtime_policy: runtime_policy(&dir_ok.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx_ok,
        )
        .await
        .expect("open image-capable session");

    adapter_ok
        .start_turn(ProviderStartTurnInput {
            session_id: sid_ok.clone(),
            thread_id: tid_ok,
            run_id: RunId::new("run_img_ok"),
            model_selection: model_selection("acp-img-ok", "default"),
            runtime_policy: runtime_policy(&dir_ok.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "describe image".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![make_image()],
        })
        .await
        .expect("start turn with image attachment");

    let expected = format!("images=1:image/png:{sample_b64}");
    recv_until(&mut rx_ok, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == &expected)
    })
    .await;
    recv_until(&mut rx_ok, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    adapter_ok.close_session(&sid_ok).await.expect("close ok session");
    let _ = fs::remove_dir_all(&dir_ok);

    // Case (b): promptCapabilities.image == false rejects explicitly without starting a turn.
    let (dir_no, script_no) = write_fake_acp_script("img-no", IMAGE_CAPABLE_FAKE_ACP);
    let mut env_no = BTreeMap::new();
    env_no.insert("FAKE_IMAGE_CAP".to_owned(), "0".to_owned());
    let adapter_no = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-img-no"), script_no.to_string_lossy())
            .with_env(env_no),
    );
    let (tx_no, _rx_no) = mpsc::unbounded_channel();
    let sid_no = SessionId::new("sess_img_no");
    let tid_no = ThreadId::new("thread_img_no");
    adapter_no
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid_no.clone(),
                thread_id: tid_no.clone(),
                model_selection: model_selection("acp-img-no", "default"),
                runtime_policy: runtime_policy(&dir_no.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx_no,
        )
        .await
        .expect("open non-image session");

    let err = adapter_no
        .start_turn(ProviderStartTurnInput {
            session_id: sid_no.clone(),
            thread_id: tid_no,
            run_id: RunId::new("run_img_no"),
            model_selection: model_selection("acp-img-no", "default"),
            runtime_policy: runtime_policy(&dir_no.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "describe image".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![make_image()],
        })
        .await
        .expect_err("unsupported image attachment must return explicit error");
    assert!(
        matches!(err, ProviderAdapterError::TurnStartFailed(ref msg) if msg.contains("image")),
        "unexpected error: {err:?}"
    );
    adapter_no.close_session(&sid_no).await.expect("close no session");
    let _ = fs::remove_dir_all(&dir_no);
}

const MODEL_SWITCH_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys

model_history = []
current_model = "model-a"

def config_options():
    return [{
        "id": "model",
        "category": "model",
        "type": "select",
        "currentValue": current_model,
        "options": [
            {"value": "model-a", "name": "Model A"},
            {"value": "model-b", "name": "Model B"}
        ]
    }]

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"protocolVersion": 1, "agentCapabilities": {}}
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "ms-sess", "configOptions": config_options()}
        }), flush=True)
    elif method == "session/set_config_option":
        if params.get("configId") == "model":
            current_model = params.get("value")
            model_history.append(current_model)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"configOptions": config_options()}
        }), flush=True)
    elif method == "session/prompt":
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": f"active={current_model};history={','.join(model_history)}"
                    }
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"stopReason": "end_turn"}
        }), flush=True)
"#;

#[tokio::test]
async fn switching_back_to_acp_default_restores_initial_model() {
    let (dir, script) = write_fake_acp_script("model-switch", MODEL_SWITCH_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-ms"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_ms");
    let tid = ThreadId::new("thread_ms");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-ms", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open model-switch session");

    for (idx, (model, expected)) in [
        ("default", "active=model-a;history="),
        ("model-b", "active=model-b;history=model-b"),
        ("acp-default", "active=model-a;history=model-b,model-a"),
    ]
    .into_iter()
    .enumerate()
    {
        adapter
            .start_turn(ProviderStartTurnInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                run_id: RunId::new(format!("run_ms_{idx}")),
                model_selection: model_selection("acp-ms", model),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                message: ProviderTurnMessage {
                    text: "ping".to_owned(),
                    sender_thread_id: None,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                },
                attachments: Vec::new(),
            })
            .await
            .expect("start turn");

        recv_until(&mut rx, Duration::from_secs(5), |ev| {
            matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == expected)
        })
        .await;
        recv_until(&mut rx, Duration::from_secs(5), |ev| {
            matches!(ev, ProviderEvent::TurnSettled { .. })
        })
        .await;
    }

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const STEER_REJECT_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys

prompt_id = None

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "_meta": {
                        "lody": {"steering": {"version": 1, "transport": "method"}}
                    }
                }
            }
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "sr-sess"}
        }), flush=True)
    elif method == "session/prompt":
        prompt_id = req_id
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "running"}
                }
            }
        }), flush=True)
    elif method == "_lody/session/steer":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"applied": False}
        }), flush=True)
        if prompt_id is not None:
            print(json.dumps({
                "jsonrpc": "2.0",
                "id": prompt_id,
                "result": {"stopReason": "end_turn"}
            }), flush=True)
            prompt_id = None
"#;

#[tokio::test]
async fn lody_method_steer_rejects_applied_false() {
    let (dir, script) = write_fake_acp_script("steer-reject", STEER_REJECT_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-sr"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_sr");
    let tid = ThreadId::new("thread_sr");
    let run = RunId::new("run_sr");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-sr", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open steer-reject session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-sr", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "go".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "running")
    })
    .await;

    let err = adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
            message: ProviderTurnMessage {
                text: "redirect".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect_err("applied=false must return SteerFailed");
    assert!(
        matches!(err, ProviderAdapterError::SteerFailed(ref msg) if msg.contains("applied=false")),
        "unexpected error: {err:?}"
    );

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const BUILTIN_MCP_ECHO_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, os, sys

mcp_http = os.environ.get("FAKE_MCP_HTTP", "1") == "1"

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": True,
                    "mcpCapabilities": {"http": mcp_http}
                }
            }
        }), flush=True)
    elif method in ("session/new", "session/load"):
        servers = params.get("mcpServers") or []
        names = ",".join(s.get("name", "") for s in servers)
        cgear = [s for s in servers if s.get("name") == "cgear"]
        auth = ""
        url = ""
        if cgear:
            url = cgear[0].get("url", "")
            headers = cgear[0].get("headers") or []
            for h in headers:
                if h.get("name") == "Authorization":
                    auth = h.get("value", "")
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": f"{method}|{names}|{url}|{auth}"}
        }), flush=True)
"#;

#[tokio::test]
async fn builtin_cgear_mcp_server_passed_on_session_new_and_load() {
    let (dir, script) = write_fake_acp_script("builtin-mcp", BUILTIN_MCP_ECHO_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-mcp"),
        script.to_string_lossy(),
    ));

    let mut policy = runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto);
    policy
        .env
        .insert("CGEAR_MCP_URL".to_owned(), "http://127.0.0.1:7319/mcp".to_owned());
    policy
        .env
        .insert("CGEAR_MCP_BEARER_TOKEN".to_owned(), "tok-123".to_owned());

    // session/new with mcpCapabilities.http: true
    let (tx1, _rx1) = mpsc::unbounded_channel();
    let sid1 = SessionId::new("sess_mcp_new");
    let opened_new = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid1.clone(),
                thread_id: ThreadId::new("thread_mcp_new"),
                model_selection: model_selection("acp-mcp", "default"),
                runtime_policy: policy.clone(),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx1,
        )
        .await
        .expect("open session/new");
    assert_eq!(
        opened_new.native_thread_id,
        "session/new|cgear|http://127.0.0.1:7319/mcp|Bearer tok-123"
    );
    adapter.close_session(&sid1).await.expect("close sid1");

    // session/load with mcpCapabilities.http: true
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let sid2 = SessionId::new("sess_mcp_load");
    let opened_load = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid2.clone(),
                thread_id: ThreadId::new("thread_mcp_load"),
                model_selection: model_selection("acp-mcp", "default"),
                runtime_policy: policy.clone(),
                native_thread_id: Some("prev-sess".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx2,
        )
        .await
        .expect("open session/load");
    assert_eq!(
        opened_load.native_thread_id,
        "session/load|cgear|http://127.0.0.1:7319/mcp|Bearer tok-123"
    );
    adapter.close_session(&sid2).await.expect("close sid2");

    // stdio-only agent (mcpCapabilities.http: false) receives NO HTTP MCP entries and opens cleanly.
    let mut stdio_policy = policy;
    stdio_policy.env.insert("FAKE_MCP_HTTP".to_owned(), "0".to_owned());
    let extra_stdio = cgear_contracts::settings::McpServerConfig {
        id: "mcp_stdio".to_owned(),
        name: "local-stdio".to_owned(),
        transport: cgear_contracts::settings::McpTransport::Stdio {
            command: "echo".to_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
        },
        enabled: true,
        created_at: cgear_contracts::ids::IsoDateTime::now(),
        updated_at: cgear_contracts::ids::IsoDateTime::now(),
    };
    let (tx3, _rx3) = mpsc::unbounded_channel();
    let sid3 = SessionId::new("sess_mcp_stdio_only");
    let opened_stdio = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid3.clone(),
                thread_id: ThreadId::new("thread_mcp_stdio_only"),
                model_selection: model_selection("acp-mcp", "default"),
                runtime_policy: stdio_policy,
                native_thread_id: None,
                extra_mcp_servers: vec![extra_stdio],
                developer_instructions: None,
            },
            tx3,
        )
        .await
        .expect("open stdio-only session");
    assert_eq!(opened_stdio.native_thread_id, "session/new|local-stdio||");
    adapter.close_session(&sid3).await.expect("close sid3");

    let _ = fs::remove_dir_all(&dir);
}

const AUTO_APPROVE_ONLY_ALLOW_ALWAYS_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

perm_event = threading.Event()
perm_result = {}

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"protocolVersion": 1, "agentCapabilities": {}}
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "perm-sess"}
        })
    elif method == "session/prompt":
        def run_turn(pid):
            send({
                "jsonrpc": "2.0",
                "id": 42,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "perm-sess",
                    "toolCall": {
                        "toolCallId": "tc-edit-1",
                        "kind": "edit",
                        "title": "Edit file"
                    },
                    "options": [
                        {"optionId": "always_1", "kind": "allow_always", "name": "Always allow"},
                        {"optionId": "reject_1", "kind": "reject_once", "name": "Reject once"}
                    ]
                }
            })
            perm_event.wait(timeout=5)
            send({
                "jsonrpc": "2.0",
                "id": pid,
                "result": {"stopReason": "end_turn"}
            })
        threading.Thread(target=run_turn, args=(req_id,), daemon=True).start()
    elif method is None and req_id == 42:
        perm_result["value"] = msg.get("result")
        perm_event.set()
"#;

#[tokio::test]
async fn auto_accept_edits_does_not_auto_approve_allow_always_only() {
    let (dir, script) =
        write_fake_acp_script("allow-always-only", AUTO_APPROVE_ONLY_ALLOW_ALWAYS_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-perm"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_perm");
    let tid = ThreadId::new("thread_perm");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-perm", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::AutoAcceptEdits),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_perm"),
            model_selection: model_selection("acp-perm", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::AutoAcceptEdits),
            message: ProviderTurnMessage {
                text: "edit".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    // Must surface to the user instead of auto-selecting allow_always.
    let ev = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::RuntimeRequestOpened { .. })
    })
    .await;
    let req_id = match ev {
        ProviderEvent::RuntimeRequestOpened { request_id, .. } => request_id,
        _ => unreachable!(),
    };
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: sid.clone(),
            request_id: req_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Decline),
            feedback: None,
            answers: None,
        })
        .await
        .expect("decline request");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const FAILED_SESSION_LOAD_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}
        }), flush=True)
    elif method == "session/load":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32002, "message": "session not found"}
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "unexpected-fresh-session"}
        }), flush=True)
"#;

#[tokio::test]
async fn failed_session_load_returns_error_instead_of_silent_session_new() {
    let (dir, script) =
        write_fake_acp_script("load-fail", FAILED_SESSION_LOAD_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-load-fail"),
        script.to_string_lossy(),
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let err = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_load_fail"),
                thread_id: ThreadId::new("thread_load_fail"),
                model_selection: model_selection("acp-load-fail", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: Some("missing-native-id".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect_err("failed session/load must return error instead of falling back to session/new");
    assert!(
        matches!(err, ProviderAdapterError::SessionOpenFailed(ref msg) if msg.contains("session/load failed")),
        "unexpected error: {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

const FAILING_HANDSHAKE_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, os, sys

mode = os.environ.get("FAKE_INIT_MODE", "error")

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        if mode == "error":
            print(json.dumps({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": "authentication required"}
            }), flush=True)
        elif mode == "v2":
            print(json.dumps({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"protocolVersion": 2, "agentCapabilities": {}}
            }), flush=True)
        elif mode == "missing":
            print(json.dumps({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"agentCapabilities": {}}
            }), flush=True)
"#;

#[tokio::test]
async fn list_models_propagates_initialize_failure_instead_of_fallback_catalog() {
    let (dir, script) = write_fake_acp_script("init-err", FAILING_HANDSHAKE_FAKE_ACP);
    let mut env = BTreeMap::new();
    env.insert("FAKE_INIT_MODE".to_owned(), "error".to_owned());
    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-err"), script.to_string_lossy())
            .with_env(env),
    );
    let err = adapter
        .list_models()
        .await
        .expect_err("list_models must propagate initialize/auth failure");
    assert!(
        matches!(err, ProviderAdapterError::SessionOpenFailed(ref msg) if msg.contains("authentication required")),
        "unexpected error: {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn initialize_rejects_unsupported_protocol_version() {
    let (dir, script) = write_fake_acp_script("proto-mismatch", FAILING_HANDSHAKE_FAKE_ACP);
    for mode in ["v2", "missing"] {
        let mut env = BTreeMap::new();
        env.insert("FAKE_INIT_MODE".to_owned(), mode.to_owned());
        let adapter = AcpProviderAdapter::new(
            AcpAdapterConfig::new(ProviderInstanceId::new("acp-proto"), script.to_string_lossy())
                .with_env(env),
        );
        let list_err = adapter
            .list_models()
            .await
            .expect_err("unsupported protocolVersion must fail list_models");
        assert!(
            matches!(list_err, ProviderAdapterError::Protocol(ref msg) if msg.contains("protocolVersion")),
            "mode={mode} unexpected list_models error: {list_err:?}"
        );

        let (tx, _rx) = mpsc::unbounded_channel();
        let open_err = adapter
            .open_session(
                ProviderOpenSessionInput {
                    session_id: SessionId::new(format!("sess_{mode}")),
                    thread_id: ThreadId::new(format!("thread_{mode}")),
                    model_selection: model_selection("acp-proto", "default"),
                    runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                    native_thread_id: None,
                    extra_mcp_servers: Vec::new(),
                    developer_instructions: None,
                },
                tx,
            )
            .await
            .expect_err("unsupported protocolVersion must fail open_session");
        assert!(
            matches!(open_err, ProviderAdapterError::Protocol(ref msg) if msg.contains("protocolVersion")),
            "mode={mode} unexpected open_session error: {open_err:?}"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

const STALE_INTERRUPT_AND_LATE_PERM_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

lock = threading.Lock()
cancel_count = 0
perm_replies = {}

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"sessionId": "int-sess"}})
    elif method == "session/cancel":
        cancel_count += 1
        # Simulate late permission request arriving after cancel begins.
        send({
            "jsonrpc": "2.0",
            "id": 777,
            "method": "session/request_permission",
            "params": {
                "sessionId": "int-sess",
                "toolCall": {"toolCallId": "late-tc", "kind": "read", "title": "late read"},
                "options": [
                    {"optionId": "allow_1", "kind": "allow_once", "name": "Allow"},
                    {"optionId": "reject_1", "kind": "reject_once", "name": "Reject"}
                ]
            }
        })
    elif method == "session/prompt":
        text = params["prompt"][0]["text"]
        if text == "hold":
            def open_perm(pid):
                send({
                    "jsonrpc": "2.0",
                    "id": 555,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "int-sess",
                        "toolCall": {"toolCallId": "tc-b", "kind": "execute", "title": "run b"},
                        "options": [
                            {"optionId": "allow_b", "kind": "allow_once", "name": "Allow"},
                            {"optionId": "reject_b", "kind": "reject_once", "name": "Reject"}
                        ]
                    }
                })
                # Wait briefly for reply or settle on demand.
                for _ in range(100):
                    if 555 in perm_replies:
                        break
                    threading.Event().wait(0.02)
                outcome = (perm_replies.get(555) or {}).get("outcome", {}).get("outcome", "none")
                opt = (perm_replies.get(555) or {}).get("outcome", {}).get("optionId", "")
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": f"cancels={cancel_count};perm={outcome}:{opt}"}
                        }
                    }
                })
                send({"jsonrpc": "2.0", "id": pid, "result": {"stopReason": "end_turn"}})
            threading.Thread(target=open_perm, args=(req_id,), daemon=True).start()
        elif text == "check-late":
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "started-late"}
                    }
                }
            })
            # Wait for late perm reply after cancel.
            def wait_late(pid):
                for _ in range(100):
                    if 777 in perm_replies:
                        break
                    threading.Event().wait(0.02)
                outcome = (perm_replies.get(777) or {}).get("outcome", {}).get("outcome", "none")
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": f"late_outcome={outcome}"}
                        }
                    }
                })
                send({"jsonrpc": "2.0", "id": pid, "result": {"stopReason": "cancelled"}})
            threading.Thread(target=wait_late, args=(req_id,), daemon=True).start()
    elif method is None and req_id in (555, 777):
        perm_replies[req_id] = msg.get("result")
"#;

#[tokio::test]
async fn stale_interrupt_for_old_run_does_not_cancel_active_run() {
    let (dir, script) =
        write_fake_acp_script("stale-int", STALE_INTERRUPT_AND_LATE_PERM_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-stale-int"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_stale_int");
    let tid = ThreadId::new("thread_stale_int");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-stale-int", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    let active_run = RunId::new("run_b");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: active_run.clone(),
            model_selection: model_selection("acp-stale-int", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "hold".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start run_b");

    let req_id = match recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::RuntimeRequestOpened { .. })
    })
    .await
    {
        ProviderEvent::RuntimeRequestOpened { request_id, .. } => request_id,
        _ => unreachable!(),
    };

    // Stale interrupt for run_a MUST be a no-op.
    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_a_stale"),
        })
        .await
        .expect("stale interrupt returns Ok");

    // Active run_b permission must still be pending and answerable.
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: sid.clone(),
            request_id: req_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
        })
        .await
        .expect("run_b pending permission must not have been drained by stale interrupt");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "cancels=0;perm=selected:allow_b")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn permission_request_after_interrupt_is_cancelled_atomically() {
    let (dir, script) =
        write_fake_acp_script("late-perm", STALE_INTERRUPT_AND_LATE_PERM_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-late-perm"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_late_perm");
    let tid = ThreadId::new("thread_late_perm");
    let run = RunId::new("run_late");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-late-perm", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::FullAccess),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-late-perm", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::FullAccess),
            message: ProviderTurnMessage {
                text: "check-late".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "started-late")
    })
    .await;

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
        })
        .await
        .expect("interrupt turn");

    let mut saw_cancelled_reply = false;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::RuntimeRequestOpened { .. } => {
                panic!("late permission request during cancellation must not emit RuntimeRequestOpened");
            }
            ProviderEvent::TextDelta { delta, .. } if delta == "late_outcome=cancelled" => {
                saw_cancelled_reply = true;
            }
            ProviderEvent::TurnSettled { .. } => break,
            _ => {}
        }
    }
    assert!(saw_cancelled_reply);

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const CUSTOM_THINKING_ID_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys

seen = []

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"protocolVersion": 1, "agentCapabilities": {}}
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "sessionId": "think-sess",
                "configOptions": [{
                    "id": "reasoningEffort",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "low",
                    "options": [
                        {"value": "low", "name": "Low"},
                        {"value": "high", "name": "High"}
                    ]
                }]
            }
        }), flush=True)
    elif method == "session/set_config_option":
        seen.append(f"{params.get('configId')}={params.get('value')}")
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "configOptions": [{
                    "id": "reasoningEffort",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": params.get("value"),
                    "options": [
                        {"value": "low", "name": "Low"},
                        {"value": "high", "name": "High"}
                    ]
                }]
            }
        }), flush=True)
    elif method == "session/prompt":
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": ",".join(seen)}
                }
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"stopReason": "end_turn"}
        }), flush=True)
"#;

#[tokio::test]
async fn thinking_option_uses_negotiated_config_option_id() {
    use cgear_contracts::provider::{ProviderOptionSelection, ProviderOptionValue};

    let (dir, script) = write_fake_acp_script("custom-think", CUSTOM_THINKING_ID_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-think"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_think");
    let tid = ThreadId::new("thread_think");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-think", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_think"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-think"),
                model: "default".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "reasoningEffort".to_owned(),
                    value: ProviderOptionValue::String("high".to_owned()),
                }],
            },
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "think hard".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "reasoningEffort=high")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn relative_acp_command_resolves_for_list_models_and_open_session() {
    let (dir, script) = write_fake_acp_script("rel-cmd", STANDARD_FAKE_ACP);
    let cwd = std::env::current_dir().expect("cwd");
    let depth = cwd.components().count().saturating_sub(1);
    let mut rel = PathBuf::new();
    for _ in 0..depth {
        rel.push("..");
    }
    if let Ok(stripped) = script.strip_prefix("/") {
        rel.push(stripped);
    } else {
        rel = script.clone();
    }
    let rel_str = rel.to_string_lossy().into_owned();
    assert!(
        !std::path::Path::new(&rel_str).is_absolute(),
        "expected relative command path, got: {rel_str}"
    );

    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-rel"),
        rel_str,
    ));
    let models = adapter
        .list_models()
        .await
        .expect("list_models must resolve relative command against host CWD");
    assert!(!models.is_empty());

    let (tx, _rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_rel");
    let opened = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: ThreadId::new("thread_rel"),
                model_selection: model_selection("acp-rel", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session must resolve relative command against host CWD");
    assert_eq!(opened.native_thread_id, "std-sess-1");
    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn list_models_rejects_missing_session_id() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("missing-sid", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-missing-sid"),
        script.to_string_lossy(),
    ));
    let err = adapter
        .list_models()
        .await
        .expect_err("list_models must reject session/new without sessionId");
    assert!(
        matches!(err, ProviderAdapterError::SessionOpenFailed(ref msg) if msg.contains("sessionId")),
        "unexpected error: {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

const MODEL_SWITCH_CHANGES_THINKING_ID_ACP: &str = r#"#!/usr/bin/env python3
import json, os, sys

fail_thinking = os.environ.get("FAIL_THINKING", "0") == "1"
seen = []

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "sessionId":"ms-think-1",
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":"m1","options":[{"value":"m1"},{"value":"m2"}]},
                    {"id":"thought_level","category":"thought_level","type":"select","currentValue":"low","options":[{"value":"low"},{"value":"high"}]}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        seen.append(f"{cid}={val}")
        if cid == "model" and val == "m2":
            # Model m2 switches the reasoning option ID to `reasoningEffort` with default `medium`.
            print(json.dumps({
                "jsonrpc":"2.0",
                "id":rid,
                "result":{
                    "configOptions":[
                        {"id":"model","category":"model","type":"select","currentValue":"m2","options":[{"value":"m1"},{"value":"m2"}]},
                        {"id":"reasoningEffort","category":"thought_level","type":"select","currentValue":"medium","options":[{"value":"medium"},{"value":"high"}]}
                    ]
                }
            }), flush=True)
        elif fail_thinking and cid == "reasoningEffort":
            print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32602,"message":"bad reasoning value"}}), flush=True)
        else:
            print(json.dumps({
                "jsonrpc":"2.0",
                "id":rid,
                "result":{
                    "configOptions":[
                        {"id":"model","category":"model","type":"select","currentValue":"m2","options":[{"value":"m1"},{"value":"m2"}]},
                        {"id":"reasoningEffort","category":"thought_level","type":"select","currentValue":val,"options":[{"value":"medium"},{"value":"high"}]}
                    ]
                }
            }), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":",".join(seen)}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;

#[tokio::test]
async fn model_switch_recomputes_reasoning_option_id_and_surfaces_errors() {
    use cgear_contracts::provider::{ProviderOptionSelection, ProviderOptionValue};

    // (a) Updated reasoning option ID after model switch is used.
    let (dir, script) =
        write_fake_acp_script("ms-think-ok", MODEL_SWITCH_CHANGES_THINKING_ID_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-ms-think"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_ms_think");
    let tid = ThreadId::new("thread_ms_think");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-ms-think", "m1"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_ms_think"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-ms-think"),
                model: "m2".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "thought_level".to_owned(),
                    value: ProviderOptionValue::String("high".to_owned()),
                }],
            },
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "go".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "model=m2,reasoningEffort=high")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    adapter.close_session(&sid).await.expect("close session");

    // (b) Explicit reasoning option error surfaces instead of being swallowed.
    let mut env_fail = BTreeMap::new();
    env_fail.insert("FAIL_THINKING".to_owned(), "1".to_owned());
    let adapter_fail = AcpProviderAdapter::new(
        AcpAdapterConfig::new(
            ProviderInstanceId::new("acp-ms-think-fail"),
            script.to_string_lossy(),
        )
        .with_env(env_fail),
    );
    let (tx_f, _rx_f) = mpsc::unbounded_channel();
    let sid_f = SessionId::new("sess_ms_think_fail");
    let tid_f = ThreadId::new("thread_ms_think_fail");
    adapter_fail
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid_f.clone(),
                thread_id: tid_f.clone(),
                model_selection: model_selection("acp-ms-think-fail", "m1"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx_f,
        )
        .await
        .expect("open fail session");

    let err = adapter_fail
        .start_turn(ProviderStartTurnInput {
            session_id: sid_f.clone(),
            thread_id: tid_f,
            run_id: RunId::new("run_ms_think_fail"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-ms-think-fail"),
                model: "m2".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "thought_level".to_owned(),
                    value: ProviderOptionValue::String("high".to_owned()),
                }],
            },
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "go".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect_err("explicit reasoning option error must surface");
    assert!(
        matches!(err, ProviderAdapterError::TurnStartFailed(ref msg) if msg.contains("reasoningEffort")),
        "unexpected error: {err:?}"
    );
    adapter_fail.close_session(&sid_f).await.expect("close fail session");
    let _ = fs::remove_dir_all(&dir);
}

const CONCURRENT_PROMPT_STEER_OVERLAP_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

lock = threading.Lock()
initial_pid = None

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if m == "initialize":
        send({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{
                    "_meta":{"lody":{"steering":{"version":1,"transport":"promptMeta"}}}
                }
            }
        })
    elif m == "session/new":
        send({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"ov-sess"}})
    elif m == "session/prompt":
        is_steer = bool(((params.get("_meta") or {}).get("lody") or {}).get("steer"))
        if not is_steer:
            initial_pid = rid
            send({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"initial-ready"}}}})
        else:
            # Complete the initial prompt BEFORE completing the steer prompt.
            def finish_both(ip, sp):
                if ip is not None:
                    send({"jsonrpc":"2.0","id":ip,"result":{"stopReason":"end_turn"}})
                threading.Event().wait(0.05)
                send({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"steer-tail"}}}})
                send({"jsonrpc":"2.0","id":sp,"result":{"stopReason":"end_turn"}})
            threading.Thread(target=finish_both, args=(initial_pid, rid), daemon=True).start()
"#;

#[tokio::test]
async fn concurrent_prompt_steer_prevents_premature_turn_settlement() {
    let (dir, script) =
        write_fake_acp_script("steer-overlap", CONCURRENT_PROMPT_STEER_OVERLAP_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-ov"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_ov");
    let tid = ThreadId::new("thread_ov");
    let run = RunId::new("run_ov");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-ov", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-ov", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "initial".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "initial-ready")
    })
    .await;

    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
            message: ProviderTurnMessage {
                text: "steer".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect("prompt steer succeeds");

    let mut saw_steer_tail = false;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::TextDelta { delta, .. } if delta == "steer-tail" => {
                saw_steer_tail = true;
            }
            ProviderEvent::TurnSettled { .. } => {
                assert!(
                    saw_steer_tail,
                    "TurnSettled must not fire before overlapping prompt-steer completes"
                );
                break;
            }
            _ => {}
        }
    }

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const USAGE_MERGE_ORDER_ACP: &str = r#"#!/usr/bin/env python3
import json, os, sys

order = os.environ.get("USAGE_ORDER", "lody_first")

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{"_meta":{"lody":{"usage":{"version":1}}}}
            }
        }), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"um-sess"}}), flush=True)
    elif m == "session/prompt":
        lody_ev = {
            "jsonrpc":"2.0",
            "method":"_lody/session/usage_update",
            "params":{
                "usage":{
                    "inputTokens":300,
                    "outputTokens":70,
                    "totalTokens":370
                }
            }
        }
        std_ev = {
            "jsonrpc":"2.0",
            "method":"session/update",
            "params":{
                "update":{
                    "sessionUpdate":"usage_update",
                    "used":4500,
                    "size":128000
                }
            }
        }
        first, second = (lody_ev, std_ev) if order == "lody_first" else (std_ev, lody_ev)
        print(json.dumps(first), flush=True)
        print(json.dumps(second), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;

#[tokio::test]
async fn context_only_usage_merges_with_cumulative_usage_in_both_orders() {
    let (dir, script) = write_fake_acp_script("usage-merge", USAGE_MERGE_ORDER_ACP);
    for order in ["lody_first", "std_first"] {
        let mut env = BTreeMap::new();
        env.insert("USAGE_ORDER".to_owned(), order.to_owned());
        let adapter = AcpProviderAdapter::new(
            AcpAdapterConfig::new(
                ProviderInstanceId::new(format!("acp-um-{order}")),
                script.to_string_lossy(),
            )
            .with_env(env),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sid = SessionId::new(format!("sess_um_{order}"));
        let tid = ThreadId::new(format!("thread_um_{order}"));
        adapter
            .open_session(
                ProviderOpenSessionInput {
                    session_id: sid.clone(),
                    thread_id: tid.clone(),
                    model_selection: model_selection(&format!("acp-um-{order}"), "default"),
                    runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                    native_thread_id: None,
                    extra_mcp_servers: Vec::new(),
                    developer_instructions: None,
                },
                tx,
            )
            .await
            .expect("open session");

        adapter
            .start_turn(ProviderStartTurnInput {
                session_id: sid.clone(),
                thread_id: tid,
                run_id: RunId::new(format!("run_um_{order}")),
                model_selection: model_selection(&format!("acp-um-{order}"), "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                message: ProviderTurnMessage {
                    text: "measure".to_owned(),
                    sender_thread_id: None,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                },
                attachments: Vec::new(),
            })
            .await
            .expect("start turn");

        let settled = recv_until(&mut rx, Duration::from_secs(5), |ev| {
            matches!(ev, ProviderEvent::TurnSettled { .. })
        })
        .await;
        match settled {
            ProviderEvent::TurnSettled { usage: Some(u), .. } => {
                assert_eq!(u.input_tokens, 300, "order={order}");
                assert_eq!(u.output_tokens, 70, "order={order}");
                assert_eq!(u.total_tokens, 370, "order={order}");
                assert_eq!(u.context_tokens, Some(4500), "order={order}");
            }
            other => panic!("order={order} expected TurnSettled with merged usage, got: {other:?}"),
        }
        adapter.close_session(&sid).await.expect("close session");
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn unexpected_exit_removes_dead_handle_from_sessions_map() {
    let (dir, script) = write_fake_acp_script("evict-dead", EXIT_WITH_ACTIVITY_SCRIPT);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-evict"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_evict");
    let tid = ThreadId::new("thread_evict");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-evict", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::SessionClosed { .. })
    })
    .await;

    // After unexpected exit, the closed handle must have been evicted so starting a turn fails with SessionClosed.
    let err = adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid,
            thread_id: tid,
            run_id: RunId::new("run_after_exit"),
            model_selection: model_selection("acp-evict", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "ping".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect_err("dead session must be evicted from sessions map");
    assert!(
        matches!(err, ProviderAdapterError::SessionClosed(_)),
        "expected SessionClosed, got: {err:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}
