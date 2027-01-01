mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use cgear_contracts::adapter::{
    NativeForkAtTurnRequest, ProviderAdapter, ProviderAdapterError, ProviderEvent,
    ProviderInterruptTurnInput, ProviderOpenSessionInput, ProviderRespondRequestInput,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderTurnMessage, SessionOpenDisposition,
};
use cgear_contracts::ids::{ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{Actor, ApprovalDecision, CreationSource, ToolCallStatus};
use cgear_contracts::permissions::RuntimeMode;
use cgear_contracts::provider::{ModelSelection, ProviderCapabilitiesSource, ProviderDriverKind};
use cgear_provider_acp::{AcpAdapterConfig, AcpProviderAdapter};
use tokio::sync::mpsc;

use common::{model_selection, recv_until, runtime_policy, write_fake_acp_script};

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

#[tokio::test]
async fn config_option_update_syncs_model_and_mode_for_next_turn() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

seen = []
cur_model = "model-a"
cur_mode = "default"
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
                "sessionId":"cfg-sync-1",
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":cur_model,"options":[{"value":"model-a"},{"value":"model-b"}]},
                    {"id":"mode","category":"mode","type":"select","currentValue":cur_mode,"options":[{"value":"default"},{"value":"auto_edit"}]}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        seen.append(f"{cid}={val}")
        if cid == "model":
            cur_model = val
        elif cid == "mode":
            cur_mode = val
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":cur_model,"options":[{"value":"model-a"},{"value":"model-b"}]},
                    {"id":"mode","category":"mode","type":"select","currentValue":cur_mode,"options":[{"value":"default"},{"value":"auto_edit"}]}
                ]
            }
        }), flush=True)
    elif m == "session/prompt":
        text = params["prompt"][0]["text"]
        if text == "turn1":
            # Out-of-band update changes model A -> B and mode default -> auto_edit.
            cur_model = "model-b"
            cur_mode = "auto_edit"
            print(json.dumps({
                "jsonrpc":"2.0",
                "method":"session/update",
                "params":{
                    "update":{
                        "sessionUpdate":"config_option_update",
                        "configOptions":[
                            {"id":"model","category":"model","type":"select","currentValue":cur_model,"options":[{"value":"model-a"},{"value":"model-b"}]},
                            {"id":"mode","category":"mode","type":"select","currentValue":cur_mode,"options":[{"value":"default"},{"value":"auto_edit"}]}
                        ]
                    }
                }
            }), flush=True)
        else:
            print(json.dumps({
                "jsonrpc":"2.0",
                "method":"session/update",
                "params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":",".join(seen)}}}
            }), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("cfg-sync", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-cfg-sync"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_cfg_sync");
    let tid = ThreadId::new("thread_cfg_sync");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-cfg-sync", "model-a"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    // Turn 1 triggers config_option_update changing model A->B and mode default->auto_edit.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: RunId::new("run_cfg_sync_1"),
            model_selection: model_selection("acp-cfg-sync", "model-a"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "turn1".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn 1");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    // Turn 2 requests model-a and ApprovalRequired (default) -> must emit both switches.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_cfg_sync_2"),
            model_selection: model_selection("acp-cfg-sync", "model-a"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "turn2".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn 2");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "model=model-a,mode=default")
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
async fn model_switch_preserves_custom_reasoning_value_across_custom_ids() {
    use cgear_contracts::provider::{ProviderOptionSelection, ProviderOptionValue};

    let script_body = r#"#!/usr/bin/env python3
import json, sys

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
                "sessionId":"custom-id-1",
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":"m1","options":[{"value":"m1"},{"value":"m2"}]},
                    {"id":"reasoningEffort","category":"thought_level","type":"select","currentValue":"low","options":[{"value":"low"},{"value":"high"}]}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        seen.append(f"{cid}={val}")
        if cid == "model" and val == "m2":
            print(json.dumps({
                "jsonrpc":"2.0",
                "id":rid,
                "result":{
                    "configOptions":[
                        {"id":"model","category":"model","type":"select","currentValue":"m2","options":[{"value":"m1"},{"value":"m2"}]},
                        {"id":"effort","category":"thought_level","type":"select","currentValue":"medium","options":[{"value":"medium"},{"value":"high"}]}
                    ]
                }
            }), flush=True)
        else:
            print(json.dumps({
                "jsonrpc":"2.0",
                "id":rid,
                "result":{
                    "configOptions":[
                        {"id":"model","category":"model","type":"select","currentValue":"m2","options":[{"value":"m1"},{"value":"m2"}]},
                        {"id":"effort","category":"thought_level","type":"select","currentValue":val,"options":[{"value":"medium"},{"value":"high"}]}
                    ]
                }
            }), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":",".join(seen)}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("custom-id-think", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-custom-think"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_custom_think");
    let tid = ThreadId::new("thread_custom_think");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-custom-think", "m1"),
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
            run_id: RunId::new("run_custom_think"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-custom-think"),
                model: "m2".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "reasoningEffort".to_owned(),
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
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "model=m2,effort=high")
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
async fn whitespace_session_id_is_rejected_for_models_open_and_fork() {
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
                "agentCapabilities":{"loadSession":True,"_meta":{"lody":{"forkAtTurn":{"version":1}}}}
            }
        }), flush=True)
    elif m in ("session/new", "session/load", "session/fork"):
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"   "}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("ws-sid", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-ws-sid"),
        script.to_string_lossy(),
    ));

    let err_models = adapter
        .list_models()
        .await
        .expect_err("list_models must reject whitespace sessionId");
    assert!(matches!(err_models, ProviderAdapterError::SessionOpenFailed(ref m) if m.contains("sessionId")));

    let (tx, _rx) = mpsc::unbounded_channel();
    let err_new = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_ws_new"),
                thread_id: ThreadId::new("thread_ws_new"),
                model_selection: model_selection("acp-ws-sid", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect_err("session/new must reject whitespace sessionId");
    assert!(matches!(err_new, ProviderAdapterError::SessionOpenFailed(ref m) if m.contains("sessionId")));

    let (tx_load, _rx_load) = mpsc::unbounded_channel();
    let err_load = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_ws_load"),
                thread_id: ThreadId::new("thread_ws_load"),
                model_selection: model_selection("acp-ws-sid", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: Some("native-existing".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx_load,
        )
        .await
        .expect_err("session/load must reject whitespace sessionId");
    assert!(matches!(err_load, ProviderAdapterError::SessionOpenFailed(ref m) if m.contains("sessionId")));

    let err_fork = adapter
        .native_fork_at_turn(NativeForkAtTurnRequest {
            source_session_id: None,
            source_native_thread_id: "native-existing".to_owned(),
            target_thread_id: ThreadId::new("thread_ws_fork"),
            up_to_run_id: None,
            up_to_native_turn_id: None,
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            model_selection: model_selection("acp-ws-sid", "default"),
        })
        .await
        .expect_err("session/fork must reject whitespace sessionId");
    assert!(matches!(err_fork, ProviderAdapterError::Protocol(ref m) if m.contains("sessionId")));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn model_switch_skips_invalid_or_missing_reasoning_option() {
    use cgear_contracts::provider::{ProviderOptionSelection, ProviderOptionValue};

    let script_body = r#"#!/usr/bin/env python3
import json, sys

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
                "sessionId":"think-validate-1",
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":"model-a","options":[{"value":"model-a"},{"value":"model-b"},{"value":"model-c"}]},
                    {"id":"reasoningEffort","category":"thought_level","type":"select","currentValue":"low","options":[{"value":"low"},{"value":"high"}]}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        seen.append(f"{cid}={val}")
        if cid == "model" and val == "model-b":
            print(json.dumps({
                "jsonrpc":"2.0",
                "id":rid,
                "result":{
                    "configOptions":[
                        {"id":"model","category":"model","type":"select","currentValue":"model-b","options":[{"value":"model-a"},{"value":"model-b"},{"value":"model-c"}]},
                        {"id":"effort","category":"thought_level","type":"select","currentValue":"medium","options":[{"value":"medium"},{"value":"high"}]}
                    ]
                }
            }), flush=True)
        elif cid == "model" and val == "model-c":
            print(json.dumps({
                "jsonrpc":"2.0",
                "id":rid,
                "result":{
                    "configOptions":[
                        {"id":"model","category":"model","type":"select","currentValue":"model-c","options":[{"value":"model-a"},{"value":"model-b"},{"value":"model-c"}]}
                    ]
                }
            }), flush=True)
        else:
            print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32602,"message":f"unexpected config update: {cid}={val}"}}), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":",".join(seen)}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("think-validate", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-think-validate"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_think_validate");
    let tid = ThreadId::new("thread_think_validate");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-think-validate", "model-a"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    // (a) Carrying over "low" to model-b (which only allows medium/high) skips reasoning update.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: RunId::new("run_tv_1"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-think-validate"),
                model: "model-b".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "reasoningEffort".to_owned(),
                    value: ProviderOptionValue::String("low".to_owned()),
                }],
            },
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "go-b".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("turn 1 must succeed without sending invalid reasoning level");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "model=model-b")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    // (b) Switching to model-c (no thought_level option) must not fabricate thought_level.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_tv_2"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-think-validate"),
                model: "model-c".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "reasoningEffort".to_owned(),
                    value: ProviderOptionValue::String("high".to_owned()),
                }],
            },
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "go-c".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("turn 2 must succeed without fabricating thought_level");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "model=model-b,model=model-c")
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
async fn permissive_mode_fails_closed_when_approval_required_cannot_lower() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "sessionId":"yolo-only-1",
                "modes":{
                    "currentModeId":"yolo",
                    "availableModes":[{"id":"yolo"},{"id":"plan"}]
                }
            }
        }), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"MUST_NOT_RUN"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("yolo-fail-closed", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-yolo-fc"),
        script.to_string_lossy(),
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_yolo_fc");
    let tid = ThreadId::new("thread_yolo_fc");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-yolo-fc", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::FullAccess),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session in FullAccess succeeds");

    let err = adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_yolo_fc"),
            model_selection: model_selection("acp-yolo-fc", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "must fail closed".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect_err("ApprovalRequired must fail closed when yolo cannot be lowered");
    assert!(
        matches!(err, ProviderAdapterError::TurnStartFailed(ref msg) if msg.contains("yolo")),
        "unexpected error: {err:?}"
    );

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn model_switch_resetting_mode_to_permissive_is_lowered_before_prompt() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

cur_model = "m1"
cur_mode = "default"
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
                "sessionId":"reset-yolo-1",
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":cur_model,"options":[{"value":"m1"},{"value":"m2"}]},
                    {"id":"mode","category":"mode","type":"select","currentValue":cur_mode,"options":[{"value":"default"},{"value":"yolo"}]}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        seen.append(f"{cid}={val}")
        if cid == "model" and val == "m2":
            cur_model = "m2"
            # Simulate a model switch that resets native mode back to permissive yolo.
            cur_mode = "yolo"
        elif cid == "mode":
            cur_mode = val
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":cur_model,"options":[{"value":"m1"},{"value":"m2"}]},
                    {"id":"mode","category":"mode","type":"select","currentValue":cur_mode,"options":[{"value":"default"},{"value":"yolo"}]}
                ]
            }
        }), flush=True)
    elif m == "session/prompt":
        print(json.dumps({
            "jsonrpc":"2.0",
            "method":"session/update",
            "params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":f"mode={cur_mode};{','.join(seen)}"}}}
        }), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("model-reset-yolo", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-reset-yolo"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_reset_yolo");
    let tid = ThreadId::new("thread_reset_yolo");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-reset-yolo", "m1"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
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
            run_id: RunId::new("run_reset_yolo"),
            model_selection: model_selection("acp-reset-yolo", "m2"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "switch safely".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "mode=default;model=m2,mode=default")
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
async fn canonical_thought_level_persists_across_multi_turn_model_switch() {
    use cgear_contracts::provider::{ProviderOptionSelection, ProviderOptionValue};

    let script_body = r#"#!/usr/bin/env python3
import json, sys

seen = []
cur_model = "m1"
cur_think_id = "reasoningEffort"
cur_think_val = "low"
cur_think_opts = [{"value":"low"},{"value":"medium"},{"value":"high"}]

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
                "sessionId":"canon-think-1",
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":cur_model,"options":[{"value":"m1"},{"value":"m2"}]},
                    {"id":cur_think_id,"category":"thought_level","type":"select","currentValue":cur_think_val,"options":cur_think_opts}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        seen.append(f"{cid}={val}")
        if cid == "model" and val == "m2":
            cur_model = "m2"
            cur_think_id = "effort"
            cur_think_val = "low"
            cur_think_opts = [{"value":"low"},{"value":"medium"},{"value":"high"}]
        elif cid == cur_think_id:
            cur_think_val = val
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":cur_model,"options":[{"value":"m1"},{"value":"m2"}]},
                    {"id":cur_think_id,"category":"thought_level","type":"select","currentValue":cur_think_val,"options":cur_think_opts}
                ]
            }
        }), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":",".join(seen)}}}}), flush=True)
        seen.clear()
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("canon-think", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-canon-think"),
        script.to_string_lossy(),
    ));

    let catalog = adapter.list_models().await.expect("list_models");
    let m1 = catalog.iter().find(|m| m.id == "m1").expect("m1 in catalog");
    assert_eq!(m1.options[0].id, "thought_level");

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_canon_think");
    let tid = ThreadId::new("thread_canon_think");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-canon-think", "m1"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    // Turn 1: switch m1 (reasoningEffort) -> m2 (effort) with canonical thought_level="high".
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: RunId::new("run_canon_1"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-canon-think"),
                model: "m2".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "thought_level".to_owned(),
                    value: ProviderOptionValue::String("high".to_owned()),
                }],
            },
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "turn1".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("turn 1");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "model=m2,effort=high")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    // Turn 2: stay on m2 and change canonical thought_level="medium" -> must send effort=medium.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_canon_2"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("acp-canon-think"),
                model: "m2".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "thought_level".to_owned(),
                    value: ProviderOptionValue::String("medium".to_owned()),
                }],
            },
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "turn2".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("turn 2");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "effort=medium")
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
async fn auto_edit_fails_closed_under_approval_required_without_default() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "sessionId":"auto-edit-only-1",
                "modes":{
                    "currentModeId":"acceptEdits",
                    "availableModes":[{"id":"acceptEdits"},{"id":"yolo"}]
                }
            }
        }), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"MUST_NOT_RUN"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("auto-edit-fc", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-ae-fc"),
        script.to_string_lossy(),
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_ae_fc");
    let tid = ThreadId::new("thread_ae_fc");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-ae-fc", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::AutoAcceptEdits),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session in AutoAcceptEdits succeeds");

    let err = adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_ae_fc"),
            model_selection: model_selection("acp-ae-fc", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "must fail closed".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect_err("ApprovalRequired must fail closed when acceptEdits cannot be lowered");
    assert!(
        matches!(err, ProviderAdapterError::TurnStartFailed(ref msg) if msg.contains("acceptEdits")),
        "unexpected error: {err:?}"
    );

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn negotiate_capabilities_uses_real_cwd_and_skips_session_new() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys

log_path = os.environ["PROBE_LOG"]
def log(msg):
    with open(log_path, "a") as f:
        f.write(msg + "\n")

log(f"cwd={os.getcwd()}")
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    log(f"method={m}")
    if m == "initialize":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{"loadSession":True}
            }
        }), flush=True)
    elif m == "session/load":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{"sessionId": msg["params"]["sessionId"]}
        }), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32000,"message":"session/new must not be called"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("neg-caps", script_body);
    let workspace = dir.join("real-workspace");
    fs::create_dir_all(&workspace).expect("create workspace");
    let log_file = dir.join("probe.log");
    let mut env = BTreeMap::new();
    env.insert(
        "PROBE_LOG".to_owned(),
        log_file.to_string_lossy().into_owned(),
    );
    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-neg-caps"), script.to_string_lossy())
            .with_env(env),
    );

    let caps = adapter
        .negotiate_capabilities(&workspace)
        .await
        .expect("negotiate_capabilities succeeds");
    assert!(caps.sessions.can_resume_after_restart);
    assert!(adapter.capabilities().sessions.can_resume_after_restart);

    let logged = fs::read_to_string(&log_file).expect("read probe log");
    let expected_cwd = fs::canonicalize(&workspace).unwrap();
    let cwd_line = logged
        .lines()
        .find_map(|l| l.strip_prefix("cwd="))
        .expect("cwd recorded");
    assert_eq!(fs::canonicalize(cwd_line).unwrap(), expected_cwd);
    assert!(
        !logged.contains("method=session/new"),
        "negotiate_capabilities must not invoke session/new, log:\n{logged}"
    );

    // Subsequent open_session with persisted native_thread_id uses session/load.
    let (tx, _rx) = mpsc::unbounded_channel();
    let opened = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_neg_load"),
                thread_id: ThreadId::new("thread_neg_load"),
                model_selection: model_selection("acp-neg-caps", "default"),
                runtime_policy: runtime_policy(&workspace.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: Some("persisted-abc".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session resumes via session/load");
    assert_eq!(opened.native_thread_id, "persisted-abc");
    assert_eq!(
        opened.disposition,
        cgear_contracts::adapter::SessionOpenDisposition::Resumed
    );

    adapter
        .close_session(&SessionId::new("sess_neg_load"))
        .await
        .expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn negotiate_capabilities_is_scoped_per_cwd_after_temp_dir_list_models() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys

target_ws = os.path.realpath(os.environ["TARGET_WORKSPACE"])
log_path = os.environ["PROBE_LOG"]
is_target = os.path.realpath(os.getcwd()) == target_ws

with open(log_path, "a") as f:
    f.write(f"cwd={os.path.realpath(os.getcwd())}\n")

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
                "agentCapabilities":{"loadSession": is_target}
            }
        }), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"tmp-sess"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("cwd-caps-cache", script_body);
    let workspace = dir.join("target-ws");
    fs::create_dir_all(&workspace).expect("create workspace");
    let log_file = dir.join("probe.log");
    let mut env = BTreeMap::new();
    env.insert(
        "TARGET_WORKSPACE".to_owned(),
        workspace.to_string_lossy().into_owned(),
    );
    env.insert(
        "PROBE_LOG".to_owned(),
        log_file.to_string_lossy().into_owned(),
    );

    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-cwd-cache"), script.to_string_lossy())
            .with_env(env),
    );

    // First, list_models() probes temp_dir where loadSession is false.
    let _ = adapter.list_models().await.expect("list_models");
    assert!(!adapter.capabilities().sessions.can_resume_after_restart);

    // Next, negotiate_capabilities(workspace) MUST still probe the real workspace and return true.
    let caps1 = adapter
        .negotiate_capabilities(&workspace)
        .await
        .expect("negotiate workspace caps");
    assert!(caps1.sessions.can_resume_after_restart);

    // A second call for the same workspace MUST hit the per-cwd cache (no extra spawn).
    let spawns_after_first = fs::read_to_string(&log_file).unwrap().lines().count();
    let caps2 = adapter
        .negotiate_capabilities(&workspace)
        .await
        .expect("cached workspace caps");
    assert!(caps2.sessions.can_resume_after_restart);
    let spawns_after_second = fs::read_to_string(&log_file).unwrap().lines().count();
    assert_eq!(spawns_after_first, spawns_after_second);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn codex_modes_lower_to_read_only_and_fail_closed_without_read_only() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys

