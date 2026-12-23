use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cgear_contracts::adapter::{
    ProviderAdapter, ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderRuntimePolicy,
    ProviderStartTurnInput, ProviderTurnMessage,
};
use cgear_contracts::ids::{ProviderInstanceId, RequestId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{Actor, ApprovalDecision, CreationSource, RuntimeRequestKind};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::ModelSelection;
use cgear_provider_codex::{
    CODEX_DEFAULT_MODEL, CodexAdapterConfig, CodexProviderAdapter, McpApprovalOption,
    McpElicitationDescription, describe_mcp_elicitation, mcp_elicitation_offers_session_approval,
    persistable_codex_mcp_tool, to_mcp_elicitation_response,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tracing::field::{Field, Visit};
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Metadata, Subscriber};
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

#[derive(Clone, Default)]
struct LogCapture(Arc<Mutex<Vec<String>>>);

impl LogCapture {
    fn text(&self) -> String {
        self.0.lock().expect("log lock").join("\n")
    }
}

struct MessageVisitor(String);

impl Visit for MessageVisitor {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if !self.0.is_empty() {
            self.0.push(' ');
        }
        self.0.push_str(&format!("{}={value:?}", field.name()));
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        if !self.0.is_empty() {
            self.0.push(' ');
        }
        self.0.push_str(&format!("{}={value}", field.name()));
    }
}

impl Subscriber for LogCapture {
    fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
        true
    }

    fn new_span(&self, _span: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }

    fn record(&self, _span: &Id, _values: &Record<'_>) {}

    fn record_follows_from(&self, _span: &Id, _follows: &Id) {}

    fn event(&self, event: &Event<'_>) {
        let mut visitor = MessageVisitor(String::new());
        event.record(&mut visitor);
        self.0.lock().expect("log lock").push(visitor.0);
    }

    fn enter(&self, _span: &Id) {}

    fn exit(&self, _span: &Id) {}
}

/// Fake Codex app-server driven by JSON specs encoded in turn prompt text:
/// `SCENARIO:<json>` where `<json>` is `{ "requests": [ { "id": ..., "params": ... } ], "beforeTurn"?: true }`.
/// Records every JSON-RPC response sent by the adapter into `FAKE_CODEX_RESP_LOG`.
fn write_fake_elicitation_codex(dir: &Path) -> (String, PathBuf) {
    let resp_log = dir.join("responses.jsonl");
    let script_path = dir.join("fake-codex-elicit");
    let script = r#"#!/usr/bin/env python3
import json
import os
import sys

resp_log = os.environ.get("FAKE_CODEX_RESP_LOG")

def log_resp(obj):
    if not resp_log:
        return
    with open(resp_log, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj) + "\n")

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

active_turn_id = None
active_thread_id = "codex-elicit-thread-1"
pending_ids = set()
complete_when_empty = False
turn_seq = 0

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    msg_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "initialize":
        send({
            "id": msg_id,
            "result": {
                "userAgent": "c-gear-test/0.1",
                "codexHome": "/tmp/fake-codex-elicit",
                "platformFamily": "unix",
                "platformOs": "linux",
            },
        })
    elif method == "initialized":
        continue
    elif method == "thread/start":
        send({
            "id": msg_id,
            "result": {"thread": {"id": active_thread_id}},
        })
    elif method == "turn/start":
        text = params["input"][0]["text"]
        if text == "IDLE_ELICIT":
            # Emit an elicitation immediately while no turn has been registered on our side?
            # Use a dedicated notification hook instead; see thread/start below.
            pass
        turn_seq += 1
        active_turn_id = f"turn-{turn_seq}"
        send({
            "id": msg_id,
            "result": {"turn": {"id": active_turn_id, "status": "inProgress"}},
        })
        send({
            "method": "turn/started",
            "params": {
                "threadId": active_thread_id,
                "turn": {"id": active_turn_id, "status": "inProgress"},
            },
        })
        if text.startswith("SCENARIO:"):
            spec = json.loads(text[len("SCENARIO:"):])
            complete_when_empty = spec.get("completeWhenEmpty", True)
            for req in spec["requests"]:
                rid = req["id"]
                req_params = req["params"]
                if req.get("injectTurnId"):
                    req_params["turnId"] = active_turn_id
                if req.get("injectThreadId"):
                    req_params["threadId"] = active_thread_id
                pending_ids.add(json.dumps(rid))
                send({
                    "id": rid,
                    "method": "mcpServer/elicitation/request",
                    "params": req_params,
                })
        elif text == "NO_TURN_PREP":
            send({
                "method": "turn/completed",
                "params": {
                    "threadId": active_thread_id,
                    "turn": {"id": active_turn_id, "status": "completed"},
                },
            })
            # Send elicitation after turn completed (no active turn).
            send({
                "id": 7777,
                "method": "mcpServer/elicitation/request",
                "params": {
                    "serverName": "idle-mcp",
                    "threadId": active_thread_id,
                    "turnId": None,
                    "mode": "form",
                    "message": "Allow idle tool?",
                    "requestedSchema": {"type": "object", "properties": {}},
                },
            })
    elif method == "turn/interrupt":
        send({"id": msg_id, "result": {}})
        send({
            "method": "turn/completed",
            "params": {
                "threadId": active_thread_id,
                "turn": {"id": params.get("turnId"), "status": "interrupted"},
            },
        })
    elif msg_id is not None and method is None:
        log_resp({"id": msg_id, "result": msg.get("result"), "error": msg.get("error")})
        key = json.dumps(msg_id)
        if key in pending_ids:
            pending_ids.remove(key)
            if complete_when_empty and not pending_ids and active_turn_id is not None:
                send({
                    "method": "turn/completed",
                    "params": {
                        "threadId": active_thread_id,
                        "turn": {"id": active_turn_id, "status": "completed"},
                    },
                })
