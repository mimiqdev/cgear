use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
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
use cgear_provider_codex::{
    CODEX_DEFAULT_MODEL, CodexAdapterConfig, CodexProviderAdapter, CGEAR_MCP_BEARER_TOKEN_ENV,
    CGEAR_MCP_URL_ENV, build_extra_mcp_config_args, build_mcp_config_args, parse_version_output,
    probe_status,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_fake_codex(dir: &Path) -> (String, PathBuf) {
    let args_log = dir.join("args.log");
    let script_path = dir.join("fake-codex");
    let script = r#"#!/usr/bin/env python3
import json
import os
import sys

if "--version" in sys.argv:
    print("codex-cli 0.179.0")
    sys.exit(0)

args_log = os.environ.get("FAKE_CODEX_ARGS_LOG")
if args_log:
    with open(args_log, "a", encoding="utf-8") as f:
        f.write(json.dumps(sys.argv[1:]) + "\n")

rpc_log = os.environ.get("FAKE_CODEX_RPC_LOG")
def log_rpc(obj):
    if not rpc_log:
        return
    with open(rpc_log, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj) + "\n")

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

active_turn_id = None
pending_approval = None
pending_question = None

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    log_rpc(msg)
    msg_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "initialize":
        send({
            "id": msg_id,
            "result": {
                "userAgent": "c-gear/0.179.0 (Linux; x86_64)",
                "codexHome": "/tmp/fake-codex-home",
                "platformFamily": "unix",
                "platformOs": "linux",
            },
        })
    elif method == "initialized":
        continue
    elif method == "model/list":
        send({
            "id": msg_id,
            "result": {
                "data": [
                    {
                        "id": "gpt-6.3-astra",
                        "model": "gpt-6.3-astra",
                        "displayName": "GPT-6.3-Astra",
                        "description": "Most capable model",
                        "hidden": False,
                        "isDefault": True,
                        "defaultReasoningEffort": "medium",
                        "supportedReasoningEfforts": [
                            {"reasoningEffort": "low", "description": "Fast"},
                            {"reasoningEffort": "medium", "description": "Balanced"},
                            {"reasoningEffort": "high", "description": "Deep"},
                            {"reasoningEffort": "xhigh", "description": "Extra deep"},
                            {"reasoningEffort": "max", "description": "Maximum"},
                        ],
                    },
                    {
                        "id": "hidden-model",
                        "model": "hidden-model",
                        "displayName": "Hidden",
                        "hidden": True,
                        "isDefault": False,
                        "supportedReasoningEfforts": [],
                    },
                ],
                "nextCursor": None,
            },
        })
    elif method == "thread/start":
        send({
            "id": msg_id,
            "result": {
                "thread": {"id": "codex-thread-1"},
                "approvalPolicy": params.get("approvalPolicy"),
                "sandbox": params.get("sandbox"),
            },
        })
    elif method == "thread/resume":
        send({
            "id": msg_id,
            "result": {
                "thread": {"id": params.get("threadId")},
            },
        })
    elif method == "turn/start":
        text = params["input"][0]["text"]
        active_turn_id = "turn-1" if text != "interrupt-me" else "turn-interrupt"
        send({
            "id": msg_id,
            "result": {
                "turn": {"id": active_turn_id, "status": "inProgress"},
            },
        })
        send({
            "method": "turn/started",
            "params": {
                "threadId": params["threadId"],
                "turn": {"id": active_turn_id, "status": "inProgress"},
            },
        })
        if text == "stream-all":
            send({
                "method": "item/reasoning/summaryTextDelta",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "itemId": "rsn-1",
                    "summaryIndex": 0,
                    "delta": "Thinking carefully...",
                },
            })
            send({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "itemId": "msg-1",
                    "delta": "Hello ",
                },
            })
            send({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "itemId": "msg-1",
                    "delta": "world!",
                },
            })
            send({
                "method": "item/started",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "startedAtMs": 1,
                    "item": {
                        "id": "cmd-1",
                        "type": "commandExecution",
                        "command": "echo hi",
                        "commandActions": [],
                        "cwd": "/tmp",
                        "status": "inProgress",
                    },
                },
            })
            send({
                "method": "item/commandExecution/outputDelta",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "itemId": "cmd-1",
                    "delta": "hi\n",
                },
            })
            send({
                "method": "item/completed",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "completedAtMs": 2,
                    "item": {
                        "id": "cmd-1",
                        "type": "commandExecution",
                        "command": "echo hi",
                        "commandActions": [],
                        "cwd": "/tmp",
                        "status": "completed",
                        "exitCode": 0,
                        "aggregatedOutput": "hi\n",
                    },
                },
            })
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": params["threadId"],
                    "turn": {"id": active_turn_id, "status": "completed"},
                },
            })
        elif text == "needs-approval":
            pending_approval = 9001
            send({
                "id": pending_approval,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "itemId": "cmd-approve",
                    "command": "rm -rf /tmp/test-dir",
                    "cwd": "/tmp",
                    "reason": "Clean temp files",
                    "startedAtMs": 1,
                },
            })
        elif text == "needs-question":
            pending_question = 9002
            send({
                "id": pending_question,
                "method": "item/tool/requestUserInput",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "itemId": "q-1",
                    "isBlocking": True,
                    "questions": [
                        {
                            "id": "color",
                            "header": "Color",
                            "question": "Pick a color",
                            "options": [
                                {"label": "Blue", "description": "Cool"},
                                {"label": "Green", "description": "Fresh"},
                            ],
                        }
                    ],
                },
            })
        elif text == "interrupt-me":
            send({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "itemId": "msg-int",
                    "delta": "Working...",
                },
            })
        elif text == "MULTI_STEP_TOKEN_USAGE":
            send({
                "method": "thread/tokenUsage/updated",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "tokenUsage": {
                        "total": {
                            "inputTokens": 50000,
                            "cachedInputTokens": 0,
                            "outputTokens": 10000,
                            "totalTokens": 60000,
                        },
                        "last": {
                            "inputTokens": 50000,
                            "cachedInputTokens": 0,
                            "outputTokens": 10000,
                            "totalTokens": 60000,
                        },
                        "modelContextWindow": 100000,
                    },
                },
            })
            send({
                "method": "thread/tokenUsage/updated",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "tokenUsage": {
                        "total": {
                            "inputTokens": 110000,
                            "cachedInputTokens": 0,
                            "outputTokens": 20000,
                            "totalTokens": 130000,
                        },
                        "last": {
                            "inputTokens": 60000,
                            "cachedInputTokens": 0,
                            "outputTokens": 10000,
                            "totalTokens": 70000,
                        },
                        "modelContextWindow": 100000,
                    },
                },
            })
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": params["threadId"],
                    "turn": {"id": active_turn_id, "status": "completed"},
                },
            })
        elif text == "TOKEN_USAGE":
            send({
                "method": "thread/tokenUsage/updated",
                "params": {
                    "threadId": params["threadId"],
                    "turnId": active_turn_id,
                    "tokenUsage": {
                        "total": {
                            "inputTokens": 100,
                            "cachedInputTokens": 50,
                            "outputTokens": 25,
                            "reasoningOutputTokens": 5,
                            "totalTokens": 180,
                        },
                        "last": {
                            "inputTokens": 12,
                            "cachedInputTokens": 4,
                            "outputTokens": 6,
                            "reasoningOutputTokens": 0,
                            "totalTokens": 22,
                        },
                        "modelContextWindow": 200000,
                    },
                },
            })
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": params["threadId"],
                    "turn": {"id": active_turn_id, "status": "completed"},
                },
            })
        elif text == "TURN_COMPLETED_USAGE":
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": params["threadId"],
                    "turn": {
                        "id": active_turn_id,
                        "status": "completed",
                        "usage": {
                            "inputTokens": 7,
                            "cachedInputTokens": 2,
                            "outputTokens": 3,
                            "totalTokens": 12,
                        },
                    },
                },
            })
        elif text.startswith("ATTACHMENTS"):
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": params["threadId"],
                    "turn": {"id": active_turn_id, "status": "completed"},
                },
            })
    elif method == "turn/steer":
        send({"id": msg_id, "result": {"accepted": True}})
        send({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": params["threadId"],
                "turnId": params["expectedTurnId"],
                "itemId": "msg-steer",
                "delta": "Steered: " + params["input"][0]["text"],
            },
        })
    elif method == "turn/interrupt":
        send({"id": msg_id, "result": {}})
        send({
            "method": "turn/completed",
            "params": {
                "threadId": params["threadId"],
                "turn": {"id": params["turnId"], "status": "interrupted"},
            },
        })
    elif msg_id is not None and method is None:
        result = msg.get("result") or {}
        if msg_id == pending_approval:
            pending_approval = None
            send({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": "codex-thread-1",
                    "turnId": active_turn_id,
                    "itemId": "msg-after-approval",
                    "delta": "decision=" + str(result.get("decision")),
                },
            })
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-thread-1",
                    "turn": {"id": active_turn_id, "status": "completed"},
                },
            })
        elif msg_id == pending_question:
            pending_question = None
            ans = (result.get("answers") or {}).get("color", {}).get("answers", [])
            send({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": "codex-thread-1",
                    "turnId": active_turn_id,
                    "itemId": "msg-after-question",
                    "delta": "answer=" + ",".join(ans),
                },
            })
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-thread-1",
                    "turn": {"id": active_turn_id, "status": "completed"},
                },
            })
