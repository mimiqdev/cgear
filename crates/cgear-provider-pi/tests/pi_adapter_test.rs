use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use cgear_contracts::adapter::{
    ProviderAdapter, ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderRuntimePolicy,
    ProviderStartTurnInput, ProviderTurnMessage,
};
use cgear_contracts::ids::{IsoDateTime, ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{
    Actor, ApprovalDecision, ChatAttachment, CreationSource, RuntimeRequestKind, TokenUsage,
    ToolCallStatus,
};
use cgear_contracts::settings::{McpServerConfig, McpTransport};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::{
    ModelSelection, ProviderOptionSelection, ProviderOptionValue, ProviderStatus,
};
use cgear_provider_pi::{
    JsonlFramer, CGEAR_MCP_BEARER_TOKEN_ENV, CGEAR_MCP_URL_ENV, CGEAR_RUNTIME_MODE_ENV,
    PI_CGEAR_MCP_EXTENSION_FILENAME, PiAdapterConfig, PiMcpConfig, PiProviderAdapter,
    PiReportedModel, build_pi_rpc_launch, materialize_mcp_extension, parse_available_models,
    probe_status, resolve_pi_model_slug, supported_thinking_levels,
};
use serde_json::json;
use tokio::sync::mpsc;

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_fake_pi_script(dir: &Path) -> PathBuf {
    let script_path = dir.join("fake-pi");
    let script = r#"#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.2.3\n");
  process.exit(0);
}

let model = { provider: "openai", id: "gpt-4o" };
let thinkingLevel = "medium";
let buffer = "";
let pendingPromptForAbort = false;
let activeToolId = null;
const fs = require("fs");
const logPath = process.env.FAKE_PI_LOG;
function logRecord(obj) {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify(obj) + "\n");
}
logRecord({
  type: "env",
  extraMcpServers: process.env.CGEAR_EXTRA_MCP_SERVERS ?? null,
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function handleRecord(msg) {
  const { id, type } = msg;
  if (type === "get_state") {
    send({
      id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "pi-sess-1",
        sessionFile: "/tmp/pi-sess-1.jsonl",
        model,
        thinkingLevel,
      },
    });
    return;
  }
  if (type === "get_available_models") {
    send({
      id,
      type: "response",
      command: "get_available_models",
      success: true,
      data: {
        models: [
          {
            provider: "magpie/office",
            id: "codex/gpt-6.2",
            name: "GPT 6.2",
            reasoning: true,
            thinkingLevelMap: { xhigh: "xhigh" },
            contextWindow: 200000,
          },
          {
            provider: "openai",
            id: "gpt-4o",
            name: "GPT 4o",
            reasoning: false,
          },
        ],
      },
    });
    return;
  }
  if (type === "set_model") {
    model = { provider: msg.provider, id: msg.modelId };
    send({
      id,
      type: "response",
      command: "set_model",
      success: true,
      data: model,
    });
    return;
  }
  if (type === "set_thinking_level") {
    thinkingLevel = msg.level;
    send({
      id,
      type: "response",
      command: "set_thinking_level",
      success: true,
      data: { level: thinkingLevel },
    });
    return;
  }
  if (type === "clear_queue") {
    send({
      id,
      type: "response",
      command: "clear_queue",
      success: true,
      data: { steering: [], followUp: [] },
    });
    return;
  }
  if (type === "abort") {
    send({
      id,
      type: "response",
      command: "abort",
      success: true,
      data: {},
    });
    if (pendingPromptForAbort) {
      pendingPromptForAbort = false;
      send({ type: "agent_end", aborted: true });
      activeToolId = null;
    }
    return;
  }
  if (type === "steer" || type === "follow_up") {
    send({ id, type: "response", command: type, success: true, data: {} });
    return;
  }
  if (type === "extension_ui_response") {
    const confirmed = msg.confirmed === true;
    send({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: confirmed ? "approved" : "declined",
      },
    });
    send({ type: "agent_end" });
    return;
  }
  if (type === "prompt") {
    logRecord(msg);
    send({ id, type: "response", command: "prompt", success: true, data: {} });
    const text = String(msg.message ?? "");
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_start", message: { role: "assistant" } });

    if (text.startsWith("ATTACHMENTS")) {
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "attachments-ok" },
      });
      send({ type: "agent_end" });
      return;
    }

    if (text === "MULTI_STEP_CONTEXT_USAGE") {
      send({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          usage: { input: 50000, output: 10000, cacheRead: 0, cacheWrite: 0, totalTokens: 60000 },
        },
      });
      send({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: { input: 60000, output: 10000, cacheRead: 0, cacheWrite: 0, totalTokens: 70000 },
        },
      });
      send({ type: "agent_end" });
      return;
    }

    if (text === "TOKEN_USAGE") {
      send({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 155 },
        },
      });
      send({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0, totalTokens: 15 },
        },
      });
      send({ type: "agent_end" });
      return;
    }

    if (text === "STREAM_WITH_TOOL") {
      send({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan..." },
      });
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "hello\u2028" },
      });
      send({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 1,
          delta: `world:${model.provider}|${model.id}|${thinkingLevel}`,
        },
      });
      send({
        type: "tool_execution_start",
        toolCallId: "tc-1",
        toolName: "bash",
        args: { command: "echo ok" },
      });
      send({
        type: "tool_execution_update",
        toolCallId: "tc-1",
        partialResult: { content: [{ type: "text", text: "running" }] },
      });
      send({
        type: "tool_execution_end",
        toolCallId: "tc-1",
        isError: false,
        result: { content: [{ type: "text", text: "ok\n" }], details: { exitCode: 0 } },
      });
      send({ type: "agent_end" });
      return;
    }

    if (text === "ASK_APPROVAL") {
      send({
        type: "extension_ui_request",
        id: "ui-req-1",
        method: "confirm",
        title: "Allow bash?",
        message: "{\"command\":\"ls\"}",
      });
      return;
    }

    if (text === "HANG_WITH_OPEN_TOOL") {
      pendingPromptForAbort = true;
      activeToolId = "tc-open";
      send({
        type: "tool_execution_start",
        toolCallId: activeToolId,
        toolName: "bash",
        args: { command: "sleep 60" },
      });
      return;
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    let line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length === 0) continue;
    handleRecord(JSON.parse(line));
  }
});
"#;
    fs::write(&script_path, script).expect("write fake pi script");
    let mut perms = fs::metadata(&script_path).expect("stat").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).expect("chmod");
    script_path
}

