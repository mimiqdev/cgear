mod common;

use std::fs;
use std::time::Duration;

use cgear_contracts::adapter::{
    NativeForkAtTurnRequest, ProviderAdapter, ProviderAdapterError, ProviderEvent,
    ProviderOpenSessionInput, ProviderStartTurnInput, ProviderSteerTurnInput,
    ProviderTurnMessage, SessionActivityState, SubagentEventKind,
};
use cgear_contracts::ids::{ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{Actor, CreationSource};
use cgear_contracts::permissions::RuntimeMode;
use cgear_contracts::provider::ProviderCapabilitiesSource;
use cgear_provider_acp::{AcpAdapterConfig, AcpProviderAdapter};
use tokio::sync::mpsc;

use common::{
    EXIT_WITH_ACTIVITY_SCRIPT, model_selection, recv_until, runtime_policy, write_fake_acp_script,
};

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
                            "steering": {
                                "version": 1,
                                "transport": "request",
                                "upstreamTurn": "same",
                                "configPolicy": "active"
                            },
                            "usage": {"version": 1},
                            "rateLimits": {"version": 1},
                            "compaction": {"version": 1},
                            "sessionActivity": {"version": 1},
                            "subagentEvents": {"version": 1},
                            "forkAtTurn": {"version": 1},
                            "worktreeProject": {"version": 1}
                        }
                    }
                }
            }
        })
        # Verify client advertised subagentEvents v1
        client_lody = ((params.get("clientCapabilities") or {}).get("_meta") or {}).get("lody") or {}
        assert client_lody.get("subagentEvents") == {"version": 1}, f"missing client subagentEvents: {client_lody}"
    elif method == "session/new":
        wp = ((params.get("_meta") or {}).get("lody") or {}).get("worktreeProject") or {}
        assert wp.get("version") == 1, f"worktreeProject must carry version=1: {wp}"
        origin = wp.get("originProjectPath")
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": f"lody-sess:{origin or 'none'}"}
        })
    elif method == "session/fork":
        assert "upToTurnId" not in params, f"unexpected legacy upToTurnId in {params}"
        lody_meta = (params.get("_meta") or {}).get("lody") or {}
        fat = lody_meta.get("forkAtTurn") or {}
        assert fat.get("version") == 1, f"forkAtTurn must carry version=1: {fat}"
        wp = lody_meta.get("worktreeProject") or {}
        assert wp.get("version") == 1 and wp.get("originProjectPath") == "/repo/origin", f"fork missing worktreeProject: {lody_meta}"
        up_to = fat.get("turnId") or "latest"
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
            "params": {
                "version": 1,
                "sessionId": "lody-sess:/repo/origin",
                "state": "requires_action",
                "backgroundTaskCount": 2
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "_lody/session/usage_update",
            "params": {
                "sessionId": "lody-sess:/repo/origin",
                "usage": {
                    "inputTokens": 200,
                    "outputTokens": 50,
                    "cacheReadInputTokens": 0,
                    "contextTokens": 1800
                },
                "modelUsage": {
                    "kimi-k2": {
                        "inputTokens": 200,
                        "outputTokens": 50,
                        "cacheReadInputTokens": 0
                    }
                },
                "delta": {
                    "usage": {
                        "inputTokens": 20,
                        "outputTokens": 5,
                        "cacheReadInputTokens": 0
                    },
                    "modelUsage": {
                        "kimi-k2": {
                            "inputTokens": 20,
                            "outputTokens": 5,
                            "cacheReadInputTokens": 0
                        }
                    }
                },
                "_meta": {"lody": {"usageScopeId": "scope-main"}}
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "_lody/rate_limits/update",
            "params": {
                "rateLimits": [
                    {
                        "limitId": "kimi-quota",
                        "scope": {"providerId": "kimi"},
                        "windows": [
                            {
                                "label": "5h",
                                "usedPercent": 42.5,
                                "windowDurationSeconds": 18000,
                                "resetsAtEpochSeconds": 1798815600
                            }
                        ]
                    }
                ],
                "fetchedAtEpochSeconds": 1798800000
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "_lody/subagents/event",
            "params": {
                "version": 1,
                "sessionId": "lody-sess:/repo/origin",
                "runId": "sub-1",
                "type": "progress",
                "progress": {
                    "lastToolName": "researcher",
                    "summary": "scanning files"
                }
            }
        })
        # in_progress compaction tool call must NOT emit ContextCompacted
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "compact-1",
                    "title": "Compact context",
                    "kind": "other",
                    "status": "in_progress",
                    "_meta": {"lody": {"activity": {"version": 1, "kind": "context_compaction", "automatic": True}}}
                }
            }
        })
        # completed compaction tool call update MUST emit ContextCompacted once
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "compact-1",
                    "status": "completed",
                    "_meta": {"lody": {"activity": {"version": 1, "kind": "context_compaction", "automatic": True}}}
                }
            }
        })
        # duplicate completed update for same toolCallId must be deduplicated
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "compact-1",
                    "status": "completed",
                    "_meta": {"lody": {"activity": {"version": 1, "kind": "context_compaction", "automatic": True}}}
                }
            }
        })
        # Empty agent_message_chunk carrying Pi-style _meta.lody.turnId boundary
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": ""},
                    "_meta": {"lody": {"turnId": "lody-turn-7"}}
                }
            }
        })
    elif method == "_lody/session/steer":
        assert params.get("steerId"), f"missing steerId: {params}"
        steer_text = params["prompt"][0]["text"]
        send({"jsonrpc": "2.0", "id": req_id, "result": {"outcome": "injected"}})
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": f"steered:{steer_text}"}
                }
            }
        })
        if prompt_id is not None:
            pid = prompt_id
            prompt_id = None
            send({"jsonrpc": "2.0", "id": pid, "result": {"stopReason": "end_turn"}})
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
                assert_eq!(scope_id.as_deref(), Some("scope-main"));
                saw_usage = true;
            }
            ProviderEvent::RateLimitsUpdated { windows, .. } => {
                assert_eq!(windows.len(), 1);
                assert!(windows[0].window_id.starts_with("kimi:kimi-quota:5h:5h:"));
                assert_eq!(windows[0].label.as_deref(), Some("5h"));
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
                assert_eq!(reason.as_deref(), Some("automatic"));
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
                            "steering": {
                                "version": 1,
                                "transport": "prompt",
                                "upstreamTurn": "handoff",
                                "configPolicy": "apply"
                            },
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
        steer_meta = ((params.get("_meta") or {}).get("lody") or {}).get("steer")
        is_steer = isinstance(steer_meta, dict) and bool(steer_meta.get("id"))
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
                        "lody": {
                            "steering": {
                                "version": 1,
                                "transport": "request",
                                "upstreamTurn": "same",
                                "configPolicy": "active"
                            }
                        }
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
            "result": {"outcome": "failed"}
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
        .expect_err("outcome=failed must return SteerFailed");
    assert!(
        matches!(err, ProviderAdapterError::SteerFailed(ref msg) if msg.contains("outcome=failed")),
        "unexpected error: {err:?}"
    );

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pi_multi_request_delta_usage_accumulates_to_turn_settled() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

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
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"pi-usage-1"}}), flush=True)
    elif m == "session/prompt":
        print(json.dumps({
            "jsonrpc":"2.0",
            "method":"_lody/session/usage_update",
            "params":{
                "sessionId":"pi-usage-1",
                "usage":{"inputTokens":80,"outputTokens":20,"cacheReadInputTokens":0},
                "delta":{"usage":{"inputTokens":80,"outputTokens":20,"cacheReadInputTokens":0},"modelUsage":{}},
                "_meta":{"lody":{"usageScopeId":"scope-1"}}
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc":"2.0",
            "method":"_lody/session/usage_update",
            "params":{
                "sessionId":"pi-usage-1",
                "usage":{"inputTokens":150,"outputTokens":50,"cacheReadInputTokens":0},
                "delta":{"usage":{"inputTokens":150,"outputTokens":50,"cacheReadInputTokens":0},"modelUsage":{}},
                "_meta":{"lody":{"usageScopeId":"scope-1"}}
            }
        }), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("pi-delta-acc", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-pi-delta"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_pi_delta");
    let tid = ThreadId::new("thread_pi_delta");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-pi-delta", "default"),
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
            run_id: RunId::new("run_pi_delta"),
            model_selection: model_selection("acp-pi-delta", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "two requests".to_owned(),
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
            assert_eq!(u.input_tokens, 230);
            assert_eq!(u.output_tokens, 70);
            assert_eq!(u.total_tokens, 300);
        }
        other => panic!("expected TurnSettled with accumulated usage 300, got: {other:?}"),
    }

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn prompt_steering_propagates_rejection_and_handles_steer_applied() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys, threading

mode = os.environ["STEER_MODE"]
primary_pid = None

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if m == "initialize":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{
                    "_meta":{"lody":{"steering":{"version":1,"transport":"prompt","upstreamTurn":"same","configPolicy":"active"}}}
                }
            }
        }), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"ps-sess"}}), flush=True)
    elif m == "session/prompt":
        steer_meta = ((params.get("_meta") or {}).get("lody") or {}).get("steer")
        if steer_meta is None:
            primary_pid = rid
            print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ps-sess","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"primary-open"}}}}), flush=True)
        else:
            steer_id = steer_meta["id"]
            if mode == "reject":
                print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32602,"message":"steer rejected"}}), flush=True)
                if primary_pid is not None:
                    print(json.dumps({"jsonrpc":"2.0","id":primary_pid,"result":{"stopReason":"end_turn"}}), flush=True)
            else:
                print(json.dumps({
                    "jsonrpc":"2.0",
                    "method":"_lody/session/steer_applied",
                    "params":{"sessionId":"ps-sess","steerId":steer_id}
                }), flush=True)
                def finish(sp, pp):
                    threading.Event().wait(0.08)
                    print(json.dumps({"jsonrpc":"2.0","id":sp,"result":{"stopReason":"end_turn"}}), flush=True)
                    if pp is not None:
                        print(json.dumps({"jsonrpc":"2.0","id":pp,"result":{"stopReason":"end_turn"}}), flush=True)
                threading.Thread(target=finish, args=(rid, primary_pid), daemon=True).start()
