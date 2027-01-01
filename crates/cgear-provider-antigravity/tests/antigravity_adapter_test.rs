use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::Duration;

use cgear_contracts::adapter::{
    ProviderAdapter, ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderRuntimePolicy,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderTurnMessage,
};
use cgear_contracts::ids::{IsoDateTime, ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{
    Actor, ApprovalDecision, ChatAttachment, CreationSource, RuntimeRequestKind, TokenUsage,
    ToolCallStatus,
};
use cgear_contracts::settings::{McpServerConfig, McpTransport};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::{
    ModelSelection, ProviderDriverKind, ProviderOptionSelection, ProviderOptionValue,
    ProviderStatus, RuntimePolicyEnforcement,
};
use cgear_provider_antigravity::{
    ANTIGRAVITY_DEFAULT_MODEL, AntigravityAdapterConfig, AntigravityProviderAdapter,
    CGEAR_MCP_BEARER_TOKEN_ENV, CGEAR_MCP_URL_ENV, antigravity_capabilities,
    antigravity_permission_mode, antigravity_session_mode, antigravity_steers_with_prompt,
    probe_status,
};
use serde_json::json;
use tokio::sync::mpsc;

const FAKE_AGY_SCRIPT: &str = r#"#!/usr/bin/env python3
import json, sys, os, threading, time

log_path = os.environ.get("FAKE_AGY_LOG")
fake_version = os.environ.get("FAKE_AGY_VERSION", "1.6.1")
stdout_lock = threading.Lock()

def log(obj):
    if not log_path:
        return
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj) + "\n")

def send(obj):
    with stdout_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

def recv():
    line = sys.stdin.readline()
    if not line:
        return None
    return json.loads(line)

if len(sys.argv) >= 2 and sys.argv[1] == "--version":
    print(fake_version)
    sys.exit(0)

# Log argv for verification
log({"argv": sys.argv[1:]})

session_id = "acp-session-123"
pending_prompt_id = None
pending_prompt_mode = None
pending_perm_id = None