"#;
    fs::write(&script_path, script).expect("write fake codex");
    let mut perms = fs::metadata(&script_path).expect("stat").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).expect("chmod");
    (script_path.to_string_lossy().into_owned(), args_log)
}

fn test_adapter(binary: String, args_log: &Path) -> CodexProviderAdapter {
    let mut env = BTreeMap::new();
    env.insert(
        "FAKE_CODEX_ARGS_LOG".to_owned(),
        args_log.to_string_lossy().into_owned(),
    );
    let config = CodexAdapterConfig::new(ProviderInstanceId::new("codex-test"))
        .with_binary_path(binary)
        .with_env(env)
        .with_request_timeout(Duration::from_secs(5))
        .with_initialize_timeout(Duration::from_secs(5))
        .with_model_list_timeout(Duration::from_secs(5));
    CodexProviderAdapter::new(config)
}

fn base_policy(mode: RuntimeMode) -> ProviderRuntimePolicy {
    ProviderRuntimePolicy {
        runtime_mode: mode,
        interaction_mode: InteractionMode::Default,
        cwd: Some("/tmp".to_owned()),
        max_runtime_mode: None,
        env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
    }
}

fn turn_message(text: &str) -> ProviderTurnMessage {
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
        .expect("timed out waiting for event")
        .expect("event channel closed")
}