async fn recv_event(rx: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> ProviderEvent {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timed out waiting for ProviderEvent")
        .expect("event channel closed unexpectedly")
}

#[test]
fn jsonl_framer_preserves_unicode_separators_and_strips_cr() {
    let mut framer = JsonlFramer::new(1024);
    let payload = "{\"text\":\"a\u{2028}b\u{2029}c\"}\r\n{\"id\":\"1\",\"type\":\"ok\"}\n";
    let batch = framer.push(payload.as_bytes());
    assert!(batch.dropped.is_empty());
    assert_eq!(batch.lines.len(), 2);
    assert_eq!(batch.lines[0], "{\"text\":\"a\u{2028}b\u{2029}c\"}");
    assert_eq!(batch.lines[1], "{\"id\":\"1\",\"type\":\"ok\"}");
}

#[test]
fn jsonl_framer_drops_oversized_record_and_extracts_response_id() {
    let mut framer = JsonlFramer::new(64);
    let line = format!("{{\"id\":\"cgear-7\",\"type\":\"response\",\"blob\":\"{}\"}}\n", "x".repeat(128));
    let batch = framer.push(line.as_bytes());
    assert!(batch.lines.is_empty());
    assert_eq!(batch.dropped.len(), 1);
    assert_eq!(batch.dropped[0].response_id(), Some("cgear-7"));
}

#[test]
fn resolve_pi_model_slug_handles_slashes_in_provider_and_model() {
    let raw = json!({
        "models": [
            {
                "provider": "magpie/office",
                "id": "codex/gpt-6.2",
                "name": "GPT 6.2",
                "reasoning": true,
                "thinkingLevelMap": { "xhigh": "xhigh" }
            }
        ]
    });
    let reported: Vec<PiReportedModel> = parse_available_models(&raw).expect("parse models");
    let resolved =
        resolve_pi_model_slug("magpie/office/codex/gpt-6.2", &reported).expect("resolve");
    assert_eq!(resolved.provider, "magpie/office");
    assert_eq!(resolved.model_id, "codex/gpt-6.2");

    let levels = supported_thinking_levels(&reported[0]);
    assert!(levels.contains(&"xhigh"));
    assert!(!levels.contains(&"max"));

    // Fallback splits on the first slash when not in catalog.
    let fallback = resolve_pi_model_slug("anthropic/claude/sonnet", &[]).expect("fallback");
    assert_eq!(fallback.provider, "anthropic");
    assert_eq!(fallback.model_id, "claude/sonnet");
}

#[tokio::test]
async fn probe_status_and_extension_materialization() {
    let dir = TempDir::new("cgear-pi-probe");
    let fake_pi = write_fake_pi_script(dir.path());
    let status = probe_status(fake_pi.to_str().unwrap(), &BTreeMap::new()).await;
    assert_eq!(status, ProviderStatus::Ready);

    let ext_cache = dir.path().join("ext-cache");
    let ext_path = materialize_mcp_extension(&ext_cache)
        .await
        .expect("materialize extension");
    assert_eq!(ext_path.file_name().unwrap(), PI_CGEAR_MCP_EXTENSION_FILENAME);
    let content = fs::read_to_string(&ext_path).expect("read extension");
    assert!(content.contains("CGEAR_MCP_URL"));
    assert!(content.contains("CGEAR_MCP_BEARER_TOKEN"));
    assert!(content.contains("CGEAR_RUNTIME_MODE"));
    assert!(content.contains("CGEAR_EXTRA_MCP_SERVERS"));
    assert!(content.contains("pi.registerTool"));

    let mcp = PiMcpConfig {
        url: "http://127.0.0.1:9999/mcp".to_owned(),
        bearer_token: "Bearer secret-tok".to_owned(),
    };
    let launch = build_pi_rpc_launch(
        &[],
        &BTreeMap::new(),
        Some("/tmp/s1.jsonl"),
        Some(&ext_path),
        Some(&mcp),
        RuntimeMode::AutoAcceptEdits,
    );
    assert!(launch.args.contains(&"--mode".to_owned()));
    assert!(launch.args.contains(&"rpc".to_owned()));
    assert!(launch.args.contains(&"--session".to_owned()));
    assert!(launch.args.contains(&"--extension".to_owned()));
    assert_eq!(
        launch.env.get(CGEAR_MCP_URL_ENV).map(String::as_str),
        Some("http://127.0.0.1:9999/mcp")
    );
    assert_eq!(
        launch.env.get(CGEAR_MCP_BEARER_TOKEN_ENV).map(String::as_str),
        Some("secret-tok")
    );
    assert_eq!(
        launch.env.get(CGEAR_RUNTIME_MODE_ENV).map(String::as_str),
        Some("auto-accept-edits")
    );
}

#[tokio::test]
async fn adapter_streams_text_tools_and_settles() {
    let dir = TempDir::new("cgear-pi-stream");
    let fake_pi = write_fake_pi_script(dir.path());
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-test"))
            .with_binary_path(fake_pi.to_str().unwrap())
            .with_extension_cache_dir(dir.path().join("ext")),
    );

    let models = adapter.list_models().await.expect("list models");
    assert!(models.iter().any(|m| m.id == "magpie/office/codex/gpt-6.2"));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::new("sess-1");
    let thread_id = ThreadId::new("thread-1");
    let run_id = RunId::new("run-1");

    let native_id = adapter
        .open_or_resume_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");
    assert_eq!(native_id.native_thread_id, "/tmp/pi-sess-1.jsonl");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-test"),
                model: "magpie/office/codex/gpt-6.2".to_owned(),
                options: vec![ProviderOptionSelection {
                    id: "thinking".to_owned(),
                    value: ProviderOptionValue::String("xhigh".to_owned()),
                }],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: None,
                max_runtime_mode: None,
                env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
            },
            message: ProviderTurnMessage {
                text: "STREAM_WITH_TOOL".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    let mut saw_text = String::new();
    let mut saw_reasoning = String::new();
    let mut saw_tool_start = false;
    let mut saw_tool_end = false;
    let mut saw_settled = false;

    while !saw_settled {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { delta, .. } => saw_text.push_str(&delta),
            ProviderEvent::ReasoningDelta { delta, .. } => saw_reasoning.push_str(&delta),
            ProviderEvent::ToolCallStarted {
                tool_name,
                native_item_id,
                ..
            } => {
                assert_eq!(tool_name, "bash");
                assert_eq!(native_item_id.as_deref(), Some("tc-1"));
                saw_tool_start = true;
            }
            ProviderEvent::ToolCallCompleted {
                status, exit_code, ..
            } => {
                assert_eq!(status, ToolCallStatus::Completed);
                assert_eq!(exit_code, Some(0));
                saw_tool_end = true;
            }
            ProviderEvent::TurnSettled { .. } => saw_settled = true,
            _ => {}
        }
    }

    assert_eq!(saw_reasoning, "plan...");
    assert_eq!(saw_text, "hello\u{2028}world:magpie/office|codex/gpt-6.2|xhigh");
    assert!(saw_tool_start);
    assert!(saw_tool_end);

    adapter.close_session(&session_id).await.expect("close session");
}