def read_config_options():
    return [
        {
            "id": "model",
            "category": "model",
            "type": "select",
            "currentValue": "gemini-4-hydrogen",
            "options": [
                {"value": "gemini-4-hydrogen", "name": "Gemini Hydrogen"},
                {"value": "gemini-4-neon", "name": "Gemini Neon"},
            ],
        },
        {
            "id": "thought_level",
            "category": "thought_level",
            "type": "select",
            "currentValue": "medium",
            "options": [
                {"value": "low", "name": "Low"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"},
            ],
        },
    ]

while True:
    msg = recv()
    if msg is None:
        break
    log({"in": msg})
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        raw_caps = os.environ.get("FAKE_AGY_PROMPT_CAPABILITIES")
        if raw_caps is None:
            agent_caps = {"promptCapabilities": {"image": True, "embeddedContext": True}}
        elif raw_caps == "none":
            agent_caps = {}
        else:
            agent_caps = {"promptCapabilities": json.loads(raw_caps)}
        send({
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": 1,
                "agentInfo": {"name": "fake-agy", "version": fake_version},
                "agentCapabilities": agent_caps,
            },
        })
    elif method == "session/new":
        if os.environ.get("FAKE_AGY_AUTH_REQUIRED") == "1":
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {
                    "code": -32000,
                    "message": "Authentication required",
                },
            })
            continue
        config_options = (
            [] if os.environ.get("FAKE_AGY_EMPTY_MODELS") == "1" else read_config_options()
        )
        send({
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "sessionId": session_id,
                "modes": {
                    "currentModeId": "default",
                    "availableModes": [
                        {"id": "default", "name": "Default"},
                        {"id": "auto", "name": "Auto"},
                    ],
                },
                "configOptions": config_options,
            },
        })
    elif method == "session/load":
        if params.get("sessionId") == "missing-session":
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32002, "message": "Session not found"},
            })
        else:
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "sessionId": params.get("sessionId"),
                    "modes": {
                        "currentModeId": "default",
                        "availableModes": [{"id": "default", "name": "Default"}],
                    },
                    "configOptions": read_config_options(),
                },
            })
    elif method in ("session/set_mode", "session/set_config_option", "session/set_model"):
        send({
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "configOptions": read_config_options(),
            },
        })
    elif method == "session/prompt":
        text = (params.get("prompt") or [{}])[0].get("text", "")
        if pending_prompt_id is not None and pending_prompt_mode == "STEER_TOOL":
            primary_id = pending_prompt_id
            steer_id = msg_id
            pending_prompt_id = None
            pending_prompt_mode = None
            log({"steer_prompt": text})
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-steer",
                        "status": "completed",
                        "rawOutput": {"combinedOutput": "tool-done", "exitCode": 0},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "usage_update",
                        "inputTokens": 10,
                        "outputTokens": 5,
                        "totalTokens": 15,
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "Steered reply"},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "id": primary_id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15},
                },
            })
            def finish_steer(sid):
                time.sleep(0.12)
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": session_id,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": " done"},
                        },
                    },
                })
                send({
                    "jsonrpc": "2.0",
                    "id": sid,
                    "result": {
                        "stopReason": "end_turn",
                        "usage": {"inputTokens": 20, "outputTokens": 10, "totalTokens": 30},
                    },
                })
            threading.Thread(target=finish_steer, args=(steer_id,), daemon=True).start()
            continue
        elif pending_prompt_id is not None and pending_prompt_mode == "STEER_HANG":
            log({"steer_hang_received": text})
            # Intentionally leave steer prompt unanswered to verify cancel does not hang.
            continue
        if text == "STREAM":
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": {"type": "text", "text": "Thinking..."},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "plan",
                        "entries": [{"content": "Step 1", "status": "in_progress"}],
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-1",
                        "title": "Run echo hi",
                        "kind": "execute",
                        "status": "in_progress",
                        "rawInput": {"CommandLine": "echo hi"},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-1",
                        "status": "completed",
                        "rawOutput": {"combinedOutput": "hi\n", "exitCode": 0},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-fail",
                        "title": "Run false",
                        "kind": "execute",
                        "status": "completed",
                        "rawOutput": {"combinedOutput": "boom", "exitCode": 2},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "Hello "},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "world!"},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"stopReason": "end_turn"},
            })
        elif text == "PERMISSION":
            pending_prompt_id = msg_id
            pending_perm_id = "perm-1"
            send({
                "jsonrpc": "2.0",
                "id": pending_perm_id,
                "method": "session/request_permission",
                "params": {
                    "sessionId": session_id,
                    "toolCall": {
                        "toolCallId": "tc-perm",
                        "title": "Run rm -rf /tmp/x",
                        "kind": "execute",
                        "rawInput": {"CommandLine": "rm -rf /tmp/x"},
                    },
                    "options": [
                        {"optionId": "allow-once", "kind": "allow_once", "name": "Allow once"},
                        {"optionId": "deny-once", "kind": "reject_once", "name": "Deny"},
                    ],
                },
            })
        elif text == "DECLINE":
            pending_prompt_id = msg_id
            pending_perm_id = "perm-2"
            send({
                "jsonrpc": "2.0",
                "id": pending_perm_id,
                "method": "session/request_permission",
                "params": {
                    "sessionId": session_id,
                    "toolCall": {
                        "toolCallId": "tc-decline",
                        "title": "Edit foo.rs",
                        "kind": "edit",
                    },
                    "options": [
                        {"optionId": "allow-once", "kind": "allow_once", "name": "Allow once"},
                    ],
                },
            })
        elif text == "QUESTION":
            pending_prompt_id = msg_id
            pending_perm_id = "q-1"
            send({
                "jsonrpc": "2.0",
                "id": pending_perm_id,
                "method": "session/request_permission",
                "params": {
                    "sessionId": session_id,
                    "toolCall": {
                        "toolCallId": "interaction_42",
                        "title": "Pick a color",
                        "kind": "other",
                    },
                    "options": [
                        {"optionId": "opt_red", "kind": "allow_once", "name": "Red"},
                        {"optionId": "opt_blue", "kind": "allow_once", "name": "Blue"},
                    ],
                },
            })
        elif text == "CANCEL":
            pending_prompt_id = msg_id
            pending_prompt_mode = "CANCEL"
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-hang",
                        "title": "Sleep forever",
                        "kind": "execute",
                        "status": "in_progress",
                    },
                },
            })
        elif text == "STEER_TOOL":
            pending_prompt_id = msg_id
            pending_prompt_mode = "STEER_TOOL"
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "Working..."},
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "usage_update",
                        "inputTokens": 3,
                        "outputTokens": 2,
                        "totalTokens": 5,
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-steer",
                        "title": "Run long tool",
                        "kind": "execute",
                        "status": "in_progress",
                        "rawInput": {"CommandLine": "sleep 1"},
                    },
                },
            })
        elif text == "STEER_HANG":
            pending_prompt_id = msg_id
            pending_prompt_mode = "STEER_HANG"
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-hang",
                        "title": "Sleep forever",
                        "kind": "execute",
                        "status": "in_progress",
                    },
                },
            })
        elif text == "HOLD":
            pending_prompt_id = msg_id
            pending_prompt_mode = "HOLD"
        elif text == "USAGE_MULTI_STEP":
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "usage_update",
                        "inputTokens": 50000,
                        "outputTokens": 10000,
                        "totalTokens": 60000,
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "usage_update",
                        "inputTokens": 60000,
                        "outputTokens": 10000,
                        "totalTokens": 70000,
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {
                        "inputTokens": 110000,
                        "outputTokens": 20000,
                        "totalTokens": 130000,
                    },
                },
            })
        elif text == "USAGE_NOTIFY":
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "usage_update",
                        "inputTokens": 10,
                        "outputTokens": 5,
                        "cachedReadTokens": 3,
                        "totalTokens": 18,
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"stopReason": "end_turn"},
            })
        elif text == "USAGE_RESULT":
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {
                        "inputTokens": 20,
                        "outputTokens": 7,
                        "cachedReadTokens": 4,
                        "totalTokens": 31,
                    },
                },
            })
        else:
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"stopReason": "end_turn"},
            })
    elif method == "session/cancel":
        if pending_prompt_id is not None:
            send({
                "jsonrpc": "2.0",
                "id": pending_prompt_id,
                "result": {"stopReason": "cancelled"},
            })
            pending_prompt_id = None
    elif msg_id is not None and "result" in msg and msg_id == pending_perm_id:
        outcome = msg["result"].get("outcome", {})
        log({"permission_response": outcome})
        pending_perm_id = None
        if pending_prompt_id is not None:
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {
                            "type": "text",
                            "text": f"outcome={outcome.get('outcome')}:{outcome.get('optionId', '')}",
                        },
                    },
                },
            })
            send({
                "jsonrpc": "2.0",
                "id": pending_prompt_id,
                "result": {"stopReason": "end_turn"},
            })
            pending_prompt_id = None
"#;

fn write_fake_agy(name: &str) -> (PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "cgear-antigravity-test-{}-{}",
        name,
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("fake-agy.py");
    let log = dir.join("rpc.log");
    std::fs::write(&script, FAKE_AGY_SCRIPT).unwrap();
    let mut perms = std::fs::metadata(&script).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).unwrap();
    (script, log)
}