#[test]
fn version_and_mcp_args_helpers() {
    assert_eq!(parse_version_output("codex-cli 0.179.0\n", ""), Some("0.179.0".to_owned()));
    assert_eq!(
        parse_version_output("codex-cli 0.160.0-alpha.1", ""),
        Some("0.160.0-alpha.1".to_owned())
    );
    assert_eq!(parse_version_output("other-tool 1.2.3", ""), None);

    let mut env = BTreeMap::new();
    assert!(build_mcp_config_args(&env).is_empty());
    env.insert(CGEAR_MCP_URL_ENV.to_owned(), "http://127.0.0.1:4321/mcp".to_owned());
    assert!(build_mcp_config_args(&env).is_empty());
    env.insert(CGEAR_MCP_BEARER_TOKEN_ENV.to_owned(), "secret".to_owned());
    let args = build_mcp_config_args(&env);
    assert_eq!(
        args,
        vec![
            "-c",
            "mcp_servers.cgear.url=\"http://127.0.0.1:4321/mcp\"",
            "-c",
            "mcp_servers.cgear.bearer_token_env_var=CGEAR_MCP_BEARER_TOKEN",
        ]
    );
}

#[tokio::test]
async fn probe_status_and_list_models() {
    let tmp = TempDir::new("codex-models");
    let (binary, args_log) = write_fake_codex(tmp.path());
    let adapter = test_adapter(binary.clone(), &args_log);

    assert_eq!(adapter.driver(), ProviderDriverKind::Codex);
    assert_eq!(
        adapter.capabilities().runtime_policy_enforcement,
        RuntimePolicyEnforcement::Native
    );
    assert_eq!(probe_status(&binary, &BTreeMap::new()).await, ProviderStatus::Ready);

    let models = adapter.list_models().await.expect("list_models");
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, CODEX_DEFAULT_MODEL);
    assert_eq!(models[1].id, "gpt-6.3-astra");
    assert_eq!(models[1].label.as_deref(), Some("GPT-6.3-Astra"));
    assert_eq!(models[1].is_default, Some(true));
    let effort = models[1]
        .options
        .iter()
        .find(|o| o.id == "reasoningEffort")
        .expect("reasoningEffort option");
    assert_eq!(
        effort.values,
        vec![
            ProviderOptionValue::String("low".to_owned()),
            ProviderOptionValue::String("medium".to_owned()),
            ProviderOptionValue::String("high".to_owned()),
            ProviderOptionValue::String("xhigh".to_owned()),
            ProviderOptionValue::String("max".to_owned()),
        ]
    );
    assert_eq!(
        effort.default,
        Some(ProviderOptionValue::String("medium".to_owned()))
    );
}