#[tokio::test]
async fn adapter_passes_attachments_to_prompt_payload() {
    let dir = TempDir::new("cgear-pi-attachments");
    let fake_pi = write_fake_pi_script(dir.path());
    let log_path = dir.path().join("prompt.log");
    let mut env = BTreeMap::new();
    env.insert(
        "FAKE_PI_LOG".to_owned(),
        log_path.to_string_lossy().into_owned(),
    );
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-test"))
            .with_binary_path(fake_pi.to_str().unwrap())
            .with_extension_cache_dir(dir.path().join("ext"))
            .with_env(env),
    );

    let image_path = dir.path().join("from-disk.png");
    fs::write(&image_path, b"hello").expect("write image");
    let image_path = fs::canonicalize(&image_path)
        .expect("canonical image")
        .to_string_lossy()
        .into_owned();
    let notes_path = dir.path().join("notes.txt");
    fs::write(&notes_path, b"notes").expect("write notes");
    let notes_path = fs::canonicalize(&notes_path)
        .expect("canonical notes")
        .to_string_lossy()
        .into_owned();

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::new("sess-attachments");
    let thread_id = ThreadId::new("thread-attachments");
    let run_id = RunId::new("run-attachments");

    adapter
        .open_or_resume_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: None,
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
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
            session_id: session_id.clone(),
            thread_id,
            run_id,
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-test"),
                model: "default".to_owned(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: None,
                max_runtime_mode: None,
                env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
            },
            message: ProviderTurnMessage {
                text: "ATTACHMENTS".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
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
                    name: "from-disk.png".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data_base64: None,
                    file_path: Some(image_path),
                    size_bytes: Some(5),
                },
                ChatAttachment {
                    id: "att-note".to_owned(),
                    name: "notes.txt".to_owned(),
                    mime_type: "text/plain".to_owned(),
                    data_base64: None,
                    file_path: Some(notes_path.clone()),
                    size_bytes: Some(5),
                },
            ],
        })
        .await
        .expect("start turn");

    loop {
        if let ProviderEvent::TurnSettled { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    let log = fs::read_to_string(&log_path).expect("read prompt log");
    let prompt = log
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|record| record.get("type") == Some(&json!("prompt")))
        .expect("prompt record");
    assert_eq!(
        prompt.get("message"),
        Some(&json!(format!(
            "ATTACHMENTS\n\n[Attached file: notes.txt ({notes_path})]"
        )))
    );
    assert_eq!(
        prompt.get("images"),
        Some(&json!([
            { "type": "image", "data": "AQID", "mimeType": "image/png" },
            { "type": "image", "data": "aGVsbG8=", "mimeType": "image/png" },
        ]))
    );

    adapter.close_session(&session_id).await.expect("close session");
}