fn read_log(path: &PathBuf) -> Vec<serde_json::Value> {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    text.lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn test_policy(runtime_mode: RuntimeMode, env: BTreeMap<String, String>) -> ProviderRuntimePolicy {
    ProviderRuntimePolicy {
        runtime_mode,
        interaction_mode: InteractionMode::Default,
        cwd: Some(std::env::temp_dir().to_string_lossy().into_owned()),
        max_runtime_mode: None,
        env,
            lead_gating: None,
            isolate_external_mcp: false,
    }
}

fn test_message(text: &str) -> ProviderTurnMessage {
    ProviderTurnMessage {
        text: text.to_owned(),
        sender_thread_id: None,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
    }
}

async fn recv_event(rx: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> ProviderEvent {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timed out waiting for ProviderEvent")
        .expect("event channel closed unexpectedly")
}

#[test]
fn capabilities_and_mode_mapping_match_contract() {
    let caps = antigravity_capabilities();
    assert_eq!(
        caps.runtime_policy_enforcement,
        RuntimePolicyEnforcement::Native
    );
    assert!(caps.streaming.streams_assistant_text);
    assert!(caps.streaming.streams_reasoning);
    assert!(caps.streaming.streams_tool_output);
    assert!(caps.turns.supports_interrupt);
    assert!(caps.tools.supports_mcp_tools);
    assert!(caps.approvals.supports_command_approval);
    assert!(caps.approvals.supports_file_change_approval);
    assert!(caps.approvals.supports_structured_questions);
    assert!(!caps.emits_compaction_signal);
    assert!(!caps.supports_checkpoint_rewind);
    assert!(!caps.session_activity);
    assert!(caps.structured_usage);
    assert!(!caps.rate_limits);
    assert!(!caps.subagent_events);
    assert!(!caps.native_fork_at_turn);
    assert_eq!(
        caps.source,
        Some(cgear_contracts::ProviderCapabilitiesSource::Static)
    );

    let negotiated = cgear_provider_antigravity::antigravity_capabilities_from_initialize(
        &serde_json::json!({
            "agentInfo": { "version": "1.5.26" },
            "agentCapabilities": { "promptCapabilities": { "image": true } }
        }),
        None,
    );
    assert!(negotiated.turns.supports_active_steering);
    assert!(!negotiated.emits_compaction_signal);
    assert!(!negotiated.supports_checkpoint_rewind);
    assert_eq!(
        negotiated.source,
        Some(cgear_contracts::ProviderCapabilitiesSource::Negotiated)
    );

    assert_eq!(antigravity_permission_mode(RuntimeMode::FullAccess), "yolo");
    assert_eq!(
        antigravity_permission_mode(RuntimeMode::AutoAcceptEdits),
        "auto_edit"
    );
    assert_eq!(antigravity_permission_mode(RuntimeMode::Auto), "auto");
    assert_eq!(
        antigravity_permission_mode(RuntimeMode::ApprovalRequired),
        "default"
    );

    assert_eq!(antigravity_session_mode("yolo", &[]), "default");
    assert_eq!(antigravity_session_mode("auto_edit", &[]), "default");
    assert_eq!(
        antigravity_session_mode("auto", &["default".to_owned(), "auto".to_owned()]),
        "auto"
    );
    assert_eq!(
        antigravity_session_mode("auto", &["default".to_owned()]),
        "default"
    );
}

#[tokio::test]
async fn list_models_reads_advertised_options_and_errors_when_missing() {
    let (script, log) = write_fake_agy("models");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());

    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-test"))
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env),
    );
    assert_eq!(adapter.driver(), ProviderDriverKind::Antigravity);

    let models = adapter.list_models().await.unwrap();
    assert_eq!(models.len(), 3);
    assert_eq!(models[0].id, ANTIGRAVITY_DEFAULT_MODEL);
    assert_eq!(models[0].is_default, Some(true));
    assert_eq!(models[1].id, "gemini-4-hydrogen");
    assert_eq!(models[1].options.len(), 1);
    assert_eq!(models[1].options[0].id, "thought_level");
    assert_eq!(models[2].id, "gemini-4-neon");

    // Missing binary must surface a spawn error instead of reporting a fallback catalog.
    let missing_bin = "/nonexistent/path/to/agy-binary-does-not-exist";
    let missing = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-missing"))
            .with_binary_path(missing_bin),
    );
    let err = missing
        .list_models()
        .await
        .expect_err("missing agy binary should fail list_models");
    let msg = err.to_string();
    assert!(
        msg.contains(missing_bin) && msg.contains("PATH"),
        "expected missing binary and PATH guidance, got: {msg}"
    );
}

#[tokio::test]
async fn list_models_falls_back_to_default_when_cli_returns_empty_catalog() {
    let (script, log) = write_fake_agy("empty-models");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_EMPTY_MODELS".to_owned(), "1".to_owned());

    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-empty-models"))
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env),
    );

    let fallback = adapter.list_models().await.unwrap();
    assert_eq!(fallback.len(), 1);
    assert_eq!(fallback[0].id, ANTIGRAVITY_DEFAULT_MODEL);
    assert_eq!(fallback[0].is_default, Some(true));
}

#[test]
fn spawn_options_only_isolate_app_data_dir_when_gemini_dir_is_set() {
    let default_opts = cgear_provider_antigravity::build_antigravity_acp_spawn_options(
        "agy",
        None,
        None,
        &[],
        None,
        &BTreeMap::new(),
    );
    assert_eq!(default_opts.args, vec!["acp"]);

    let custom_dir = PathBuf::from("/tmp/custom-gemini-dir");
    let isolated_opts = cgear_provider_antigravity::build_antigravity_acp_spawn_options(
        "agy",
        Some(&custom_dir),
        None,
        &[],
        None,
        &BTreeMap::new(),
    );
    assert_eq!(
        isolated_opts.args,
        vec!["acp", "--gemini-dir", "/tmp/custom-gemini-dir", "--app-data-dir", "antigravity-acp"]
    );
}

#[tokio::test]
async fn list_models_surfaces_authentication_required_error() {
    let (script, log) = write_fake_agy("auth-required");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_AUTH_REQUIRED".to_owned(), "1".to_owned());

    let default_adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-unauth"))
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );
    let err = default_adapter
        .list_models()
        .await
        .expect_err("auth failure should not silently fall back to default catalog");
    assert!(
        err.to_string().contains("Antigravity authentication required")
            && err.to_string().contains("agy login"),
        "unexpected error: {err}"
    );

    let isolated_adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-unauth-isolated"))
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_gemini_dir(PathBuf::from("/tmp/isolated-agy"))
            .with_env(env),
    );
    let isolated_err = isolated_adapter
        .list_models()
        .await
        .expect_err("isolated auth failure should surface error");
    assert!(
        isolated_err.to_string().contains("Antigravity authentication required")
            && isolated_err.to_string().contains("--gemini-dir /tmp/isolated-agy"),
        "unexpected isolated error: {isolated_err}"
    );
}