#[tokio::test]
async fn open_session_streams_text_reasoning_tools_and_passes_mcp_args() {
    let tmp = TempDir::new("codex-stream");
    let (binary, args_log) = write_fake_codex(tmp.path());
    let adapter = test_adapter(binary, &args_log);

    let mut policy = base_policy(RuntimeMode::Auto);
    policy
        .env
        .insert(CGEAR_MCP_URL_ENV.to_owned(), "http://127.0.0.1:9999/mcp".to_owned());
    policy
        .env
        .insert(CGEAR_MCP_BEARER_TOKEN_ENV.to_owned(), "tok-123".to_owned());

    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let run_id = RunId::generate();
    let (tx, mut rx) = mpsc::unbounded_channel();

    let native_thread_id = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: "gpt-6.3-astra".to_owned(),
                    options: vec![],
                },
                runtime_policy: policy.clone(),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session");
    assert_eq!(native_thread_id.native_thread_id, "codex-thread-1");

    // Verify MCP override args were passed to codex app-server.
    let logged = fs::read_to_string(&args_log).expect("read args log");
    let spawned_args: Vec<String> = serde_json::from_str(logged.trim()).expect("parse args");
    assert!(spawned_args.contains(&"app-server".to_owned()));
    assert!(
        spawned_args
            .iter()
            .any(|a| a == "mcp_servers.cgear.url=\"http://127.0.0.1:9999/mcp\"")
    );
    assert!(
        spawned_args
            .iter()
            .any(|a| a == "mcp_servers.cgear.bearer_token_env_var=CGEAR_MCP_BEARER_TOKEN")
    );

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: "gpt-6.3-astra".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "reasoningEffort".to_owned(),
                    value: ProviderOptionValue::String("high".to_owned()),
                }],
            },
            runtime_policy: policy,
            message: turn_message("stream-all"),
            attachments: Vec::new(),
        })
        .await
        .expect("start_turn");

    let mut saw_started = false;
    let mut reasoning = String::new();
    let mut text = String::new();
    let mut saw_tool_start = false;
    let mut saw_tool_update = false;
    let mut saw_tool_done = false;
    let mut saw_settled = false;

    while !saw_settled {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { native_turn_id, .. } => {
                assert_eq!(native_turn_id.as_deref(), Some("turn-1"));
                saw_started = true;
            }
            ProviderEvent::ReasoningDelta { delta, .. } => reasoning.push_str(&delta),
            ProviderEvent::TextDelta { delta, .. } => text.push_str(&delta),
            ProviderEvent::ToolCallStarted { tool_name, .. } => {
                assert_eq!(tool_name, "commandExecution");
                saw_tool_start = true;
            }
            ProviderEvent::ToolCallUpdated { status, .. } => {
                assert_eq!(status, ToolCallStatus::InProgress);
                saw_tool_update = true;
            }
            ProviderEvent::ToolCallCompleted {
                status,
                exit_code,
                output,
                ..
            } => {
                assert_eq!(status, ToolCallStatus::Completed);
                assert_eq!(exit_code, Some(0));
                assert_eq!(output, Some(Value::String("hi\n".to_owned())));
                saw_tool_done = true;
            }
            ProviderEvent::TurnSettled { .. } => saw_settled = true,
            ProviderEvent::UsageUpdated { .. } => continue,
            other => panic!("unexpected event: {other:?}"),
        }
    }

    assert!(saw_started);
    assert_eq!(reasoning, "Thinking carefully...");
    assert_eq!(text, "Hello world!");
    assert!(saw_tool_start && saw_tool_update && saw_tool_done);

    adapter.close_session(&session_id).await.expect("close");
    assert!(matches!(
        recv_event(&mut rx).await,
        ProviderEvent::SessionClosed { .. }
    ));
}

#[test]
fn extra_mcp_config_args_sanitize_and_skip_reserved_names() {
    let now = IsoDateTime::now();
    let servers = vec![
        McpServerConfig {
            id: "http-1".to_owned(),
            name: "My HTTP Server!".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:5555/mcp?x=1".to_owned(),
                headers: BTreeMap::from([("X-Api-Key".to_owned(), "abc\"123".to_owned())]),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "stdio-1".to_owned(),
            name: "stdio server".to_owned(),
            transport: McpTransport::Stdio {
                command: "npx".to_owned(),
                args: vec!["-y".to_owned(), "pkg".to_owned()],
                env: BTreeMap::from([("TOKEN".to_owned(), "env-val".to_owned())]),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "cgear-reserved".to_owned(),
            name: "cgear".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:1/overwrite".to_owned(),
                headers: BTreeMap::new(),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "disabled-1".to_owned(),
            name: "disabled".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:2/disabled".to_owned(),
                headers: BTreeMap::new(),
            },
            enabled: false,
            created_at: now.clone(),
            updated_at: now,
        },
    ];

    let args = build_extra_mcp_config_args(&servers);
    assert_eq!(
        args,
        vec![
            "-c".to_owned(),
            "mcp_servers.My_HTTP_Server_.url=\"http://127.0.0.1:5555/mcp?x=1\"".to_owned(),
            "-c".to_owned(),
            "mcp_servers.My_HTTP_Server_.http_headers.X-Api-Key=\"abc\\\"123\"".to_owned(),
            "-c".to_owned(),
            "mcp_servers.stdio_server.command=\"npx\"".to_owned(),
            "-c".to_owned(),
            "mcp_servers.stdio_server.args=[\"-y\",\"pkg\"]".to_owned(),
            "-c".to_owned(),
            "mcp_servers.stdio_server.env.TOKEN=\"env-val\"".to_owned(),
        ]
    );
}