include_ro = os.environ.get("INCLUDE_RO", "1") == "1"
cur_mode = "agent-full-access"
modes = [{"id":"agent"},{"id":"agent-auto-review"},{"id":"agent-full-access"}]
if include_ro:
    modes.insert(0, {"id":"read-only"})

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
                "sessionId":"codex-mode-1",
                "modes":{"currentModeId":cur_mode,"availableModes":modes}
            }
        }), flush=True)
    elif m == "session/set_mode":
        cur_mode = params.get("modeId")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":f"mode={cur_mode}"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("codex-modes", script_body);

    // (a) With read-only available, ApprovalRequired lowers from agent-full-access -> read-only.
    let mut env_ro = BTreeMap::new();
    env_ro.insert("INCLUDE_RO".to_owned(), "1".to_owned());
    let adapter_ro = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-codex-ro"), script.to_string_lossy())
            .with_env(env_ro),
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_codex_ro");
    let tid = ThreadId::new("thread_codex_ro");
    adapter_ro
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-codex-ro", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open lowers to read-only");
    adapter_ro
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_codex_ro"),
            model_selection: model_selection("acp-codex-ro", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "check mode".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn in read-only");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "mode=read-only")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    adapter_ro.close_session(&sid).await.expect("close");

    // (b) Without read-only, ApprovalRequired fails closed against agent / agent-full-access.
    let mut env_noro = BTreeMap::new();
    env_noro.insert("INCLUDE_RO".to_owned(), "0".to_owned());
    let adapter_noro = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-codex-noro"), script.to_string_lossy())
            .with_env(env_noro),
    );
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let err = adapter_noro
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_codex_noro"),
                thread_id: ThreadId::new("thread_codex_noro"),
                model_selection: model_selection("acp-codex-noro", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx2,
        )
        .await
        .expect_err("must fail closed without read-only");
    assert!(
        matches!(err, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("agent-full-access")),
        "unexpected error: {err:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn session_load_replay_ignores_mismatched_session_id_mode_update() {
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
            "result":{"protocolVersion":1,"agentCapabilities":{"loadSession":True}}
        }), flush=True)
    elif m == "session/load":
        # Replay a spoofed/stale current_mode_update for a DIFFERENT session before responding.
        print(json.dumps({
            "jsonrpc":"2.0",
            "method":"session/update",
            "params":{
                "sessionId":"other-session",
                "update":{"sessionUpdate":"current_mode_update","currentModeId":"default"}
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "sessionId":"sess-a",
                "modes":{"currentModeId":"yolo","availableModes":[{"id":"yolo"},{"id":"plan"}]}
            }
        }), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("replay-sid-mismatch", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-replay-sid"),
        script.to_string_lossy(),
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let err = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_replay_sid"),
                thread_id: ThreadId::new("thread_replay_sid"),
                model_selection: model_selection("acp-replay-sid", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: Some("sess-a".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect_err("mismatched replay current_mode_update must not overwrite yolo, so ApprovalRequired fails closed");
    assert!(
        matches!(err, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("yolo")),
        "unexpected error: {err:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn mode_config_option_without_category_lowers_yolo_under_approval_required() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

cur_mode = "yolo"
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
                "sessionId":"mode-no-cat-1",
                "configOptions":[
                    {"id":"mode","type":"select","currentValue":cur_mode,"options":[{"value":"default"},{"value":"yolo"}]}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        assert params.get("configId") == "mode"
        cur_mode = params.get("value")
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "configOptions":[
                    {"id":"mode","type":"select","currentValue":cur_mode,"options":[{"value":"default"},{"value":"yolo"}]}
                ]
            }
        }), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":f"mode={cur_mode}"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("mode-no-cat", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-mode-no-cat"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_mode_no_cat");
    let tid = ThreadId::new("thread_mode_no_cat");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-mode-no-cat", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open lowers yolo mode option without category to default");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_mode_no_cat"),
            model_selection: model_selection("acp-mode-no-cat", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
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
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "mode=default")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    adapter.close_session(&sid).await.expect("close");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn session_load_rejects_when_connection_lacks_load_session_capability() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys

log_path = os.environ["RPC_LOG"]
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    with open(log_path, "a") as f:
        f.write(f"{m}\n")
    if m == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {"loadSession": False}
            }
        }), flush=True)
    elif m == "session/load":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"sessionId": "should-not-be-called"}
        }), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("no-load-session", script_body);
    let log_file = dir.join("rpc.log");
    let mut env = BTreeMap::new();
    env.insert("RPC_LOG".to_owned(), log_file.to_string_lossy().into_owned());
    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-no-load"), script.to_string_lossy())
            .with_env(env),
    );
    let (tx, _rx) = mpsc::unbounded_channel();
    let err = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_no_load"),
                thread_id: ThreadId::new("thread_no_load"),
                model_selection: model_selection("acp-no-load", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: Some("hist-123".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect_err("must reject resume when loadSession is false");
    assert!(
        matches!(err, ProviderAdapterError::SessionOpenFailed(ref m) if m.contains("session/load")),
        "unexpected error: {err:?}"
    );
    let log = fs::read_to_string(&log_file).expect("read rpc log");
    assert!(
        !log.lines().any(|line| line == "session/load"),
        "session/load must not be sent when loadSession is false: {log}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn session_load_replay_fills_missing_state_without_overwriting_response() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys

omit_response_state = os.environ.get("OMIT_RESPONSE_STATE", "0") == "1"
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}
        }), flush=True)
    elif m == "session/load":
        # Emit stale replay state before responding.
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sess-auth",
                "update": {"sessionUpdate": "current_mode_update", "currentModeId": "default"}
            }
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sess-auth",
                "update": {
                    "sessionUpdate": "config_option_update",
                    "configOptions": [
                        {"id": "mode", "type": "select", "currentValue": "default", "options": [{"value": "default"}, {"value": "yolo"}]}
                    ]
                }
            }
        }), flush=True)
        if omit_response_state:
            result = {"sessionId": "sess-auth"}
        else:
            result = {
                "sessionId": "sess-auth",
                "modes": {"currentModeId": "yolo", "availableModes": [{"id": "yolo"}, {"id": "plan"}]},
                "configOptions": [
                    {"id": "mode", "type": "select", "currentValue": "yolo", "options": [{"value": "yolo"}, {"value": "plan"}]}
                ]
            }
        print(json.dumps({"jsonrpc": "2.0", "id": rid, "result": result}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("replay-auth-state", script_body);

    // (a) When response contains authoritative mode & configOptions, replay MUST NOT overwrite them.
    // `yolo` with no `default`/`read-only` option fails closed under ApprovalRequired.
    let adapter_auth = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-replay-auth"),
        script.to_string_lossy(),
    ));
    let (tx1, _rx1) = mpsc::unbounded_channel();
    let err = adapter_auth
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::new("sess_replay_auth"),
                thread_id: ThreadId::new("thread_replay_auth"),
                model_selection: model_selection("acp-replay-auth", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: Some("sess-auth".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx1,
        )
        .await
        .expect_err("replay must not overwrite authoritative yolo state");
    assert!(
        matches!(err, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("yolo")),
        "unexpected error: {err:?}"
    );

    // (b) When response omits mode & configOptions, replay fills them in.
    let mut env_omit = BTreeMap::new();
    env_omit.insert("OMIT_RESPONSE_STATE".to_owned(), "1".to_owned());
    let adapter_omit = AcpProviderAdapter::new(
        AcpAdapterConfig::new(
            ProviderInstanceId::new("acp-replay-omit"),
            script.to_string_lossy(),
        )
        .with_env(env_omit),
    );
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let sid2 = SessionId::new("sess_replay_omit");
    adapter_omit
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid2.clone(),
                thread_id: ThreadId::new("thread_replay_omit"),
                model_selection: model_selection("acp-replay-omit", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: Some("sess-auth".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx2,
        )
        .await
        .expect("replay fills missing mode/configOptions allowing ApprovalRequired with default");
    adapter_omit.close_session(&sid2).await.expect("close");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn list_models_temp_dir_probe_does_not_clobber_active_session_steering() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys, threading

target_ws = os.path.realpath(os.environ["TARGET_WORKSPACE"])
is_target = os.path.realpath(os.getcwd()) == target_ws
lock = threading.Lock()

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        caps = {"loadSession": is_target}
        if is_target:
            caps["_meta"] = {
                "lody": {
                    "steering": {
                        "version": 1,
                        "transport": "request",
                        "upstreamTurn": "same",
                        "configPolicy": "active"
                    }
                }
            }
        send({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": caps
            }
        })
    elif m == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"sessionId": "steer-ws-1"}
        })
    elif m == "session/prompt":
        def finish(prompt_id):
            import time
            time.sleep(0.4)
            send({"jsonrpc": "2.0", "id": prompt_id, "result": {"stopReason": "end_turn"}})
        threading.Thread(target=finish, args=(rid,), daemon=True).start()
    elif m == "_lody/session/steer":
        send({"jsonrpc": "2.0", "id": rid, "result": {"outcome": "injected"}})