#[tokio::test]
async fn open_session_injects_mcp_falls_back_from_load_and_streams_turn() {
    let (script, log) = write_fake_agy("stream");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert(CGEAR_MCP_URL_ENV.to_owned(), "http://127.0.0.1:4321/mcp".to_owned());
    env.insert(CGEAR_MCP_BEARER_TOKEN_ENV.to_owned(), "secret-token".to_owned());

    let instance_id = ProviderInstanceId::new("agy-stream");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();

    let native_id = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                native_thread_id: Some("missing-session".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();
    assert_eq!(native_id.native_thread_id, "acp-session-123");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id,
                model: "gemini-4-neon".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "thought_level".to_owned(),
                    value: ProviderOptionValue::String("high".to_owned()),
                }],
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env),
            message: test_message("STREAM"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let mut saw_reasoning = false;
    let mut saw_plan = false;
    let mut saw_tool_ok = false;
    let mut saw_tool_fail = false;
    let mut text = String::new();
    let mut settled = false;

    while !settled {
        match recv_event(&mut rx).await {
            ProviderEvent::ReasoningDelta { delta, .. } => {
                assert_eq!(delta, "Thinking...");
                saw_reasoning = true;
            }
            ProviderEvent::ToolCallStarted { tool_name, .. } if tool_name == "plan" => {
                saw_plan = true;
            }
            ProviderEvent::ToolCallCompleted {
                status,
                exit_code: Some(0),
                ..
            } => {
                assert_eq!(status, ToolCallStatus::Completed);
                saw_tool_ok = true;
            }
            ProviderEvent::ToolCallCompleted {
                status,
                exit_code: Some(2),
                ..
            } => {
                assert_eq!(status, ToolCallStatus::Failed);
                saw_tool_fail = true;
            }
            ProviderEvent::TextDelta { delta, .. } => text.push_str(&delta),
            ProviderEvent::TurnSettled { summary, .. } => {
                assert_eq!(summary, None);
                settled = true;
            }
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    }

    assert!(saw_reasoning);
    assert!(saw_plan);
    assert!(saw_tool_ok);
    assert!(saw_tool_fail);
    assert_eq!(text, "Hello world!");

    adapter.close_session(&session_id).await.unwrap();

    let entries = read_log(&log);
    let session_new = entries
        .iter()
        .find(|e| e.pointer("/in/method") == Some(&json!("session/new")))
        .expect("expected session/new fallback call");
    assert_eq!(
        session_new.pointer("/in/params/mcpServers/0"),
        Some(&json!({
            "type": "http",
            "name": "cgear",
            "url": "http://127.0.0.1:4321/mcp",
            "headers": [
                { "name": "Authorization", "value": "Bearer secret-token" }
            ],
        }))
    );
    let set_mode = entries
        .iter()
        .find(|e| e.pointer("/in/method") == Some(&json!("session/set_mode")))
        .expect("expected session/set_mode call");
    assert_eq!(set_mode.pointer("/in/params/modeId"), Some(&json!("auto")));

    let model_cfg = entries
        .iter()
        .find(|e| {
            e.pointer("/in/method") == Some(&json!("session/set_config_option"))
                && e.pointer("/in/params/configId") == Some(&json!("model"))
        })
        .expect("expected model config option call");
    assert_eq!(
        model_cfg.pointer("/in/params/value"),
        Some(&json!("gemini-4-neon"))
    );

    let thought_cfg = entries
        .iter()
        .find(|e| {
            e.pointer("/in/method") == Some(&json!("session/set_config_option"))
                && e.pointer("/in/params/configId") == Some(&json!("thought_level"))
        })
        .expect("expected thought_level config option call");
    assert_eq!(
        thought_cfg.pointer("/in/params/value"),
        Some(&json!("high"))
    );
}

#[tokio::test]
async fn permission_request_approval_decline_and_user_input_round_trip() {
    let (script, log) = write_fake_agy("perm");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());

    let instance_id = ProviderInstanceId::new("agy-perm");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::ApprovalRequired, env.clone()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();

    // 1. Accept approval
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: instance_id.clone(),
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::ApprovalRequired, env.clone()),
            message: test_message("PERMISSION"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let mut out = String::new();
    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::RuntimeRequestOpened {
                request_id, kind, ..
            } => {
                assert_eq!(kind, RuntimeRequestKind::Command);
                adapter
                    .respond_to_request(ProviderRespondRequestInput {
                        session_id: session_id.clone(),
                        request_id,
                        native_request_id: None,
                        decision: Some(ApprovalDecision::Accept),
                        feedback: None,
                        answers: None,
                    })
                    .await
                    .unwrap();
            }
            ProviderEvent::TextDelta { delta, .. } => out.push_str(&delta),
            ProviderEvent::TurnSettled { .. } => break,
            _ => {}
        }
    }
    assert_eq!(out, "outcome=selected:allow-once");

    // 2. Decline with no reject option -> cancelled
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: instance_id.clone(),
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::ApprovalRequired, env.clone()),
            message: test_message("DECLINE"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let mut out = String::new();
    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::RuntimeRequestOpened {
                request_id, kind, ..
            } => {
                assert_eq!(kind, RuntimeRequestKind::FileChange);
                adapter
                    .respond_to_request(ProviderRespondRequestInput {
                        session_id: session_id.clone(),
                        request_id,
                        native_request_id: None,
                        decision: Some(ApprovalDecision::Decline),
                        feedback: None,
                        answers: None,
                    })
                    .await
                    .unwrap();
            }
            ProviderEvent::TextDelta { delta, .. } => out.push_str(&delta),
            ProviderEvent::TurnSettled { .. } => break,
            _ => {}
        }
    }
    assert_eq!(out, "outcome=cancelled:");

    // 3. Structured question (`interaction_*`)
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::ApprovalRequired, env),
            message: test_message("QUESTION"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let mut out = String::new();
    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::RuntimeRequestOpened {
                request_id,
                kind,
                questions,
                ..
            } => {
                assert_eq!(kind, RuntimeRequestKind::UserInput);
                assert_eq!(questions.len(), 1);
                assert_eq!(questions[0].id, "interaction_42");
                adapter
                    .respond_to_request(ProviderRespondRequestInput {
                        session_id: session_id.clone(),
                        request_id,
                        native_request_id: None,
                        decision: None,
                        feedback: None,
                        answers: Some(json!({ "interaction_42": "Blue" })),
                    })
                    .await
                    .unwrap();
            }
            ProviderEvent::TextDelta { delta, .. } => out.push_str(&delta),
            ProviderEvent::TurnSettled { .. } => break,
            _ => {}
        }
    }
    assert_eq!(out, "outcome=selected:opt_blue");

    adapter.close_session(&session_id).await.unwrap();
}