#[tokio::test]
async fn open_session_wires_custom_mcp_servers_and_emits_token_usage() {
    let tmp = TempDir::new("codex-custom-mcp-usage");
    let (binary, args_log) = write_fake_codex(tmp.path());
    let adapter = test_adapter(binary, &args_log);
    let now = IsoDateTime::now();
    let extra_mcp_servers = vec![
        McpServerConfig {
            id: "http".to_owned(),
            name: "My HTTP Server".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:5555/mcp".to_owned(),
                headers: BTreeMap::from([("X-Api-Key".to_owned(), "abc123".to_owned())]),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "stdio".to_owned(),
            name: "stdio-server".to_owned(),
            transport: McpTransport::Stdio {
                command: "npx".to_owned(),
                args: vec!["-y".to_owned(), "pkg".to_owned()],
                env: BTreeMap::from([("TOKEN".to_owned(), "abc".to_owned())]),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "reserved".to_owned(),
            name: "cgear".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:1/overwrite".to_owned(),
                headers: BTreeMap::new(),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "disabled".to_owned(),
            name: "disabled".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:2/disabled".to_owned(),
                headers: BTreeMap::new(),
            },
            enabled: false,
            created_at: now.clone(),
            updated_at: now,
        },
    ];

    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, mut rx) = mpsc::unbounded_channel();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: base_policy(RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers,
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session");

    let logged = fs::read_to_string(&args_log).expect("read args log");
    let spawned_args: Vec<String> = serde_json::from_str(logged.trim()).expect("parse args");
    assert!(spawned_args.contains(&"mcp_servers.My_HTTP_Server.url=\"http://127.0.0.1:5555/mcp\"".to_owned()));
    assert!(spawned_args.contains(&"mcp_servers.My_HTTP_Server.http_headers.X-Api-Key=\"abc123\"".to_owned()));
    assert!(spawned_args.contains(&"mcp_servers.stdio-server.command=\"npx\"".to_owned()));
    assert!(spawned_args.contains(&"mcp_servers.stdio-server.args=[\"-y\",\"pkg\"]".to_owned()));
    assert!(spawned_args.contains(&"mcp_servers.stdio-server.env.TOKEN=\"abc\"".to_owned()));
    assert!(!spawned_args.iter().any(|a| a.contains("mcp_servers.cgear.url")));
    assert!(!spawned_args.iter().any(|a| a.contains("disabled")));

    let run_id = RunId::generate();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::Auto),
            message: turn_message("TOKEN_USAGE"),
            attachments: Vec::new(),
        })
        .await
        .expect("start_turn");

    let usage = loop {
        if let ProviderEvent::TurnSettled { usage, .. } = recv_event(&mut rx).await {
            break usage;
        }
    };
    assert_eq!(
        usage,
        Some(TokenUsage {
            input_tokens: 12,
            output_tokens: 6,
            cache_read_tokens: 4,
            cache_write_tokens: 0,
            total_tokens: 22,
            context_tokens: Some(22),
        })
    );

    let run_id2 = RunId::generate();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id2,
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::Auto),
            message: turn_message("TURN_COMPLETED_USAGE"),
            attachments: Vec::new(),
        })
        .await
        .expect("start_turn 2");

    let usage2 = loop {
        if let ProviderEvent::TurnSettled { usage, .. } = recv_event(&mut rx).await {
            break usage;
        }
    };
    assert_eq!(
        usage2,
        Some(TokenUsage {
            input_tokens: 7,
            output_tokens: 3,
            cache_read_tokens: 2,
            cache_write_tokens: 0,
            total_tokens: 12,
            context_tokens: None,
        })
    );

    let run_id3 = RunId::generate();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: run_id3,
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::Auto),
            message: turn_message("MULTI_STEP_TOKEN_USAGE"),
            attachments: Vec::new(),
        })
        .await
        .expect("start_turn 3");

    let usage3 = loop {
        if let ProviderEvent::TurnSettled { usage, .. } = recv_event(&mut rx).await {
            break usage;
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

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn turn_start_passes_attachments_in_input() {
    let tmp = TempDir::new("codex-attachments");
    let (binary, args_log) = write_fake_codex(tmp.path());
    let rpc_log = tmp.path().join("rpc.log");
    let mut env = BTreeMap::new();
    env.insert(
        "FAKE_CODEX_ARGS_LOG".to_owned(),
        args_log.to_string_lossy().into_owned(),
    );
    env.insert(
        "FAKE_CODEX_RPC_LOG".to_owned(),
        rpc_log.to_string_lossy().into_owned(),
    );
    let adapter = CodexProviderAdapter::new(
        CodexAdapterConfig::new(ProviderInstanceId::new("codex-test"))
            .with_binary_path(binary)
            .with_env(env)
            .with_request_timeout(Duration::from_secs(5))
            .with_initialize_timeout(Duration::from_secs(5))
            .with_model_list_timeout(Duration::from_secs(5)),
    );

    let image_path = tmp.path().join("local.png");
    fs::write(&image_path, b"hello").expect("write image");
    let image_path = fs::canonicalize(&image_path)
        .expect("canonical image")
        .to_string_lossy()
        .into_owned();
    let notes_path = tmp.path().join("notes.txt");
    fs::write(&notes_path, b"notes").expect("write notes");
    let notes_path = fs::canonicalize(&notes_path)
        .expect("canonical notes")
        .to_string_lossy()
        .into_owned();
    let svg_path = tmp.path().join("diagram.svg");
    fs::write(&svg_path, b"<svg/>").expect("write svg");
    let svg_path = fs::canonicalize(&svg_path)
        .expect("canonical svg")
        .to_string_lossy()
        .into_owned();

    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, mut rx) = mpsc::unbounded_channel();
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: base_policy(RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::Auto),
            message: turn_message("ATTACHMENTS"),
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
                    id: "att-file".to_owned(),
                    name: "local.png".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data_base64: None,
                    file_path: Some(image_path.clone()),
                    size_bytes: None,
                },
                ChatAttachment {
                    id: "att-note".to_owned(),
                    name: "notes.txt".to_owned(),
                    mime_type: "text/plain".to_owned(),
                    data_base64: None,
                    file_path: Some(notes_path.clone()),
                    size_bytes: Some(5),
                },
                ChatAttachment {
                    id: "att-svg".to_owned(),
                    name: "diagram.svg".to_owned(),
                    mime_type: "image/svg+xml".to_owned(),
                    data_base64: None,
                    file_path: Some(svg_path.clone()),
                    size_bytes: Some(6),
                },
            ],
        })
        .await
        .expect("start_turn");

    loop {
        if let ProviderEvent::TurnSettled { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    let log = fs::read_to_string(&rpc_log).expect("read rpc log");
    let turn_start = log
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|record| record.get("method") == Some(&json!("turn/start")))
        .expect("turn/start request");
    assert_eq!(
        turn_start.pointer("/params/input"),
        Some(&json!([
            {
                "type": "text",
                "text": format!(
                    "ATTACHMENTS\n\n[Attached file: notes.txt ({notes_path})]\n\n[Attached file: diagram.svg ({svg_path})]"
                )
            },
            { "type": "image", "url": "data:image/png;base64,AQID" },
            { "type": "localImage", "path": image_path },
        ]))
    );

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn rejects_unhydrated_inline_doc_missing_and_escaped_attachments() {
    let tmp = TempDir::new("codex-att-reject");
    let workspace = tmp.path().join("workspace");
    fs::create_dir_all(&workspace).expect("mkdir workspace");
    let outside = tmp.path().join("secret.txt");
    fs::write(&outside, b"secret").expect("write outside");
    let (binary, rpc_log) = write_fake_codex(tmp.path());
    let adapter = test_adapter(binary, &rpc_log);

    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut policy = base_policy(RuntimeMode::Auto);
    policy.cwd = Some(workspace.to_string_lossy().into_owned());
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: policy.clone(),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session");

    let cases = vec![
        (
            "unhydrated doc",
            ChatAttachment {
                id: "att-missing-pdf".to_owned(),
                name: "missing.pdf".to_owned(),
                mime_type: "application/pdf".to_owned(),
                data_base64: None,
                file_path: None,
                size_bytes: Some(10),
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
            "inline-only svg",
            ChatAttachment {
                id: "att-inline-svg".to_owned(),
                name: "inline.svg".to_owned(),
                mime_type: "image/svg+xml".to_owned(),
                data_base64: Some("PHN2Zy8+".to_owned()),
                file_path: None,
                size_bytes: Some(6),
            },
        ),
        (
            "missing file_path",
            ChatAttachment {
                id: "att-ghost".to_owned(),
                name: "ghost.txt".to_owned(),
                mime_type: "text/plain".to_owned(),
                data_base64: None,
                file_path: Some(tmp.path().join("does-not-exist.txt").to_string_lossy().into_owned()),
                size_bytes: None,
            },
        ),
        (
            "relative escape",
            ChatAttachment {
                id: "att-escape".to_owned(),
                name: "secret.txt".to_owned(),
                mime_type: "text/plain".to_owned(),
                data_base64: None,
                file_path: Some("../secret.txt".to_owned()),
                size_bytes: None,
            },
        ),
    ];

    for (label, attachment) in cases {
        let err = adapter
            .start_turn(ProviderStartTurnInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                run_id: RunId::generate(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: policy.clone(),
                message: turn_message("check"),
                attachments: vec![attachment],
            })
            .await
            .expect_err(&format!("{label} must fail"));
        assert!(
            matches!(err, ProviderAdapterError::TurnStartFailed(_)),
            "expected TurnStartFailed for {label}, got {err:?}"
        );
    }

    // Session must remain usable after rejected turns (no stuck active_turn).
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: policy,
            message: turn_message("ATTACHMENTS"),
            attachments: Vec::new(),
        })
        .await
        .expect("follow-up turn after rejections");

    loop {
        if let ProviderEvent::TurnSettled { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn approval_question_steer_and_interrupt_round_trips() {
    let tmp = TempDir::new("codex-control");
    let (binary, args_log) = write_fake_codex(tmp.path());
    let adapter = test_adapter(binary, &args_log);

    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, mut rx) = mpsc::unbounded_channel();

    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: base_policy(RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session");

    // 1. Command approval round-trip
    let run1 = RunId::generate();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run1,
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::ApprovalRequired),
            message: turn_message("needs-approval"),
            attachments: Vec::new(),
        })
        .await
        .expect("start approval turn");

    let req_event = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::RuntimeRequestOpened {
                request_id,
                native_request_id,
                kind,
                prompt,
                reason,
                ..
            } => {
                assert_eq!(kind, RuntimeRequestKind::Command);
                assert_eq!(native_request_id.as_deref(), Some("9001"));
                assert!(prompt.unwrap_or_default().contains("rm -rf /tmp/test-dir"));
                assert_eq!(reason.as_deref(), Some("Clean temp files"));
                break request_id;
            }
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::UsageUpdated { .. } => continue,
            other => panic!("unexpected event before approval: {other:?}"),
        }
    };

    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req_event,
            native_request_id: None,
            decision: Some(ApprovalDecision::AcceptForSession),
            feedback: None,
            answers: None,
        })
        .await
        .expect("respond approval");

    let mut approval_text = String::new();
    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { delta, .. } => approval_text.push_str(&delta),
            ProviderEvent::TurnSettled { .. } => break,
            ProviderEvent::UsageUpdated { .. } => continue,
            other => panic!("unexpected event after approval: {other:?}"),
        }
    }
    assert_eq!(approval_text, "decision=acceptForSession");

    // 2. Structured user input question round-trip
    let run2 = RunId::generate();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run2,
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::ApprovalRequired),
            message: turn_message("needs-question"),
            attachments: Vec::new(),
        })
        .await
        .expect("start question turn");

    let q_req_id = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::RuntimeRequestOpened {
                request_id,
                kind,
                questions,
                ..
            } => {
                assert_eq!(kind, RuntimeRequestKind::UserInput);
                assert_eq!(questions.len(), 1);
                assert_eq!(questions[0].id, "color");
                break request_id;
            }
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::UsageUpdated { .. } => continue,
            other => panic!("unexpected event before question: {other:?}"),
        }
    };

    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: q_req_id,
            native_request_id: None,
            decision: None,
            feedback: None,
            answers: Some(json!({ "color": "Green" })),
        })
        .await
        .expect("respond question");

    let mut answer_text = String::new();
    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { delta, .. } => answer_text.push_str(&delta),
            ProviderEvent::TurnSettled { .. } => break,
            ProviderEvent::UsageUpdated { .. } => continue,
            other => panic!("unexpected event after question: {other:?}"),
        }
    }
    assert_eq!(answer_text, "answer=Green");

    // 3. Steer + Interrupt
    let run3 = RunId::generate();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run3.clone(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::FullAccess),
            message: turn_message("interrupt-me"),
            attachments: Vec::new(),
        })
        .await
        .expect("start interrupt turn");

    // Wait for TurnStarted so native_turn_id is bound.
    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnStarted { .. }) {
            break;
        }
    }

    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run3.clone(),
            message: turn_message("hurry"),
        })
        .await
        .expect("steer_turn");

    let mut saw_steer = false;
    while !saw_steer {
        if let ProviderEvent::TextDelta { delta, .. } = recv_event(&mut rx).await
            && delta == "Steered: hurry"
        {
            saw_steer = true;
        }
    }

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: run3,
        })
        .await
        .expect("interrupt_turn");

    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnSettled {
                summary,
                native_turn_id,
                ..
            } => {
                assert_eq!(summary.as_deref(), Some("Interrupted"));
                assert_eq!(native_turn_id.as_deref(), Some("turn-interrupt"));
                break;
            }
            ProviderEvent::TextDelta { .. } => continue,
            ProviderEvent::UsageUpdated { .. } => continue,
            other => panic!("unexpected event after interrupt: {other:?}"),
        }
    }

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn open_session_sends_developer_instructions_on_start_and_resume() {
    let dir = TempDir::new("codex-dev-inst");
    let params_log = dir.path().join("thread_params.jsonl");
    let fake_codex = dir.path().join("fake-codex-dev-inst");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    if m == "initialize":
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"userAgent": "fake"}}}}) + "\n")
        sys.stdout.flush()
    elif m in ("thread/start", "thread/resume"):
        with open({log:?}, "a", encoding="utf-8") as f:
            f.write(json.dumps({{"method": m, "params": msg.get("params")}}) + "\n")
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"thread": {{"id": "codex-thread-dev-inst"}}}}}}) + "\n")
        sys.stdout.flush()