"#;
    fs::write(&script_path, script).expect("write fake codex");
    let mut perms = fs::metadata(&script_path).expect("stat").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).expect("chmod");
    (script_path.to_string_lossy().into_owned(), resp_log)
}

fn make_adapter(binary: String, resp_log: &Path) -> CodexProviderAdapter {
    let mut env = BTreeMap::new();
    env.insert(
        "FAKE_CODEX_RESP_LOG".to_owned(),
        resp_log.to_string_lossy().into_owned(),
    );
    CodexProviderAdapter::new(
        CodexAdapterConfig::new(ProviderInstanceId::new("codex-elicit-test"))
            .with_binary_path(binary)
            .with_env(env)
            .with_request_timeout(Duration::from_secs(5))
            .with_initialize_timeout(Duration::from_secs(5)),
    )
}

fn base_policy(mode: RuntimeMode) -> ProviderRuntimePolicy {
    ProviderRuntimePolicy {
        runtime_mode: mode,
        interaction_mode: InteractionMode::Default,
        cwd: Some("/tmp".to_owned()),
        max_runtime_mode: None,
        env: BTreeMap::new(),
    }
}

fn msg(text: String) -> ProviderTurnMessage {
    ProviderTurnMessage {
        text,
        sender_thread_id: None,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
    }
}

async fn recv_event(rx: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> ProviderEvent {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timed out waiting for provider event")
        .expect("provider event channel closed")
}

fn read_responses(path: &Path) -> Vec<Value> {
    if !path.exists() {
        return Vec::new();
    }
    fs::read_to_string(path)
        .expect("read response log")
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("parse logged response"))
        .collect()
}

async fn wait_for_responses(path: &Path, expected_count: usize) -> Vec<Value> {
    for _ in 0..100 {
        let rows = read_responses(path);
        if rows.len() >= expected_count {
            return rows;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!(
        "timed out waiting for {expected_count} responses; got {:?}",
        read_responses(path)
    );
}

async fn open_test_session(
    adapter: &CodexProviderAdapter,
    mode: RuntimeMode,
) -> (SessionId, ThreadId, mpsc::UnboundedReceiver<ProviderEvent>) {
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, rx) = mpsc::unbounded_channel();
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: adapter.instance_id().clone(),
                    model: CODEX_DEFAULT_MODEL.to_owned(),
                    options: Vec::new(),
                },
                runtime_policy: base_policy(mode),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open_session");
    (session_id, thread_id, rx)
}

async fn start_scenario(
    adapter: &CodexProviderAdapter,
    session_id: &SessionId,
    thread_id: &ThreadId,
    mode: RuntimeMode,
    spec: Value,
) -> RunId {
    let run_id = RunId::generate();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: base_policy(mode),
            message: msg(format!("SCENARIO:{spec}")),
            attachments: Vec::new(),
        })
        .await
        .expect("start_turn");
    run_id
}