#[tokio::test]
async fn interrupt_turn_sends_session_cancel_and_cancels_open_tools() {
    let (script, log) = write_fake_agy("cancel");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());

    let instance_id = ProviderInstanceId::new("agy-cancel");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let run_id = RunId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::ApprovalRequired, env.clone()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::ApprovalRequired, env),
            message: test_message("CANCEL"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    // Wait until the hanging tool call has started.
    loop {
        if let ProviderEvent::ToolCallStarted { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id,
        })
        .await
        .unwrap();

    let mut saw_cancelled_tool = false;
    let mut saw_interrupted_turn = false;
    while !saw_interrupted_turn {
        match recv_event(&mut rx).await {
            ProviderEvent::ToolCallCompleted { status, .. } => {
                assert_eq!(status, ToolCallStatus::Cancelled);
                saw_cancelled_tool = true;
            }
            ProviderEvent::TurnSettled { summary, .. } => {
                assert_eq!(summary.as_deref(), Some("Interrupted"));
                saw_interrupted_turn = true;
            }
            _ => {}
        }
    }

    assert!(saw_cancelled_tool);
    adapter.close_session(&session_id).await.unwrap();

    let entries = read_log(&log);
    assert!(
        entries
            .iter()
            .any(|e| e.pointer("/in/method") == Some(&json!("session/cancel")))
    );
}