"#,
        log = params_log.to_string_lossy()
    );
    fs::write(&fake_codex, script).expect("write fake codex");
    let mut perms = fs::metadata(&fake_codex).expect("meta").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&fake_codex, perms).expect("chmod");

    let adapter = CodexProviderAdapter::new(
        CodexAdapterConfig::new(ProviderInstanceId::new("codex-test"))
            .with_binary_path(fake_codex.to_str().unwrap()),
    );
    let (tx1, _rx1) = mpsc::unbounded_channel();
    let s1 = SessionId::new("sess-dev-1");
    let t1 = ThreadId::new("thread-dev-1");
    let instructions = "<cgear_instructions>\nbe concise\n</cgear_instructions>";
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: s1.clone(),
                thread_id: t1.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: base_policy(RuntimeMode::FullAccess),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: Some(instructions.to_owned()),
            },
            tx1,
        )
        .await
        .expect("open thread/start");
    adapter.close_session(&s1).await.expect("close s1");

    let (tx2, _rx2) = mpsc::unbounded_channel();
    let s2 = SessionId::new("sess-dev-2");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: s2.clone(),
                thread_id: t1,
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: base_policy(RuntimeMode::FullAccess),
                native_thread_id: Some("codex-thread-dev-inst".to_owned()),
                extra_mcp_servers: Vec::new(),
                developer_instructions: Some(instructions.to_owned()),
            },
            tx2,
        )
        .await
        .expect("open thread/resume");
    adapter.close_session(&s2).await.expect("close s2");

    let lines: Vec<Value> = fs::read_to_string(&params_log)
        .expect("read log")
        .lines()
        .map(|line| serde_json::from_str(line).expect("json"))
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["method"], "thread/start");
    assert_eq!(lines[0]["params"]["developerInstructions"], instructions);
    assert_eq!(lines[1]["method"], "thread/resume");
    assert_eq!(lines[1]["params"]["developerInstructions"], instructions);
}