#[test]
fn unit_matches_upstream_codex_mcp_elicitation_helpers() {
    let request = json!({
        "mode": "form",
        "message": "Allow ChatGPT to use Safari?",
        "serverName": "computer-use",
        "threadId": "provider-thread-1",
        "turnId": "turn-1",
        "_meta": {
            "app_name": "Safari",
            "persist": ["session", "always"],
        },
        "requestedSchema": {
            "type": "object",
            "properties": {
                "approval": {
                    "type": "string",
                    "oneOf": [
                        { "const": "once", "title": "Allow once" },
                        { "const": "session", "title": "Allow for this session" },
                        { "const": "always", "title": "Always allow Safari" },
                    ],
                },
            },
            "required": ["approval"],
        },
    });

    assert_eq!(
        describe_mcp_elicitation(&request),
        McpElicitationDescription {
            app_name: "Safari".to_owned(),
            options: vec![
                McpApprovalOption {
                    decision: ApprovalDecision::Cancel,
                    label: "Cancel".to_owned(),
                },
                McpApprovalOption {
                    decision: ApprovalDecision::Decline,
                    label: "Decline".to_owned(),
                },
                McpApprovalOption {
                    decision: ApprovalDecision::AcceptForSession,
                    label: "Allow for this session".to_owned(),
                },
                McpApprovalOption {
                    decision: ApprovalDecision::AcceptAlways,
                    label: "Always allow Safari".to_owned(),
                },
                McpApprovalOption {
                    decision: ApprovalDecision::Accept,
                    label: "Approve".to_owned(),
                },
            ],
        }
    );

    assert_eq!(
        to_mcp_elicitation_response(&request, ApprovalDecision::Accept),
        json!({ "action": "accept", "content": { "approval": "once" } })
    );
    assert_eq!(
        to_mcp_elicitation_response(&request, ApprovalDecision::AcceptForSession),
        json!({
            "action": "accept",
            "_meta": { "persist": "session" },
            "content": { "approval": "session" },
        })
    );
    assert_eq!(
        to_mcp_elicitation_response(&request, ApprovalDecision::AcceptAlways),
        json!({
            "action": "accept",
            "_meta": { "persist": "always" },
            "content": { "approval": "always" },
        })
    );
    assert_eq!(
        to_mcp_elicitation_response(&request, ApprovalDecision::Decline),
        json!({ "action": "decline" })
    );
    assert_eq!(
        to_mcp_elicitation_response(&request, ApprovalDecision::Cancel),
        json!({ "action": "cancel" })
    );

    let input_request = json!({
        "mode": "form",
        "message": "Provide email",
        "serverName": "mail",
        "requestedSchema": {
            "type": "object",
            "properties": { "email": { "type": "string", "format": "email" } },
            "required": ["email"],
        },
    });
    assert_eq!(
        to_mcp_elicitation_response(&input_request, ApprovalDecision::Accept),
        json!({ "action": "cancel" })
    );

    let url_request = json!({
        "mode": "url",
        "message": "Finish signing in to continue.",
        "serverName": "computer-use",
        "elicitationId": "sign-in-1",
        "url": "https://example.com/authorize",
    });
    assert_eq!(
        to_mcp_elicitation_response(&url_request, ApprovalDecision::Accept),
        json!({ "action": "cancel" })
    );

    let form_with = |values: &[&str]| {
        json!({
            "mode": "form",
            "requestedSchema": {
                "type": "object",
                "properties": { "approval": { "type": "string", "enum": values } },
            },
        })
    };
    assert!(mcp_elicitation_offers_session_approval(&form_with(&["once", "session"])));
    assert!(mcp_elicitation_offers_session_approval(&form_with(&[
        "allow_for_this_session"
    ])));
    assert!(mcp_elicitation_offers_session_approval(&form_with(&[
        "unblock_for_session"
    ])));
    for denial in [
        "deny_for_session",
        "denyForSession",
        "disallowed_for_session",
        "declined_for_session",
        "refused_for_session",
        "rejected_for_session",
        "cancel_for_session",
        "dont_allow_for_session",
        "don't_allow_for_session",
        "don\u{2019}t_allow_for_session",
        "dont_allow_session",
        "never_allow_for_session",
        "block_for_session",
        "abort_for_session",
    ] {
        assert!(
            !mcp_elicitation_offers_session_approval(&form_with(&["once", denial])),
            "expected denial `{denial}` not to offer session approval"
        );
    }
    assert!(!mcp_elicitation_offers_session_approval(&form_with(&["once"])));

    let persistable = json!({
        "mode": "form",
        "_meta": {
            "codex_approval_kind": "mcp_tool_call",
            "tool_name": "delegate_task",
            "persist": ["session", "always"],
        },
        "requestedSchema": { "type": "object", "properties": {} },
    });
    assert_eq!(
        persistable_codex_mcp_tool(&persistable).as_deref(),
        Some("delegate_task")
    );
    let bad_tool = json!({
        "mode": "form",
        "_meta": {
            "codex_approval_kind": "mcp_tool_call",
            "tool_name": "bad tool name!",
            "persist": ["always"],
        },
        "requestedSchema": { "type": "object", "properties": {} },
    });
    assert_eq!(persistable_codex_mcp_tool(&bad_tool), None);
}