#[tokio::test]
async fn session_prompt_includes_attachment_blocks() {
    let (script, log) = write_fake_agy("attachments");
    let att_dir = log.parent().unwrap().join("files");
    std::fs::create_dir_all(&att_dir).unwrap();
    let notes_path = att_dir.join("my notes #1.txt");
    std::fs::write(&notes_path, "hello doc").unwrap();
    let notes_path = std::fs::canonicalize(&notes_path)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let pdf_path = att_dir.join("spec.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.7\n").unwrap();
    let pdf_path = std::fs::canonicalize(&pdf_path)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let bin_path = att_dir.join("binary.txt");
    std::fs::write(&bin_path, [0x61, 0x00, 0x62]).unwrap();
    let bin_path = std::fs::canonicalize(&bin_path)
        .unwrap()
        .to_string_lossy()
        .into_owned();

    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());

    let instance_id = ProviderInstanceId::new("agy-attachments");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env),
            message: test_message("ATTACHMENTS"),
            attachments: vec![
                ChatAttachment {
                    id: "att-inline".to_owned(),
                    name: "inline.png".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data_base64: Some("data:image/png;base64,AQID".to_owned()),
                    file_path: None,
                    size_bytes: Some(3),
                },
                ChatAttachment {
                    id: "att-note".to_owned(),
                    name: "my notes #1.txt".to_owned(),
                    mime_type: "text/plain; charset=utf-8".to_owned(),
                    data_base64: None,
                    file_path: Some(notes_path.clone()),
                    size_bytes: Some(9),
                },
                ChatAttachment {
                    id: "att-pdf".to_owned(),
                    name: "spec.pdf".to_owned(),
                    mime_type: "application/pdf".to_owned(),
                    data_base64: None,
                    file_path: Some(pdf_path.clone()),
                    size_bytes: Some(9),
                },
                ChatAttachment {
                    id: "att-bin".to_owned(),
                    name: "binary.txt".to_owned(),
                    mime_type: "text/plain".to_owned(),
                    data_base64: None,
                    file_path: Some(bin_path.clone()),
                    size_bytes: Some(3),
                },
            ],
        })
        .await
        .unwrap();

    loop {
        if let ProviderEvent::TurnSettled { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    let entries = read_log(&log);
    let prompt = entries
        .iter()
        .rev()
        .find(|entry| entry.pointer("/in/method") == Some(&json!("session/prompt")))
        .expect("session/prompt request");
    let expected_notes_uri = format!(
        "file://{}",
        notes_path.replace(' ', "%20").replace('#', "%23")
    );
    let expected_pdf_uri = format!("file://{pdf_path}");
    assert_eq!(
        prompt.pointer("/in/params/prompt"),
        Some(&json!([
            {
                "type": "text",
                "text": format!(
                    "ATTACHMENTS\n\n[Attached file: my notes #1.txt ({notes_path})]\n\n[Attached file: spec.pdf ({pdf_path})]\n\n[Attached file: binary.txt ({bin_path})]"
                )
            },
            { "type": "image", "data": "AQID", "mimeType": "image/png" },
            {
                "type": "resource",
                "resource": {
                    "uri": expected_notes_uri,
                    "mimeType": "text/plain",
                    "text": "hello doc",
                }
            },
            {
                "type": "resource_link",
                "uri": expected_pdf_uri,
                "name": "spec.pdf",
                "mimeType": "application/pdf",
                "size": 9,
            },
        ]))
    );

    adapter.close_session(&session_id).await.unwrap();
}

#[tokio::test]
async fn respects_absent_prompt_capabilities_and_rejects_unreliable_attachments() {
    let (script, log) = write_fake_agy("attachments-nocaps");
    let att_dir = log.parent().unwrap().join("files");
    std::fs::create_dir_all(&att_dir).unwrap();
    let notes_path = att_dir.join("notes.txt");
    std::fs::write(&notes_path, "plain text").unwrap();
    let notes_path = std::fs::canonicalize(&notes_path)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let pdf_path = att_dir.join("doc.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.7").unwrap();
    let pdf_path = std::fs::canonicalize(&pdf_path)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let img_path = att_dir.join("shot.png");
    std::fs::write(&img_path, b"PNG").unwrap();
    let img_path = std::fs::canonicalize(&img_path)
        .unwrap()
        .to_string_lossy()
        .into_owned();

    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_PROMPT_CAPABILITIES".to_owned(), "none".to_owned());

    let instance_id = ProviderInstanceId::new("agy-att-nocaps");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();

    // Unnegotiated inline-only image, inline-only PDF, unhydrated PDF, and missing file must fail.
    let bad_cases = vec![
        (
            "inline-only image without cap",
            ChatAttachment {
                id: "att-inline-img".to_owned(),
                name: "inline.png".to_owned(),
                mime_type: "image/png".to_owned(),
                data_base64: Some("AQID".to_owned()),
                file_path: None,
                size_bytes: Some(3),
            },
        ),
        (
            "inline-only pdf",
            ChatAttachment {
                id: "att-inline-pdf".to_owned(),
                name: "inline.pdf".to_owned(),
                mime_type: "application/pdf".to_owned(),
                data_base64: Some("JVBERi0xLjc=".to_owned()),
                file_path: None,
                size_bytes: Some(8),
            },
        ),
        (
            "unhydrated pdf",
            ChatAttachment {
                id: "att-unhydrated".to_owned(),
                name: "missing.pdf".to_owned(),
                mime_type: "application/pdf".to_owned(),
                data_base64: None,
                file_path: None,
                size_bytes: Some(8),
            },
        ),
        (
            "missing file_path",
            ChatAttachment {
                id: "att-ghost".to_owned(),
                name: "ghost.txt".to_owned(),
                mime_type: "text/plain".to_owned(),
                data_base64: None,
                file_path: Some(att_dir.join("absent.txt").to_string_lossy().into_owned()),
                size_bytes: None,
            },
        ),
    ];

    for (label, att) in bad_cases {
        let err = adapter
            .start_turn(ProviderStartTurnInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                run_id: RunId::generate(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                message: test_message("CHECK"),
                attachments: vec![att],
            })
            .await
            .expect_err(&format!("{label} must fail"));
        assert!(
            matches!(err, ProviderAdapterError::TurnStartFailed(_)),
            "expected TurnStartFailed for {label}, got {err:?}"
        );
    }

    // Session must not be wedged: path-backed attachments stay path-only without native blocks.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env),
            message: test_message("PATH_ONLY"),
            attachments: vec![
                ChatAttachment {
                    id: "att-img".to_owned(),
                    name: "shot.png".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data_base64: None,
                    file_path: Some(img_path.clone()),
                    size_bytes: Some(3),
                },
                ChatAttachment {
                    id: "att-note".to_owned(),
                    name: "notes.txt".to_owned(),
                    mime_type: "text/plain".to_owned(),
                    data_base64: None,
                    file_path: Some(notes_path.clone()),
                    size_bytes: Some(10),
                },
                ChatAttachment {
                    id: "att-pdf".to_owned(),
                    name: "doc.pdf".to_owned(),
                    mime_type: "application/pdf".to_owned(),
                    data_base64: None,
                    file_path: Some(pdf_path.clone()),
                    size_bytes: Some(8),
                },
            ],
        })
        .await
        .expect("follow-up path-only turn must succeed");

    loop {
        if let ProviderEvent::TurnSettled { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    let entries = read_log(&log);
    let prompt = entries
        .iter()
        .rev()
        .find(|entry| entry.pointer("/in/method") == Some(&json!("session/prompt")))
        .expect("session/prompt request");
    assert_eq!(
        prompt.pointer("/in/params/prompt"),
        Some(&json!([
            {
                "type": "text",
                "text": format!(
                    "PATH_ONLY\n\n[Attached file: shot.png ({img_path})]\n\n[Attached file: notes.txt ({notes_path})]\n\n[Attached file: doc.pdf ({pdf_path})]"
                )
            },
        ]))
    );

    adapter.close_session(&session_id).await.unwrap();
}

#[tokio::test]
async fn open_session_wires_extra_mcp_servers_and_emits_token_usage() {
    let (script, log) = write_fake_agy("extra-mcp-usage");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());

    let instance_id = ProviderInstanceId::new("agy-extra-mcp");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );
    let now = IsoDateTime::now();
    let extra_mcp_servers = vec![
        McpServerConfig {
            id: "http".to_owned(),
            name: "custom-http".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:4567/mcp".to_owned(),
                headers: BTreeMap::from([("X-Token".to_owned(), "tok-1".to_owned())]),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "stdio".to_owned(),
            name: "custom-stdio".to_owned(),
            transport: McpTransport::Stdio {
                command: "npx".to_owned(),
                args: vec!["-y".to_owned(), "pkg".to_owned()],
                env: BTreeMap::from([("API_KEY".to_owned(), "secret".to_owned())]),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "disabled".to_owned(),
            name: "disabled".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:1/disabled".to_owned(),
                headers: BTreeMap::new(),
            },
            enabled: false,
            created_at: now.clone(),
            updated_at: now,
        },
    ];

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();

    let native_id = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                native_thread_id: None,
                extra_mcp_servers,
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();
    assert_eq!(native_id.native_thread_id, "acp-session-123");

    let entries = read_log(&log);
    let session_new = entries
        .iter()
        .find(|e| e.pointer("/in/method") == Some(&json!("session/new")))
        .expect("expected session/new call");
    assert_eq!(
        session_new.pointer("/in/params/mcpServers"),
        Some(&json!([
            {
                "type": "http",
                "name": "custom-http",
                "url": "http://127.0.0.1:4567/mcp",
                "headers": [
                    { "name": "X-Token", "value": "tok-1" }
                ],
            },
            {
                "name": "custom-stdio",
                "command": "npx",
                "args": ["-y", "pkg"],
                "env": [
                    { "name": "API_KEY", "value": "secret" }
                ],
            }
        ]))
    );

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: instance_id.clone(),
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
            message: test_message("USAGE_NOTIFY"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let mut saw_usage_updated = false;
    let usage1 = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::UsageUpdated { usage, .. } => {
                assert_eq!(usage.context_tokens, Some(18));
                saw_usage_updated = true;
            }
            ProviderEvent::TurnSettled { usage, .. } => break usage,
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    };
    assert!(
        saw_usage_updated,
        "expected Antigravity UsageUpdated on usage_update"
    );
    assert_eq!(
        usage1,
        Some(TokenUsage {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 3,
            cache_write_tokens: 0,
            total_tokens: 18,
            context_tokens: Some(18),
        })
    );

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: instance_id.clone(),
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
            message: test_message("USAGE_RESULT"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let usage2 = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnSettled { usage, .. } => break usage,
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    };
    assert_eq!(
        usage2,
        Some(TokenUsage {
            input_tokens: 20,
            output_tokens: 7,
            cache_read_tokens: 4,
            cache_write_tokens: 0,
            total_tokens: 31,
            context_tokens: None,
        })
    );

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env),
            message: test_message("USAGE_MULTI_STEP"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let usage3 = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnSettled { usage, .. } => break usage,
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    };
    assert_eq!(
        usage3,
        Some(TokenUsage {
            input_tokens: 110_000,
            output_tokens: 20_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 130_000,
            context_tokens: Some(70_000),
        })
    );

    adapter.close_session(&session_id).await.unwrap();
}