#[tokio::test]
async fn emits_rate_limits_and_structured_usage_events() {
    let dir = TempDir::new("codex-runtime-primitives");
    let fake_codex = dir.path().join("fake-codex-primitives");
    let script = r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        sys.stdout.write(json.dumps({"id": mid, "result": {"userAgent": "codex-test"}}) + "\n")
    elif method == "thread/start":
        sys.stdout.write(json.dumps({"id": mid, "result": {"thread": {"id": "thr-prim"}}}) + "\n")
    elif method == "turn/start":
        sys.stdout.write(json.dumps({"id": mid, "result": {"turn": {"id": "turn-prim"}}}) + "\n")
        sys.stdout.write(json.dumps({
            "method": "account/rateLimits/updated",
            "params": {
                "rateLimits": {
                    "limitId": "codex",
                    "limitName": "Codex",
                    "primary": {
                        "usedPercent": 100.0,
                        "windowDurationMins": 300,
                        "resetsAt": 1798800000,
                        "status": "rejected"
                    }
                }
            }
        }) + "\n")
        sys.stdout.write(json.dumps({
            "method": "thread/tokenUsage/updated",
            "params": {
                "tokenUsage": {
                    "last": {"inputTokens": 40, "outputTokens": 10, "totalTokens": 50}
                }
            }
        }) + "\n")
        sys.stdout.write(json.dumps({
            "method": "turn/completed",
            "params": {"turn": {"id": "turn-prim", "status": "completed"}}
        }) + "\n")
    elif method == "thread/close":
        sys.stdout.write(json.dumps({"id": mid, "result": {}}) + "\n")
    sys.stdout.flush()
"#;
    std::fs::write(&fake_codex, script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_codex, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let mut cfg = CodexAdapterConfig::new(ProviderInstanceId::new("codex-prim"));
    cfg.binary_path = fake_codex.to_string_lossy().into_owned();
    let adapter = CodexProviderAdapter::new(cfg);

    let caps = adapter.capabilities();
    assert!(caps.structured_usage);
    assert!(caps.rate_limits);
    assert!(!caps.session_activity);
    assert!(!caps.subagent_events);
    assert!(!caps.native_fork_at_turn);
    assert!(!caps.turns.steering_applied_ack);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: vec![],
                },
                runtime_policy: base_policy(RuntimeMode::FullAccess),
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
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: vec![],
            },
            runtime_policy: base_policy(RuntimeMode::FullAccess),
            message: turn_message("check"),
            attachments: Vec::new(),
        })
        .await
        .unwrap();

    let mut saw_rate_limits = false;
    let mut saw_usage = false;
    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::RateLimitsUpdated {
                instance_id,
                windows,
            } => {
                assert_eq!(instance_id.as_str(), "codex-prim");
                assert_eq!(windows.len(), 1);
                assert_eq!(windows[0].window_id, "codex:primary");
                assert_eq!(windows[0].used_percent, Some(100.0));
                assert_eq!(windows[0].resets_at.map(|d| d.timestamp()), Some(1798800000));
                saw_rate_limits = true;
            }
            ProviderEvent::UsageUpdated { usage, delta, .. } => {
                assert_eq!(usage.total_tokens, 50);
                assert_eq!(usage.context_tokens, Some(50));
                assert_eq!(delta.map(|d| d.total_tokens), Some(50));
                saw_usage = true;
            }
            ProviderEvent::TurnSettled { .. } => break,
            _ => continue,
        }
    }
    assert!(saw_rate_limits);
    assert!(saw_usage);

    let cached = adapter
        .query_rate_limits()
        .await
        .unwrap()
        .expect("cached rate limits");
    assert_eq!(cached.len(), 1);
    assert_eq!(cached[0].window_id, "codex:primary");

    adapter.close_session(&session_id).await.unwrap();
}

#[tokio::test]
#[ignore = "requires real codex CLI installed and authenticated on PATH"]
async fn real_codex_probe_status_and_list_models() {
    let adapter = CodexProviderAdapter::new(CodexAdapterConfig::new(ProviderInstanceId::new(
        "codex-real",
    )));
    let status = adapter.probe_status().await;
    assert_eq!(status, ProviderStatus::Ready);

    let models = adapter.list_models().await.expect("list_models");
    println!("real codex models ({}):", models.len());
    for m in &models {
        let efforts: Vec<String> = m
            .options
            .iter()
            .find(|o| o.id == "reasoningEffort")
            .map(|o| {
                o.values
                    .iter()
                    .filter_map(|v| match v {
                        ProviderOptionValue::String(s) => Some(s.clone()),
                        ProviderOptionValue::Bool(_) => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        println!(
            "  - {} ({}) default={:?} efforts={:?}",
            m.id,
            m.label.as_deref().unwrap_or(""),
            m.is_default,
            efforts
        );
    }
    assert!(models.len() > 1, "expected real codex models beyond default");
}