"#;
    let (dir, script) = write_fake_acp_script("prompt-steer-ack", script_body);

    // (a) Rejected prompt steering returns Err(SteerFailed) while primary turn still settles Completed.
    let mut env_rej = std::collections::BTreeMap::new();
    env_rej.insert("STEER_MODE".to_owned(), "reject".to_owned());
    let adapter_rej = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-ps-rej"), script.to_string_lossy())
            .with_env(env_rej),
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_ps_rej");
    let tid = ThreadId::new("thread_ps_rej");
    let run = RunId::new("run_ps_rej");
    adapter_rej
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-ps-rej", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open");
    adapter_rej
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-ps-rej", "default"),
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
        .expect("start");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "primary-open")
    })
    .await;
    let err = adapter_rej
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            message: ProviderTurnMessage {
                text: "nudge".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect_err("rejected prompt steering must return SteerFailed");
    assert!(matches!(err, ProviderAdapterError::SteerFailed(_)));
    let settled = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    assert!(matches!(settled, ProviderEvent::TurnSettled { summary: None, .. }));
    adapter_rej.close_session(&sid).await.expect("close");

    // (b) `_lody/session/steer_applied` resolves steer_turn() early with Ok(()).
    let mut env_ack = std::collections::BTreeMap::new();
    env_ack.insert("STEER_MODE".to_owned(), "ack".to_owned());
    let adapter_ack = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-ps-ack"), script.to_string_lossy())
            .with_env(env_ack),
    );
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let sid2 = SessionId::new("sess_ps_ack");
    let tid2 = ThreadId::new("thread_ps_ack");
    let run2 = RunId::new("run_ps_ack");
    adapter_ack
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid2.clone(),
                thread_id: tid2.clone(),
                model_selection: model_selection("acp-ps-ack", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx2,
        )
        .await
        .expect("open");
    adapter_ack
        .start_turn(ProviderStartTurnInput {
            session_id: sid2.clone(),
            thread_id: tid2.clone(),
                run_id: run2.clone(),
            model_selection: model_selection("acp-ps-ack", "default"),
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
        .expect("start");
    recv_until(&mut rx2, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "primary-open")
    })
    .await;
    adapter_ack
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid2.clone(),
            thread_id: tid2,
            run_id: run2,
            message: ProviderTurnMessage {
                text: "nudge".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect("steer_applied resolves steer_turn early with Ok(())");
    recv_until(&mut rx2, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    adapter_ack.close_session(&sid2).await.expect("close");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn event_pump_drops_notifications_with_mismatched_session_id() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"real-sess"}}), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"wrong-sess","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"POISON"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"real-sess","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"GOOD"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("sid-filter", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-sid-filter"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_sid_filter");
    let tid = ThreadId::new("thread_sid_filter");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-sid-filter", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_sid_filter"),
            model_selection: model_selection("acp-sid-filter", "default"),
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
        .expect("start");

    let mut saw_good = false;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("open");
        match ev {
            ProviderEvent::TextDelta { delta, .. } if delta == "POISON" => {
                panic!("notification with mismatched sessionId must be dropped");
            }
            ProviderEvent::TextDelta { delta, .. } if delta == "GOOD" => {
                saw_good = true;
            }
            ProviderEvent::TurnSettled { .. } => break,
            _ => {}
        }
    }
    assert!(saw_good);

    adapter.close_session(&sid).await.expect("close");
    let _ = fs::remove_dir_all(&dir);
}