#[tokio::test]
async fn fresh_session_prepends_developer_instructions_once() {
    let dir = std::env::temp_dir().join(format!("cgear-agy-dev-inst-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let prompt_log = dir.join("prompts.jsonl");
    let fake_agy = dir.join("fake-agy-dev-inst.py");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    if m == "initialize":
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"protocolVersion": 1}}}}) + "\n")
        sys.stdout.flush()
    elif m == "session/new":
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"sessionId": "acp-dev-inst"}}}}) + "\n")
        sys.stdout.flush()
    elif m == "session/prompt":
        with open({log:?}, "a", encoding="utf-8") as f:
            f.write(json.dumps(msg["params"]["prompt"]) + "\n")
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"stopReason": "end_turn"}}}}) + "\n")
        sys.stdout.flush()
"#,
        log = prompt_log.to_string_lossy()
    );
    std::fs::write(&fake_agy, script).unwrap();
    let mut perms = std::fs::metadata(&fake_agy).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_agy, perms).unwrap();

    let instance_id = ProviderInstanceId::new("agy-test");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(fake_agy.to_str().unwrap()),
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::new("sess-agy-dev");
    let thread_id = ThreadId::new("thread-agy-dev");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::FullAccess, BTreeMap::new()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: Some("Follow orchestration rules.".to_owned()),
            },
            tx,
        )
        .await
        .unwrap();

    for text in ["first prompt", "second prompt"] {
        adapter
            .start_turn(ProviderStartTurnInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                run_id: RunId::generate(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::FullAccess, BTreeMap::new()),
                message: test_message(text),
                attachments: Vec::new(),
            })
            .await
            .unwrap();
        loop {
            match recv_event(&mut rx).await {
                ProviderEvent::TurnSettled { .. } => break,
                ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
                _ => {}
            }
        }
    }

    let prompts: Vec<serde_json::Value> = std::fs::read_to_string(&prompt_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(prompts.len(), 2);
    let first_text = prompts[0][0]["text"].as_str().unwrap();
    assert_eq!(
        first_text,
        "<cgear_instructions>\nFollow orchestration rules.\n</cgear_instructions>\n\nfirst prompt"
    );
    let second_text = prompts[1][0]["text"].as_str().unwrap();
    assert_eq!(second_text, "second prompt");

    adapter.close_session(&session_id).await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn steer_turn_waits_for_in_flight_tool_call_and_settles_after_steer_prompt() {
    let (script, log) = write_fake_agy("steer-tool");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_VERSION".to_owned(), "1.5.26".to_owned());

    let instance_id = ProviderInstanceId::new("agy-steer");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let run_id = RunId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();
    assert!(adapter.capabilities().turns.supports_active_steering);

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env),
            message: test_message("STEER_TOOL"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    // Wait for the in-flight tool call before steering.
    let mut pre_steer_item_id = None;
    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { item_id, delta, .. } => {
                assert_eq!(delta, "Working...");
                pre_steer_item_id = Some(item_id);
            }
            ProviderEvent::ToolCallStarted {
                native_item_id, ..
            } if native_item_id.as_deref() == Some("tc-steer") => break,
            other => {
                if let ProviderEvent::TurnFailed { message, .. } = other {
                    panic!("unexpected failure: {message}");
                }
            }
        }
    }
    let pre_steer_item_id = pre_steer_item_id.expect("expected pre-steer text delta");

    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            message: test_message("Focus on summary"),
        })
        .await
        .unwrap();

    let mut tool_completed = false;
    let mut steered_text = String::new();
    let mut steered_item_id = None;

    let settled_usage = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::ToolCallCompleted {
                status,
                exit_code,
                output,
                ..
            } => {
                assert_eq!(status, ToolCallStatus::Completed);
                assert_eq!(exit_code, Some(0));
                assert_eq!(
                    output,
                    Some(json!({ "combinedOutput": "tool-done", "exitCode": 0 }))
                );
                tool_completed = true;
            }
            ProviderEvent::TextDelta {
                run_id: event_run_id,
                item_id,
                delta,
                ..
            } => {
                assert_eq!(event_run_id, run_id);
                steered_item_id.get_or_insert(item_id);
                steered_text.push_str(&delta);
            }
            ProviderEvent::TurnSettled {
                run_id: event_run_id,
                summary,
                usage,
                ..
            } => {
                assert_eq!(event_run_id, run_id);
                assert_eq!(summary, None);
                break usage;
            }
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    };

    assert!(tool_completed);
    assert_eq!(steered_text, "Steered reply done");
    assert_ne!(steered_item_id.as_ref(), Some(&pre_steer_item_id));
    assert_eq!(
        settled_usage,
        Some(TokenUsage {
            input_tokens: 30,
            output_tokens: 15,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 45,
            context_tokens: Some(15),
        })
    );

    adapter.close_session(&session_id).await.unwrap();

    let entries = read_log(&log);
    assert!(
        !entries
            .iter()
            .any(|e| e.pointer("/in/method") == Some(&json!("session/cancel"))),
        "steer_turn must not cancel in-flight tool calls"
    );
    assert!(
        entries
            .iter()
            .any(|e| e.get("steer_prompt") == Some(&json!("Focus on summary"))),
        "expected steer session/prompt on the wire"
    );
}