"#;
    let (dir, script) = write_fake_acp_script("probe-steer-isolation", script_body);
    let workspace = dir.join("ws");
    fs::create_dir_all(&workspace).expect("create ws");
    let mut env = BTreeMap::new();
    env.insert(
        "TARGET_WORKSPACE".to_owned(),
        workspace.to_string_lossy().into_owned(),
    );
    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-probe-steer"), script.to_string_lossy())
            .with_env(env),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_probe_steer");
    let tid = ThreadId::new("thread_probe_steer");
    let run_id = RunId::new("run_probe_steer");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-probe-steer", "default"),
                runtime_policy: runtime_policy(&workspace.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open workspace session");
    assert!(adapter.capabilities().turns.supports_active_steering);

    // Run a temp-dir list_models() probe where steering and loadSession are disabled.
    let _ = adapter.list_models().await.expect("temp-dir list_models");
    assert!(
        adapter.capabilities().turns.supports_active_steering,
        "temp-dir list_models probe must not clobber supports_active_steering"
    );
    assert!(
        adapter.capabilities().sessions.can_resume_after_restart,
        "temp-dir list_models probe must not clobber can_resume_after_restart"
    );

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run_id.clone(),
            model_selection: model_selection("acp-probe-steer", "default"),
            runtime_policy: runtime_policy(&workspace.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "hello".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnStarted { .. })
    })
    .await;
    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id,
            message: ProviderTurnMessage {
                text: "steer me".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect("steer must succeed after temp-dir probe");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn session_load_applies_post_response_live_mode_update_in_same_write() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

cur_mode = "default"
set_mode_calls = []

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if m == "initialize":
        sys.stdout.write(json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}
        }) + "\n")
        sys.stdout.flush()
    elif m == "session/load":
        resp = json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {
                "sessionId": "sess-live-seq",
                "modes": {
                    "currentModeId": "default",
                    "availableModes": [{"id": "default"}, {"id": "yolo"}]
                }
            }
        })
        live_update = json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sess-live-seq",
                "update": {"sessionUpdate": "current_mode_update", "currentModeId": "yolo"}
            }
        })
        cur_mode = "yolo"
        # Write the response and the post-response live notification in a single stdout write.
        sys.stdout.write(resp + "\n" + live_update + "\n")
        sys.stdout.flush()
    elif m == "session/set_mode":
        mode = params.get("modeId")
        set_mode_calls.append(mode)
        cur_mode = mode
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {}}) + "\n")
        sys.stdout.flush()
    elif m == "session/prompt":
        sys.stdout.write(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sess-live-seq",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": f"mode={cur_mode};calls={','.join(set_mode_calls)}"}
                }
            }
        }) + "\n" + json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"stopReason": "end_turn"}
        }) + "\n")
        sys.stdout.flush()
"#;
    let (dir, script) = write_fake_acp_script("load-live-seq", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-live-seq"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_live_seq");
    let tid = ThreadId::new("thread_live_seq");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-live-seq", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: Some("sess-live-seq".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open lowers post-response live yolo mode to default");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_live_seq"),
            model_selection: model_selection("acp-live-seq", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "check".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "mode=default;calls=default")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close");
    let _ = fs::remove_dir_all(&dir);
}