#[tokio::test]
async fn rejects_unhydrated_inline_doc_missing_and_oversized_attachments() {
    let dir = TempDir::new("cgear-pi-att-reject");
    let fake_pi = write_fake_pi_script(dir.path());
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-test"))
            .with_binary_path(fake_pi.to_str().unwrap())
            .with_extension_cache_dir(dir.path().join("ext")),
    );

    let oversized_path = dir.path().join("huge.png");
    let file = fs::File::create(&oversized_path).expect("create huge");
    file.set_len(10 * 1024 * 1024 + 1).expect("set_len huge");

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::new("sess-att-reject");
    let thread_id = ThreadId::new("thread-att-reject");

    adapter
        .open_or_resume_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: None,
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    let cases = vec![
        (
            "unhydrated pdf",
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
            "missing path",
            ChatAttachment {
                id: "att-ghost".to_owned(),
                name: "ghost.txt".to_owned(),
                mime_type: "text/plain".to_owned(),
                data_base64: None,
                file_path: Some(dir.path().join("nope.txt").to_string_lossy().into_owned()),
                size_bytes: None,
            },
        ),
        (
            "oversized image",
            ChatAttachment {
                id: "att-huge".to_owned(),
                name: "huge.png".to_owned(),
                mime_type: "image/png".to_owned(),
                data_base64: None,
                file_path: Some(oversized_path.to_string_lossy().into_owned()),
                size_bytes: Some(10 * 1024 * 1024 + 1),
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
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: None,
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
                message: ProviderTurnMessage {
                    text: "check".to_owned(),
                    sender_thread_id: None,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                },
                attachments: vec![attachment],
            })
            .await
            .expect_err(&format!("{label} must fail"));
        assert!(
            matches!(err, ProviderAdapterError::TurnStartFailed(_)),
            "expected TurnStartFailed for {label}, got {err:?}"
        );
    }

    // Session must remain usable after rejected turns.
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-test"),
                model: "default".to_owned(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: None,
                max_runtime_mode: None,
                env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
            },
            message: ProviderTurnMessage {
                text: "ATTACHMENTS".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("follow-up turn after rejections");

    loop {
        if let ProviderEvent::TurnSettled { .. } = recv_event(&mut rx).await {
            break;
        }
    }

    adapter.close_session(&session_id).await.expect("close session");
}