#[tokio::test]
async fn approval_mcp_elicitation_never_auto_approves_handles_null_turn_and_deduplicates() {
    let tmp = TempDir::new("codex-elicit-approval");
    let (binary, resp_log) = write_fake_elicitation_codex(tmp.path());
    let adapter = make_adapter(binary, &resp_log);

    // Even in FullAccess mode, MCP elicitations must NEVER auto-approve.
    let (session_id, thread_id, mut rx) = open_test_session(&adapter, RuntimeMode::FullAccess).await;

    let safari_req = json!({
        "serverName": "computer-use",
        "turnId": null,
        "mode": "form",
        "message": "Allow ChatGPT to use Safari?",
        "_meta": {
            "app_name": "Safari",
            "persist": ["session", "always"],
            "authorization": "Bearer CANARY_META_SECRET_999",
        },
        "requestedSchema": {
            "type": "object",
            "properties": {
                "approval": {
                    "type": "string",
                    "oneOf": [
                        { "const": "once", "title": "Allow once" },
                        { "const": "session", "title": "Allow for this session" },
                        { "const": "always", "title": "Always allow Safari" },
                    ],
                },
            },
            "required": ["approval"],
        },
    });

    // 1. AcceptForSession (with null turnId and FullAccess mode).
    start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::FullAccess,
        json!({
            "requests": [{ "id": 101, "injectThreadId": true, "params": safari_req }],
        }),
    )
    .await;

    let req1 = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ev @ ProviderEvent::RuntimeRequestOpened { .. } => break ev,
            other => panic!("unexpected event: {other:?}"),
        }
    };
    let req1_json = serde_json::to_string(&req1).expect("serialize event");
    assert!(
        !req1_json.contains("CANARY_META_SECRET_999"),
        "raw _meta secret leaked into RuntimeRequestOpened: {req1_json}"
    );
    let (req1_id, req1_native) = match req1 {
        ProviderEvent::RuntimeRequestOpened {
            request_id,
            native_request_id,
            kind,
            prompt,
            reason,
            tool_name,
            questions,
            ..
        } => {
            assert_eq!(kind, RuntimeRequestKind::Permission);
            assert_eq!(prompt.as_deref(), Some("Allow ChatGPT to use Safari?"));
            assert_eq!(reason.as_deref(), Some("App: Safari"));
            assert_eq!(tool_name.as_deref(), Some("computer-use"));
            assert!(questions.is_empty());
            (request_id, native_request_id)
        }
        _ => unreachable!(),
    };

    // Bare answers payload rejected on approval prompt and leaves request pending.
    let err = adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req1_id.clone(),
            native_request_id: None,
            decision: None,
            feedback: None,
            answers: Some(json!({ "approval": "once" })),
        })
        .await
        .expect_err("bare answers on approval must fail");
    assert!(matches!(err, ProviderAdapterError::RequestResponseFailed(_)));

    // Valid AcceptForSession succeeds.
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req1_id.clone(),
            native_request_id: None,
            decision: Some(ApprovalDecision::AcceptForSession),
            feedback: None,
            answers: None,
        })
        .await
        .expect("acceptForSession");

    // Duplicate reply (both by request_id and native_request_id) rejected and NOT resent.
    let dup1 = adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req1_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
        })
        .await;
    assert!(matches!(dup1, Err(ProviderAdapterError::RequestResponseFailed(_))));
    let dup2 = adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: RequestId::generate(),
            native_request_id: req1_native,
            decision: Some(ApprovalDecision::Decline),
            feedback: None,
            answers: None,
        })
        .await;
    assert!(matches!(dup2, Err(ProviderAdapterError::RequestResponseFailed(_))));

    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    // 2. Disallowed persistence scope keeps request pending until valid decision sent.
    let once_always_req = json!({
        "serverName": "browser",
        "mode": "form",
        "message": "Allow ChatGPT to use Google Chrome?",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "approval": { "type": "string", "enum": ["once", "always"] },
            },
            "required": ["approval"],
        },
    });
    start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::ApprovalRequired,
        json!({
            "requests": [{ "id": 102, "injectThreadId": true, "injectTurnId": true, "params": once_always_req }],
        }),
    )
    .await;
    let req2_id = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::RuntimeRequestOpened { request_id, .. } => break request_id,
            other => panic!("unexpected event: {other:?}"),
        }
    };
    let disallowed = adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req2_id.clone(),
            native_request_id: None,
            decision: Some(ApprovalDecision::AcceptForSession),
            feedback: None,
            answers: None,
        })
        .await;
    assert!(matches!(disallowed, Err(ProviderAdapterError::RequestResponseFailed(_))));
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req2_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::AcceptAlways),
            feedback: None,
            answers: None,
        })
        .await
        .expect("acceptAlways after disallowed retry");
    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    // 3. Boolean persistence field + Decline + Cancel.
    let bool_persist_req = json!({
        "serverName": "deploys",
        "mode": "form",
        "message": "Allow deploy tool?",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "remember": { "type": "boolean", "title": "Always allow deploys" },
            },
        },
    });
    start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::ApprovalRequired,
        json!({
            "requests": [{ "id": 103, "injectThreadId": true, "injectTurnId": true, "params": bool_persist_req }],
        }),
    )
    .await;
    let req3_id = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::RuntimeRequestOpened { request_id, kind, .. } => {
                assert_eq!(kind, RuntimeRequestKind::Permission);
                break request_id;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    };
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req3_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
        })
        .await
        .expect("accept bool persist");
    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    // 4. Empty schema approval -> Decline.
    let empty_req = json!({
        "serverName": "deploys",
        "mode": "form",
        "message": "Allow deploy?",
        "requestedSchema": { "type": "object", "properties": {} },
    });
    start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::ApprovalRequired,
        json!({
            "requests": [{ "id": 104, "injectThreadId": true, "injectTurnId": true, "params": empty_req }],
        }),
    )
    .await;
    let req4_id = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::RuntimeRequestOpened { request_id, .. } => break request_id,
            other => panic!("unexpected event: {other:?}"),
        }
    };
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req4_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Decline),
            feedback: None,
            answers: None,
        })
        .await
        .expect("decline");
    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    // 5. Empty schema approval -> Cancel.
    start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::ApprovalRequired,
        json!({
            "requests": [{ "id": 105, "injectThreadId": true, "injectTurnId": true, "params": empty_req }],
        }),
    )
    .await;
    let req5_id = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::RuntimeRequestOpened { request_id, .. } => break request_id,
            other => panic!("unexpected event: {other:?}"),
        }
    };
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req5_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Cancel),
            feedback: None,
            answers: None,
        })
        .await
        .expect("cancel");
    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    let responses = wait_for_responses(&resp_log, 5).await;
    assert_eq!(responses.len(), 5, "duplicate replies must never reach Codex");
    assert_eq!(
        responses[0],
        json!({
            "id": 101,
            "result": {
                "action": "accept",
                "_meta": { "persist": "session" },
                "content": { "approval": "session" },
            },
            "error": null,
        })
    );
    assert_eq!(
        responses[1],
        json!({
            "id": 102,
            "result": {
                "action": "accept",
                "_meta": { "persist": "always" },
                "content": { "approval": "always" },
            },
            "error": null,
        })
    );
    assert_eq!(
        responses[2],
        json!({
            "id": 103,
            "result": {
                "action": "accept",
                "content": { "remember": false },
            },
            "error": null,
        })
    );
    assert_eq!(
        responses[3],
        json!({ "id": 104, "result": { "action": "decline" }, "error": null })
    );
    assert_eq!(
        responses[4],
        json!({ "id": 105, "result": { "action": "cancel" }, "error": null })
    );

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn qa_mcp_elicitation_validates_options_multi_select_boolean_cancel_decline_and_deduplicates() {
    let tmp = TempDir::new("codex-elicit-qa");
    let (binary, resp_log) = write_fake_elicitation_codex(tmp.path());
    let adapter = make_adapter(binary, &resp_log);
    let (session_id, thread_id, mut rx) = open_test_session(&adapter, RuntimeMode::FullAccess).await;

    let form_req = json!({
        "serverName": "deploy-mcp",
        "mode": "form",
        "message": "Configure deployment target",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "env": {
                    "type": "string",
                    "title": "Environment",
                    "enum": ["dev", "staging", "prod"],
                    "enumNames": ["Development", "Staging", "Production"],
                },
                "regions": {
                    "type": "array",
                    "title": "Regions",
                    "minItems": 1,
                    "maxItems": 2,
                    "items": {
                        "anyOf": [
                            { "const": "us-east", "title": "US East" },
                            { "const": "eu-west", "title": "EU West" },
                            { "const": "ap-east", "title": "AP East" },
                        ],
                    },
                },
                "dryRun": {
                    "type": "boolean",
                    "title": "Dry run",
                },
                "label": {
                    "type": "string",
                    "title": "Release label",
                    "default": "nightly",
                },
            },
            "required": ["env", "regions", "dryRun"],
        },
    });

    start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::FullAccess,
        json!({
            "requests": [{ "id": 201, "injectThreadId": true, "injectTurnId": true, "params": form_req }],
        }),
    )
    .await;

    let (req_id, questions) = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::RuntimeRequestOpened {
                request_id,
                kind,
                questions,
                input,
                ..
            } => {
                assert_eq!(kind, RuntimeRequestKind::UserInput);
                let input_str = serde_json::to_string(&input).expect("serialize input");
                assert!(!input_str.contains("nightly"), "default value must not be persisted");
                break (request_id, questions);
            }
            other => panic!("unexpected event: {other:?}"),
        }
    };

    assert_eq!(questions.len(), 4);
    let env_q = questions.iter().find(|q| q.id == "env").expect("env question");
    assert_eq!(env_q.allow_custom_answer, Some(false));
    assert!(!env_q.multi_select);
    assert_eq!(env_q.options[2].label, "Production");
    assert_eq!(env_q.options[2].value.as_deref(), Some("prod"));

    let regions_q = questions
        .iter()
        .find(|q| q.id == "regions")
        .expect("regions question");
    assert_eq!(regions_q.allow_custom_answer, Some(false));
    assert!(regions_q.multi_select);
    assert_eq!(regions_q.options.len(), 3);

    // 1. Bare Accept must NOT auto-accept a Q&A form.
    assert!(
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: req_id.clone(),
                native_request_id: None,
                decision: Some(ApprovalDecision::Accept),
                feedback: None,
                answers: None,
            })
            .await
            .is_err()
    );

    // 2. Invalid enum value rejected, keeps pending.
    assert!(
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: req_id.clone(),
                native_request_id: None,
                decision: None,
                feedback: None,
                answers: Some(json!({
                    "env": "invalid",
                    "regions": ["us-east"],
                    "dryRun": "true",
                })),
            })
            .await
            .is_err()
    );

    // 3. Exceeding maxItems rejected, keeps pending.
    assert!(
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: req_id.clone(),
                native_request_id: None,
                decision: None,
                feedback: None,
                answers: Some(json!({
                    "env": "prod",
                    "regions": ["us-east", "eu-west", "ap-east"],
                    "dryRun": "true",
                })),
            })
            .await
            .is_err()
    );

    // 4. Duplicate multi-select rejected, keeps pending.
    assert!(
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: req_id.clone(),
                native_request_id: None,
                decision: None,
                feedback: None,
                answers: Some(json!({
                    "env": "prod",
                    "regions": ["us-east", "us-east"],
                    "dryRun": "true",
                })),
            })
            .await
            .is_err()
    );

    // 5. Missing required field rejected, keeps pending.
    assert!(
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: req_id.clone(),
                native_request_id: None,
                decision: None,
                feedback: None,
                answers: Some(json!({
                    "env": "prod",
                    "dryRun": "true",
                })),
            })
            .await
            .is_err()
    );

    // 6. Unknown answer field rejected, keeps pending.
    assert!(
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: req_id.clone(),
                native_request_id: None,
                decision: None,
                feedback: None,
                answers: Some(json!({
                    "env": "prod",
                    "regions": ["us-east"],
                    "dryRun": "true",
                    "extra": "nope",
                })),
            })
            .await
            .is_err()
    );

    // 7. Valid response (optional `label` omitted -> uses default `"nightly"`, `"true"` -> bool true).
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id: req_id.clone(),
            native_request_id: None,
            decision: None,
            feedback: None,
            answers: Some(json!({
                "env": "prod",
                "regions": ["us-east", "eu-west"],
                "dryRun": "true",
            })),
        })
        .await
        .expect("valid qa answer");

    // 8. Duplicate reply rejected.
    assert!(
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: req_id,
                native_request_id: None,
                decision: Some(ApprovalDecision::Cancel),
                feedback: None,
                answers: None,
            })
            .await
            .is_err()
    );

    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    // Cancel and Decline on Q&A elicitation form.
    for (rpc_id, decision) in [(202, ApprovalDecision::Decline), (203, ApprovalDecision::Cancel)] {
        start_scenario(
            &adapter,
            &session_id,
            &thread_id,
            RuntimeMode::ApprovalRequired,
            json!({
                "requests": [{
                    "id": rpc_id,
                    "injectThreadId": true,
                    "injectTurnId": true,
                    "params": {
                        "serverName": "deploy-mcp",
                        "mode": "form",
                        "message": "Pick option",
                        "requestedSchema": {
                            "type": "object",
                            "properties": {
                                "choice": { "type": "string", "enum": ["a", "b"] },
                            },
                            "required": ["choice"],
                        },
                    },
                }],
            }),
        )
        .await;
        let q_id = loop {
            match recv_event(&mut rx).await {
                ProviderEvent::TurnStarted { .. } => continue,
                ProviderEvent::RuntimeRequestOpened { request_id, .. } => break request_id,
                other => panic!("unexpected event: {other:?}"),
            }
        };
        adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: session_id.clone(),
                request_id: q_id,
                native_request_id: None,
                decision: Some(decision),
                feedback: None,
                answers: None,
            })
            .await
            .expect("cancel/decline qa");
        loop {
            if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
                break;
            }
        }
    }

    let responses = wait_for_responses(&resp_log, 3).await;
    assert_eq!(responses.len(), 3);
    assert_eq!(
        responses[0],
        json!({
            "id": 201,
            "result": {
                "action": "accept",
                "content": {
                    "env": "prod",
                    "regions": ["us-east", "eu-west"],
                    "dryRun": true,
                    "label": "nightly",
                },
            },
            "error": null,
        })
    );
    assert_eq!(
        responses[1],
        json!({ "id": 202, "result": { "action": "decline" }, "error": null })
    );
    assert_eq!(
        responses[2],
        json!({ "id": 203, "result": { "action": "cancel" }, "error": null })
    );

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test(flavor = "current_thread")]
async fn rejects_unsupported_sensitive_and_mismatched_elicitations_without_leaking_secrets() {
    let logs = LogCapture::default();
    let _guard = tracing::subscriber::set_default(logs.clone());

    let tmp = TempDir::new("codex-elicit-reject");
    let (binary, resp_log) = write_fake_elicitation_codex(tmp.path());
    let adapter = make_adapter(binary, &resp_log);
    let (session_id, thread_id, mut rx) = open_test_session(&adapter, RuntimeMode::FullAccess).await;

    let requests = vec![
        // URL mode
        json!({
            "id": 301,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "oauth-mcp",
                "mode": "url",
                "message": "Sign in CANARY_URL_MSG",
                "elicitationId": "elicit-url-1",
                "url": "https://example.com/auth?token=CANARY_URL_TOKEN",
            },
        }),
        // Unsupported mode
        json!({
            "id": 302,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "weird-mcp",
                "mode": "custom/wizard",
                "message": "Unsupported mode",
                "requestedSchema": { "type": "object", "properties": {} },
            },
        }),
        // Number field
        json!({
            "id": 303,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "math-mcp",
                "mode": "form",
                "message": "Enter count",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "count": { "type": "integer", "minimum": 1 } },
                },
            },
        }),
        // Formatted string (email)
        json!({
            "id": 304,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "mail-mcp",
                "mode": "form",
                "message": "Enter email",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "email": { "type": "string", "format": "email" } },
                    "required": ["email"],
                },
            },
        }),
        // String with minLength/pattern
        json!({
            "id": 305,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "regex-mcp",
                "mode": "form",
                "message": "Enter slug",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "slug": { "type": "string", "pattern": "^[a-z]+$" } },
                },
            },
        }),
        // Nested object
        json!({
            "id": 306,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "nested-mcp",
                "mode": "form",
                "message": "Nested config",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "cfg": { "type": "object", "properties": {} } },
                },
            },
        }),
        // Sensitive field by key + default canary
        json!({
            "id": 307,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "vault-mcp",
                "mode": "form",
                "message": "Enter secret CANARY_SECRET_MSG",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "api_key": {
                            "type": "string",
                            "default": "CANARY_DEFAULT_KEY_123",
                        },
                    },
                },
            },
        }),
        // Sensitive field by format/writeOnly/x-sensitive
        json!({
            "id": 308,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "login-mcp",
                "mode": "form",
                "message": "Enter pass",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "field1": {
                            "type": "string",
                            "writeOnly": true,
                            "default": "CANARY_WRITEONLY_456",
                        },
                    },
                },
            },
        }),
        // Sensitive field by description
        json!({
            "id": 309,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "gh-mcp",
                "mode": "form",
                "message": "Auth",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "value": {
                            "type": "string",
                            "description": "Paste your bearer token CANARY_DESC_789",
                        },
                    },
                },
            },
        }),
        // Mismatched threadId
        json!({
            "id": 310,
            "injectTurnId": true,
            "params": {
                "serverName": "spoof-mcp",
                "threadId": "wrong-thread",
                "mode": "form",
                "message": "Spoofed thread",
                "requestedSchema": { "type": "object", "properties": {} },
            },
        }),
        // Mismatched turnId
        json!({
            "id": 311,
            "injectThreadId": true,
            "params": {
                "serverName": "stale-mcp",
                "turnId": "wrong-turn",
                "mode": "form",
                "message": "Stale turn",
                "requestedSchema": { "type": "object", "properties": {} },
            },
        }),
        // Required key missing from properties
        json!({
            "id": 312,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "broken-mcp",
                "mode": "form",
                "message": "Missing prop",
                "requestedSchema": {
                    "type": "object",
                    "properties": {},
                    "required": ["ghost"],
                },
            },
        }),
        // Type-mismatched default value
        json!({
            "id": 313,
            "injectThreadId": true,
            "injectTurnId": true,
            "params": {
                "serverName": "bad-default-mcp",
                "mode": "form",
                "message": "Bad default",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "env": {
                            "type": "string",
                            "enum": ["dev", "prod"],
                            "default": "unknown",
                        },
                    },
                },
            },
        }),
    ];
    let count = requests.len();

    start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::FullAccess,
        json!({ "requests": requests }),
    )
    .await;

    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::TurnSettled { .. } => break,
            ProviderEvent::RuntimeRequestOpened { .. } => {
                panic!("unsupported/sensitive MCP elicitation must NOT open RuntimeRequestOpened");
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    let responses = wait_for_responses(&resp_log, count).await;
    assert_eq!(responses.len(), count);
    for resp in &responses {
        assert_eq!(resp["result"], json!({ "action": "cancel" }), "bad cancel: {resp}");
        assert!(resp["error"].is_null());
    }

    let captured_logs = logs.text();
    assert!(
        captured_logs.contains("sensitive_field"),
        "expected sensitive_field warning log to be captured; got: {captured_logs}"
    );
    assert!(
        captured_logs.contains("unsupported_mode"),
        "expected unsupported_mode warning log to be captured; got: {captured_logs}"
    );
    for canary in [
        "CANARY_URL_MSG",
        "CANARY_URL_TOKEN",
        "CANARY_SECRET_MSG",
        "CANARY_DEFAULT_KEY_123",
        "CANARY_WRITEONLY_456",
        "CANARY_DESC_789",
    ] {
        assert!(
            !captured_logs.contains(canary),
            "sensitive canary `{canary}` leaked into logs: {captured_logs}"
        );
    }

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn pending_mcp_elicitation_cancels_on_interrupt_and_when_no_active_turn() {
    let tmp = TempDir::new("codex-elicit-lifecycle");
    let (binary, resp_log) = write_fake_elicitation_codex(tmp.path());
    let adapter = make_adapter(binary, &resp_log);
    let (session_id, thread_id, mut rx) =
        open_test_session(&adapter, RuntimeMode::ApprovalRequired).await;

    // 1. Interrupt cancels pending MCP elicitation with { action: "cancel" }.
    let run_id = start_scenario(
        &adapter,
        &session_id,
        &thread_id,
        RuntimeMode::ApprovalRequired,
        json!({
            "completeWhenEmpty": false,
            "requests": [{
                "id": 401,
                "injectThreadId": true,
                "injectTurnId": true,
                "params": {
                    "serverName": "slow-mcp",
                    "mode": "form",
                    "message": "Allow slow action?",
                    "requestedSchema": { "type": "object", "properties": {} },
                },
            }],
        }),
    )
    .await;

    loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnStarted { .. } => continue,
            ProviderEvent::RuntimeRequestOpened { .. } => break,
            other => panic!("unexpected event: {other:?}"),
        }
    }

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id,
        })
        .await
        .expect("interrupt_turn");

    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    // 2. Elicitation arriving when no turn is active receives { action: "cancel" } immediately.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: CODEX_DEFAULT_MODEL.to_owned(),
                options: Vec::new(),
            },
            runtime_policy: base_policy(RuntimeMode::ApprovalRequired),
            message: msg("NO_TURN_PREP".to_owned()),
            attachments: Vec::new(),
        })
        .await
        .expect("start NO_TURN_PREP");

    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }

    let responses = wait_for_responses(&resp_log, 2).await;
    assert_eq!(
        responses[0],
        json!({ "id": 401, "result": { "action": "cancel" }, "error": null })
    );
    assert_eq!(
        responses[1],
        json!({ "id": 7777, "result": { "action": "cancel" }, "error": null })
    );

    adapter.close_session(&session_id).await.expect("close");
}