#[tokio::test]
async fn steer_turn_returns_error_when_no_turn_is_active() {
    let (script, log) = write_fake_agy("steer-inactive");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_VERSION".to_owned(), "1.5.26".to_owned());

    let instance_id = ProviderInstanceId::new("agy-steer-inactive");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, _rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id,
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();

    let err = adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            message: test_message("Should fail"),
        })
        .await
        .expect_err("steer_turn without active turn must fail");
    assert!(
        matches!(err, ProviderAdapterError::SteerFailed(_)),
        "expected SteerFailed, got {err:?}"
    );

    adapter.close_session(&session_id).await.unwrap();
}

#[tokio::test]
async fn steer_turn_on_older_version_returns_unsupported_and_advertises_false() {
    let (script, log) = write_fake_agy("steer-old-version");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_VERSION".to_owned(), "1.4.9".to_owned());

    let instance_id = ProviderInstanceId::new("agy-old");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    assert_eq!(adapter.probe_status().await, ProviderStatus::Ready);
    assert!(!adapter.capabilities().turns.supports_active_steering);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let run_id = RunId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();
    assert!(!adapter.capabilities().turns.supports_active_steering);

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env),
            message: test_message("HOLD"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let err = adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            message: test_message("Try steering"),
        })
        .await
        .expect_err("steer_turn on 1.4.9 must return SteerUnsupported");
    assert!(
        matches!(err, ProviderAdapterError::SteerUnsupported(_)),
        "expected SteerUnsupported, got {err:?}"
    );

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id,
        })
        .await
        .unwrap();
    loop {
        if let ProviderEvent::TurnSettled { .. } = recv_event(&mut rx).await {
            break;
        }
    }
    adapter.close_session(&session_id).await.unwrap();
}

#[tokio::test]
async fn capabilities_and_probe_advertise_active_steering_for_supported_version() {
    assert!(!antigravity_steers_with_prompt("1.4.9"));
    assert!(antigravity_steers_with_prompt("1.5.0"));
    assert!(antigravity_steers_with_prompt("1.5.26"));
    assert!(antigravity_steers_with_prompt("1.10.0"));
    assert!(antigravity_steers_with_prompt("v1.5.0"));
    assert!(antigravity_steers_with_prompt("agy_acp_server_1.5.26"));
    assert!(!antigravity_steers_with_prompt("invalid"));

    let (script, log) = write_fake_agy("steer-caps");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_VERSION".to_owned(), "1.5.26".to_owned());

    let probed_adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-probe"))
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );
    assert!(!probed_adapter.capabilities().turns.supports_active_steering);
    assert_eq!(probed_adapter.probe_status().await, ProviderStatus::Ready);
    assert!(probed_adapter.capabilities().turns.supports_active_steering);

    // cgear-server calls list_models() before capabilities(), so initialize must also cache version.
    let models_adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-models-caps"))
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env),
    );
    assert!(!models_adapter.capabilities().turns.supports_active_steering);
    let _ = models_adapter.list_models().await.unwrap();
    assert!(models_adapter.capabilities().turns.supports_active_steering);
}

#[tokio::test]
async fn interrupt_turn_during_in_flight_steer_cancels_cleanly_without_hanging() {
    let (script, log) = write_fake_agy("steer-cancel");
    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".to_owned(), log.to_string_lossy().into_owned());
    env.insert("FAKE_AGY_VERSION".to_owned(), "1.5.26".to_owned());

    let instance_id = ProviderInstanceId::new("agy-steer-cancel");
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(instance_id.clone())
            .with_binary_path(script.to_string_lossy().into_owned())
            .with_env(env.clone()),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let run_id = RunId::generate();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: instance_id.clone(),
                    model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: test_policy(RuntimeMode::Auto, env.clone()),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .unwrap();

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id,
                model: ANTIGRAVITY_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: test_policy(RuntimeMode::Auto, env),
            message: test_message("STEER_HANG"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    loop {
        if let ProviderEvent::ToolCallStarted { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            message: test_message("Steer before cancel"),
        })
        .await
        .unwrap();

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id,
        })
        .await
        .unwrap();

    let mut saw_cancelled_tool = false;
    let mut saw_interrupted_turn = false;
    while !saw_interrupted_turn {
        match recv_event(&mut rx).await {
            ProviderEvent::ToolCallCompleted { status, .. } => {
                assert_eq!(status, ToolCallStatus::Cancelled);
                saw_cancelled_tool = true;
            }
            ProviderEvent::TurnSettled { summary, .. } => {
                assert_eq!(summary.as_deref(), Some("Interrupted"));
                saw_interrupted_turn = true;
            }
            _ => {}
        }
    }
    assert!(saw_cancelled_tool);
    adapter.close_session(&session_id).await.unwrap();

    let entries = read_log(&log);
    assert!(
        entries
            .iter()
            .any(|e| e.get("steer_hang_received") == Some(&json!("Steer before cancel")))
    );
    assert!(
        entries
            .iter()
            .any(|e| e.pointer("/in/method") == Some(&json!("session/cancel")))
    );
}

#[tokio::test]
#[ignore = "requires local agy CLI on PATH"]
async fn real_agy_version_probe_succeeds() {
    let status = probe_status("agy", &BTreeMap::new()).await;
    assert_eq!(status, ProviderStatus::Ready);
}