#[tokio::test]
async fn adapter_injects_extra_mcp_env_and_emits_token_usage() {
    let dir = TempDir::new("cgear-pi-extra-mcp-usage");
    let fake_pi = write_fake_pi_script(dir.path());
    let log_path = dir.path().join("events.log");
    let mut env = BTreeMap::new();
    env.insert(
        "FAKE_PI_LOG".to_owned(),
        log_path.to_string_lossy().into_owned(),
    );
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-test"))
            .with_binary_path(fake_pi.to_str().unwrap())
            .with_extension_cache_dir(dir.path().join("ext"))
            .with_env(env),
    );
    let now = IsoDateTime::now();
    let extra_mcp_servers = vec![
        McpServerConfig {
            id: "http".to_owned(),
            name: "custom-http".to_owned(),
            transport: McpTransport::Http {
                url: "http://127.0.0.1:6789/mcp".to_owned(),
                headers: BTreeMap::from([("X-Key".to_owned(), "val-1".to_owned())]),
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
                env: BTreeMap::new(),
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
        McpServerConfig {
            id: "disabled".to_owned(),
            name: "disabled-http".to_owned(),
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
    let session_id = SessionId::new("sess-extra-mcp");
    let thread_id = ThreadId::new("thread-extra-mcp");
    let run_id = RunId::new("run-extra-mcp");

    adapter
        .open_or_resume_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
                native_thread_id: None,
                extra_mcp_servers,
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    let log = fs::read_to_string(&log_path).expect("read event log");
    let env_record = log
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|record| record.get("type") == Some(&json!("env")))
        .next_back()
        .expect("env log record");
    let raw_extra = env_record
        .get("extraMcpServers")
        .and_then(|value| value.as_str())
        .expect("expected CGEAR_EXTRA_MCP_SERVERS env");
    let parsed_extra: serde_json::Value = serde_json::from_str(raw_extra).expect("valid JSON env");
    assert_eq!(
        parsed_extra,
        json!([{
            "name": "custom-http",
            "url": "http://127.0.0.1:6789/mcp",
            "headers": { "X-Key": "val-1" },
        }])
    );

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id,
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-test"),
                model: "default".to_owned(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                cwd: None,
                max_runtime_mode: None,
                env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
            },
            message: ProviderTurnMessage {
                text: "TOKEN_USAGE".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    let mut last_usage_updated = None;
    let usage = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::UsageUpdated { usage, .. } => {
                last_usage_updated = Some(usage);
            }
            ProviderEvent::TurnSettled { usage, .. } => break usage,
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    };
    assert_eq!(
        last_usage_updated.expect("expected Pi UsageUpdated event").context_tokens,
        Some(15)
    );
    assert!(adapter.capabilities().structured_usage);
    assert!(!adapter.capabilities().rate_limits);
    assert!(!adapter.capabilities().session_activity);
    assert!(!adapter.capabilities().subagent_events);
    assert!(!adapter.capabilities().native_fork_at_turn);
    assert!(!adapter.capabilities().turns.steering_applied_ack);
    assert_eq!(
        usage,
        Some(TokenUsage {
            input_tokens: 110,
            output_tokens: 22,
            cache_read_tokens: 33,
            cache_write_tokens: 5,
            total_tokens: 170,
            context_tokens: Some(15),
        })
    );

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::new("run-usage-multistep"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-test"),
                model: "default".to_owned(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                cwd: None,
                max_runtime_mode: None,
                env: BTreeMap::new(),
                lead_gating: None,
                isolate_external_mcp: false,
            },
            message: ProviderTurnMessage {
                text: "MULTI_STEP_CONTEXT_USAGE".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start multi-step turn");

    let multi_usage = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnSettled { usage, .. } => break usage,
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    };
    assert_eq!(
        multi_usage,
        Some(TokenUsage {
            input_tokens: 110_000,
            output_tokens: 20_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 130_000,
            context_tokens: Some(70_000),
        })
    );

    adapter.close_session(&session_id).await.expect("close session");
}

#[tokio::test]
async fn adapter_forwards_extension_ui_request_and_response() {
    let dir = TempDir::new("cgear-pi-ui");
    let fake_pi = write_fake_pi_script(dir.path());
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-test"))
            .with_binary_path(fake_pi.to_str().unwrap())
            .with_extension_cache_dir(dir.path().join("ext")),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::new("sess-ui");
    let thread_id = ThreadId::new("thread-ui");
    let run_id = RunId::new("run-ui");

    adapter
        .open_or_resume_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: None,
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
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
            session_id: session_id.clone(),
            thread_id,
            run_id,
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-test"),
                model: "default".to_owned(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: None,
                max_runtime_mode: None,
                env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
            },
            message: ProviderTurnMessage {
                text: "ASK_APPROVAL".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    let (request_id, native_request_id) = loop {
        if let ProviderEvent::RuntimeRequestOpened {
            request_id,
            native_request_id,
            kind,
            tool_name,
            ..
        } = recv_event(&mut rx).await
        {
            assert_eq!(kind, RuntimeRequestKind::Command);
            assert_eq!(tool_name.as_deref(), Some("bash"));
            assert_eq!(native_request_id.as_deref(), Some("ui-req-1"));
            break (request_id, native_request_id);
        }
    };

    adapter
        .respond_request(ProviderRespondRequestInput {
            session_id: session_id.clone(),
            request_id,
            native_request_id,
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
        })
        .await
        .expect("respond request");

    let mut saw_text = String::new();
    let mut saw_settled = false;
    while !saw_settled {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { delta, .. } => saw_text.push_str(&delta),
            ProviderEvent::TurnSettled { .. } => saw_settled = true,
            _ => {}
        }
    }
    assert_eq!(saw_text, "approved");

    adapter.close_session(&session_id).await.expect("close session");
}

#[tokio::test]
async fn adapter_stop_turn_aborts_and_settles_open_tools() {
    let dir = TempDir::new("cgear-pi-abort");
    let fake_pi = write_fake_pi_script(dir.path());
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-test"))
            .with_binary_path(fake_pi.to_str().unwrap())
            .with_extension_cache_dir(dir.path().join("ext")),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session_id = SessionId::new("sess-abort");
    let thread_id = ThreadId::new("thread-abort");
    let run_id = RunId::new("run-abort");

    adapter
        .open_or_resume_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: None,
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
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
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-test"),
                model: "default".to_owned(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: None,
                max_runtime_mode: None,
                env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
            },
            message: ProviderTurnMessage {
                text: "HANG_WITH_OPEN_TOOL".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    loop {
        if let ProviderEvent::ToolCallStarted {
            native_item_id, ..
        } = recv_event(&mut rx).await
        {
            assert_eq!(native_item_id.as_deref(), Some("tc-open"));
            break;
        }
    }

    adapter
        .stop_turn(ProviderInterruptTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id,
        })
        .await
        .expect("stop turn");

    let mut tool_cancelled_before_settle = false;
    let mut saw_settled = false;
    while !saw_settled {
        match recv_event(&mut rx).await {
            ProviderEvent::ToolCallCompleted { status, .. } => {
                assert_eq!(status, ToolCallStatus::Cancelled);
                tool_cancelled_before_settle = true;
            }
            ProviderEvent::TurnSettled { summary, .. } => {
                assert!(tool_cancelled_before_settle, "open tool must settle before TurnSettled");
                assert_eq!(summary.as_deref(), Some("Interrupted"));
                saw_settled = true;
            }
            _ => {}
        }
    }

    adapter.close_session(&session_id).await.expect("close session");
}

#[tokio::test]
async fn open_session_injects_developer_instructions_env_and_extension_hook() {
    let dir = TempDir::new("pi-dev-inst");
    let env_log = dir.path().join("env.json");
    let fake_pi = dir.path().join("fake-pi-dev-inst");
    let script = format!(
        r#"#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync({log:?}, JSON.stringify({{
  argv: process.argv.slice(2),
  devInst: process.env.CGEAR_DEVELOPER_INSTRUCTIONS ?? null,
}}));
const rl = readline.createInterface({{ input: process.stdin }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {{
    process.stdout.write(JSON.stringify({{
      type: 'response',
      id: msg.id,
      command: 'get_state',
      success: true,
      data: {{ sessionId: 'pi-dev-inst', sessionFile: '/tmp/pi-dev-inst.jsonl' }},
    }}) + '\n');
  }}
}});
"#,
        log = env_log.to_string_lossy()
    );
    fs::write(&fake_pi, script).expect("write fake pi");
    let mut perms = fs::metadata(&fake_pi).expect("meta").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&fake_pi, perms).expect("chmod");

    let ext_dir = dir.path().join("ext");
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-test"))
            .with_binary_path(fake_pi.to_str().unwrap())
            .with_extension_cache_dir(&ext_dir),
    );

    let (tx, _rx) = mpsc::unbounded_channel();
    let session_id = SessionId::new("sess-dev-inst");
    let instructions = "<cgear_instructions>\npi developer rule\n</cgear_instructions>";
    adapter
        .open_or_resume_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: ThreadId::new("thread-dev-inst"),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-test"),
                    model: "default".to_owned(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
                },
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: Some(instructions.to_owned()),
            },
            tx,
        )
        .await
        .expect("open session");

    let logged: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&env_log).expect("read env log"))
            .expect("parse env log");
    assert_eq!(logged["devInst"], instructions);
    let argv: Vec<String> = serde_json::from_value(logged["argv"].clone()).expect("argv");
    assert!(
        argv.windows(2).any(|w| w[0] == "--extension"),
        "expected --extension to be forced when developer_instructions is set, got {argv:?}"
    );
    let ext_src = fs::read_to_string(ext_dir.join(PI_CGEAR_MCP_EXTENSION_FILENAME))
        .expect("read materialized extension");
    assert!(ext_src.contains("CGEAR_DEVELOPER_INSTRUCTIONS"));
    assert!(ext_src.contains("before_agent_start"));
    assert!(ext_src.contains("systemPrompt"));

    // Confirm launch builder clears leaked CGEAR_DEVELOPER_INSTRUCTIONS when not passed.
    let mut base = BTreeMap::new();
    base.insert(
        cgear_provider_pi::CGEAR_DEVELOPER_INSTRUCTIONS_ENV.to_owned(),
        "stale".to_owned(),
    );
    let cleaned = cgear_provider_pi::build_pi_rpc_launch(
        &[],
        &base,
        None,
        None,
        None,
        RuntimeMode::FullAccess,
    );
    assert!(!cleaned.env.contains_key(cgear_provider_pi::CGEAR_DEVELOPER_INSTRUCTIONS_ENV));

    adapter.close_session(&session_id).await.expect("close session");
}
