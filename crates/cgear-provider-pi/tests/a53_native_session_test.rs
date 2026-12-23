use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use cgear_contracts::adapter::{
    ProviderAdapter, ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderRuntimePolicy,
    ProviderStartTurnInput, ProviderTurnMessage,
};
use cgear_contracts::ids::{ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{
    Actor, ApprovalDecision, ChatAttachment, CreationSource, RuntimeRequestKind, ToolCallStatus,
};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::{ModelSelection, ProviderOptionSelection, ProviderOptionValue};
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter};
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

fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let script_path = dir.join(name);
    fs::write(&script_path, body).expect("write fake pi script");
    let mut perms = fs::metadata(&script_path).expect("stat").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).expect("chmod");
    script_path
}

fn open_input(
    session_id: SessionId,
    thread_id: ThreadId,
    cwd: Option<String>,
    native_thread_id: Option<String>,
) -> ProviderOpenSessionInput {
    ProviderOpenSessionInput {
        session_id,
        thread_id,
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("pi-a53"),
            model: "default".to_owned(),
            options: vec![],
        },
        runtime_policy: ProviderRuntimePolicy {
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            cwd,
            max_runtime_mode: None,
            env: BTreeMap::new(),
        },
        native_thread_id,
        extra_mcp_servers: Vec::new(),
        developer_instructions: None,
    }
}

fn start_input(
    session_id: SessionId,
    thread_id: ThreadId,
    run_id: RunId,
    text: &str,
    model: &str,
    thinking: Option<&str>,
    attachments: Vec<ChatAttachment>,
) -> ProviderStartTurnInput {
    let options = thinking
        .map(|level| {
            vec![ProviderOptionSelection {
                id: "thinking".to_owned(),
                value: ProviderOptionValue::String(level.to_owned()),
            }]
        })
        .unwrap_or_default();
    ProviderStartTurnInput {
        session_id,
        thread_id,
        run_id,
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("pi-a53"),
            model: model.to_owned(),
            options,
        },
        runtime_policy: ProviderRuntimePolicy {
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            cwd: None,
            max_runtime_mode: None,
            env: BTreeMap::new(),
        },
        message: ProviderTurnMessage {
            text: text.to_owned(),
            sender_thread_id: None,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
        },
        attachments,
    }
}

async fn recv_event(rx: &mut mpsc::UnboundedReceiver<ProviderEvent>) -> ProviderEvent {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timed out waiting for ProviderEvent")
        .expect("event channel closed unexpectedly")
}

async fn drain_events(
    rx: &mut mpsc::UnboundedReceiver<ProviderEvent>,
    quiet_ms: u64,
) -> Vec<ProviderEvent> {
    let mut out = Vec::new();
    while let Ok(Some(ev)) =
        tokio::time::timeout(Duration::from_millis(quiet_ms), rx.recv()).await
    {
        out.push(ev);
    }
    out
}

fn make_adapter(dir: &Path, binary: &Path, env: BTreeMap<String, String>) -> PiProviderAdapter {
    PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-a53"))
            .with_binary_path(binary.to_string_lossy().into_owned())
            .with_extension_cache_dir(dir.join("ext"))
            .with_request_timeout(Duration::from_secs(3))
            .with_env(env),
    )
}

#[tokio::test]
async fn open_session_resolves_relative_session_file_and_accepts_matching_symlink_resume() {
    let dir = TempDir::new("a53-relative-symlink");
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(workspace.join(".pi/sessions")).expect("mkdir sessions");
    let real_session = workspace.join(".pi/sessions/sess-1.jsonl");
    fs::write(&real_session, "{\"type\":\"session\"}\n").expect("write session file");
    let link_session = dir.path().join("sess-link.jsonl");
    symlink(&real_session, &link_session).expect("symlink session");

    let fake_pi = write_script(
        dir.path(),
        "fake-pi-open",
        r#"#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (process.env.FAKE_PI_LOG) {
  fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ args }) + "\n");
}
const sessionIdx = args.indexOf("--session");
const requested = sessionIdx >= 0 ? args[sessionIdx + 1] : null;
const mode = process.env.FAKE_OPEN_MODE || "relative";
let buffer = "";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      const sessionFile = mode === "relative"
        ? "./.pi/sessions/../sessions/sess-1.jsonl"
        : (requested || ".pi/sessions/sess-1.jsonl");
      send({
        id: msg.id,
        type: "response",
        command: "get_state",
        success: true,
        data: { sessionId: "display-uuid-1", sessionFile },
      });
    }
  }
});
"#,
    );

    let log_path = dir.path().join("args.log");
    let mut env = BTreeMap::new();
    env.insert("FAKE_PI_LOG".to_owned(), log_path.to_string_lossy().into_owned());
    let adapter = make_adapter(dir.path(), &fake_pi, env);
    let cwd = Some(workspace.to_string_lossy().into_owned());

    let (tx1, _rx1) = mpsc::unbounded_channel();
    let sid1 = SessionId::new("sess-rel");
    let returned = adapter
        .open_session(
            open_input(sid1.clone(), ThreadId::new("t-rel"), cwd.clone(), None),
            tx1,
        )
        .await
        .expect("open relative session");
    let expected = fs::canonicalize(&real_session)
        .expect("canonical")
        .to_string_lossy()
        .into_owned();
    assert_eq!(returned, expected);
    adapter.close_session(&sid1).await.expect("close sid1");

    // Resume via symlink pointing to the same real session file.
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let sid2 = SessionId::new("sess-link");
    let resumed = adapter
        .open_session(
            open_input(
                sid2.clone(),
                ThreadId::new("t-link"),
                cwd,
                Some(link_session.to_string_lossy().into_owned()),
            ),
            tx2,
        )
        .await
        .expect("resume via symlink");
    assert_eq!(resumed, expected);
    adapter.close_session(&sid2).await.expect("close sid2");

    // Confirm second spawn passed the symlink path via --session.
    let log = fs::read_to_string(&log_path).expect("read log");
    let launches: Vec<serde_json::Value> = log
        .lines()
        .map(|l| serde_json::from_str(l).expect("parse log line"))
        .collect();
    assert_eq!(launches.len(), 2);
    let args2 = launches[1]["args"].as_array().expect("args array");
    let session_pos = args2
        .iter()
        .position(|v| v == "--session")
        .expect("--session flag");
    assert_eq!(
        args2[session_pos + 1].as_str(),
        Some(link_session.to_string_lossy().as_ref())
    );
}

#[tokio::test]
async fn open_session_rejects_missing_session_file_errors_mismatch_and_duplicates() {
    let dir = TempDir::new("a53-open-errors");
    let fake_pi = write_script(
        dir.path(),
        "fake-pi-errors",
        r#"#!/usr/bin/env node
const mode = process.env.FAKE_ERR_MODE || "ok";
if (mode === "crash") {
  process.exit(42);
}
let buffer = "";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      if (mode === "display-only") {
        send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "uuid-only" } });
      } else if (mode === "blank-file") {
        send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionFile: "   " } });
      } else if (mode === "rpc-error") {
        send({ id: msg.id, type: "response", command: "get_state", success: false, error: "Session file not found: /missing.jsonl" });
      } else if (mode === "mismatch") {
        send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionFile: "/tmp/fresh-other.jsonl" } });
      } else {
        send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionFile: "/tmp/valid.jsonl" } });
      }
    }
  }
});
"#,
    );

    let session_id = SessionId::new("sess-err");
    let thread_id = ThreadId::new("thread-err");

    // Blank resume handle fails before spawning.
    let adapter_blank = make_adapter(dir.path(), &fake_pi, BTreeMap::new());
    let (tx, _rx) = mpsc::unbounded_channel();
    let err = adapter_blank
        .open_session(
            open_input(session_id.clone(), thread_id.clone(), None, Some("   ".to_owned())),
            tx,
        )
        .await
        .expect_err("blank resume handle must fail");
    assert!(matches!(err, ProviderAdapterError::SessionOpenFailed(_)));
    assert!(err.to_string().contains("empty or invalid"), "got: {err}");

    let cases = [
        ("display-only", None, "display sessionId"),
        ("blank-file", None, "no persisted sessionFile"),
        ("rpc-error", Some("/missing.jsonl"), "Session file not found"),
        ("crash", None, "exited with code 42"),
        ("mismatch", Some("/tmp/requested.jsonl"), "resumed session mismatch"),
    ];
    for (mode, resume, needle) in cases {
        let mut env = BTreeMap::new();
        env.insert("FAKE_ERR_MODE".to_owned(), mode.to_owned());
        let adapter = make_adapter(dir.path(), &fake_pi, env);
        let (tx, _rx) = mpsc::unbounded_channel();
        let err = adapter
            .open_session(
                open_input(
                    session_id.clone(),
                    thread_id.clone(),
                    None,
                    resume.map(ToOwned::to_owned),
                ),
                tx,
            )
            .await
            .expect_err(&format!("mode={mode}: must fail"));
        assert!(
            matches!(err, ProviderAdapterError::SessionOpenFailed(_)),
            "mode={mode}: got {err:?}"
        );
        assert!(
            err.to_string().contains(needle),
            "mode={mode}: expected '{needle}' in '{err}'"
        );
    }

    // Valid open succeeds, and duplicate open with the same session_id is rejected without clobbering.
    let adapter_ok = make_adapter(dir.path(), &fake_pi, BTreeMap::new());
    let (tx1, _rx1) = mpsc::unbounded_channel();
    let native = adapter_ok
        .open_session(open_input(session_id.clone(), thread_id.clone(), None, None), tx1)
        .await
        .expect("valid open");
    assert_eq!(native, "/tmp/valid.jsonl");

    let (tx2, _rx2) = mpsc::unbounded_channel();
    let dup_err = adapter_ok
        .open_session(open_input(session_id.clone(), thread_id, None, None), tx2)
        .await
        .expect_err("duplicate open must fail");
    assert!(matches!(dup_err, ProviderAdapterError::SessionOpenFailed(_)));
    assert!(dup_err.to_string().contains("already open"));

    adapter_ok.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn will_retry_defers_settlement_and_late_agent_settled_and_tools_cannot_corrupt_next_turn() {
    let dir = TempDir::new("a53-late-events");
    let fake_pi = write_script(
        dir.path(),
        "fake-pi-late",
        r#"#!/usr/bin/env node
let buffer = "";
let emittedLateForTurn2 = false;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionFile: "/tmp/late.jsonl" } });
      continue;
    }
    if (msg.type === "prompt") {
      if (msg.message === "TURN_1_RETRY") {
        send({ id: msg.id, type: "response", command: "prompt", success: true, data: {} });
        send({ type: "agent_start" });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "try1-" } });
        send({ type: "agent_end", willRetry: true });
        send({ type: "auto_retry_start", attempt: 1 });
        send({ type: "auto_retry_end", success: true, attempt: 1 });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "try2" } });
        send({ type: "tool_execution_start", toolCallId: "tc-dup", toolName: "bash", args: { command: "true" } });
        send({ type: "tool_execution_end", toolCallId: "tc-dup", isError: false, result: { details: { exitCode: 0 } } });
        // Duplicate tool_execution_end must be ignored.
        send({ type: "tool_execution_end", toolCallId: "tc-dup", isError: false, result: { details: { exitCode: 0 } } });
        send({ type: "agent_end" });
      } else if (msg.message === "TURN_2") {
        send({ id: msg.id, type: "response", command: "prompt", success: true, data: {} });
        if (!emittedLateForTurn2) {
          emittedLateForTurn2 = true;
          // Late agent_settled and unknown tool_execution_end from Turn 1 arrive BEFORE Turn 2 starts.
          send({ type: "agent_settled" });
          send({ type: "tool_execution_end", toolCallId: "tc-from-turn-1", isError: false });
        }
        send({ type: "agent_start" });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "turn2-ok" } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } });
        send({ type: "tool_execution_start", toolCallId: "tc-abort-err", toolName: "bash", args: { command: "sleep 1" } });
        send({ type: "tool_execution_end", toolCallId: "tc-abort-err", isError: true });
        send({ type: "agent_end", aborted: true });
      } else if (msg.message === "OBJ_ERR") {
        send({ id: msg.id, type: "response", command: "prompt", success: false, error: { message: "context overflow" } });
      }
    }
  }
});
"#,
    );

    let adapter = make_adapter(dir.path(), &fake_pi, BTreeMap::new());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess-late");
    let tid = ThreadId::new("thread-late");
    adapter
        .open_session(open_input(sid.clone(), tid.clone(), None, None), tx)
        .await
        .expect("open session");

    // Turn 1: willRetry defers settlement; duplicate tool end ignored.
    let run1 = RunId::new("run-1");
    adapter
        .start_turn(start_input(sid.clone(), tid.clone(), run1.clone(), "TURN_1_RETRY", "default", None, vec![]))
        .await
        .expect("start turn 1");

    let mut t1_text = String::new();
    let mut t1_tool_ends = 0;
    let mut t1_settled = 0;
    while t1_settled == 0 {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { run_id, delta, .. } if run_id == run1 => t1_text.push_str(&delta),
            ProviderEvent::ToolCallCompleted { run_id, .. } if run_id == run1 => t1_tool_ends += 1,
            ProviderEvent::TurnSettled { run_id, .. } if run_id == run1 => t1_settled += 1,
            other => assert!(!matches!(other, ProviderEvent::TurnFailed { .. }), "unexpected {other:?}"),
        }
    }
    assert_eq!(t1_text, "try1-try2");
    assert_eq!(t1_tool_ends, 1, "duplicate tool_execution_end must not emit twice");
    assert_eq!(t1_settled, 1);

    // Turn 2: late agent_settled and unknown tool_execution_end must not corrupt Turn 2.
    let run2 = RunId::new("run-2");
    adapter
        .start_turn(start_input(sid.clone(), tid.clone(), run2.clone(), "TURN_2", "default", None, vec![]))
        .await
        .expect("start turn 2");

    let mut t2_text = String::new();
    let mut t2_tool_statuses = Vec::new();
    let t2_summary = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { run_id, delta, .. } if run_id == run2 => t2_text.push_str(&delta),
            ProviderEvent::ToolCallCompleted { run_id, status, .. } if run_id == run2 => t2_tool_statuses.push(status),
            ProviderEvent::TurnSettled { run_id, summary, .. } if run_id == run2 => {
                break summary;
            }
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    };
    assert_eq!(t2_text, "turn2-ok");
    assert_eq!(t2_tool_statuses, vec![ToolCallStatus::Cancelled]);
    assert_eq!(t2_summary.as_deref(), Some("Interrupted"));

    // Turn 3: structured JSON error object in prompt response is preserved.
    let run3 = RunId::new("run-3");
    adapter
        .start_turn(start_input(sid.clone(), tid, run3.clone(), "OBJ_ERR", "default", None, vec![]))
        .await
        .expect("start turn 3");
    let failed_msg = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TurnFailed { run_id, message, .. } if run_id == run3 => break message,
            ProviderEvent::TurnSettled { run_id, .. } if run_id == run3 => panic!("expected TurnFailed"),
            _ => {}
        }
    };
    assert!(failed_msg.contains("context overflow"), "got: {failed_msg}");

    adapter.close_session(&sid).await.expect("close");
}

#[tokio::test]
async fn interrupt_handles_unsupported_clear_queue_and_unsupported_abort_cleanly() {
    let dir = TempDir::new("a53-interrupt-unsupported");
    let fake_pi = write_script(
        dir.path(),
        "fake-pi-interrupt",
        r#"#!/usr/bin/env node
const fs = require("fs");
const logPath = process.env.FAKE_PI_LOG;
function log(obj) { if (logPath) fs.appendFileSync(logPath, JSON.stringify(obj) + "\n"); }
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
let buffer = "";
let turn1PromptId = null;
const abortSupported = process.env.FAKE_ABORT_SUPPORTED !== "0";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionFile: "/tmp/int.jsonl" } });
    } else if (msg.type === "clear_queue") {
      send({ id: msg.id, type: "response", command: "clear_queue", success: false, error: "Unknown command: clear_queue" });
    } else if (msg.type === "abort") {
      if (abortSupported) {
        send({ id: msg.id, type: "response", command: "abort", success: true, data: {} });
        send({ type: "agent_end", aborted: true });
      } else {
        send({ id: msg.id, type: "response", command: "abort", success: false, error: "abort unsupported" });
      }
    } else if (msg.type === "extension_ui_response") {
      log({ type: "ui_response", msg });
    } else if (msg.type === "prompt") {
      if (msg.message === "HANG") {
        turn1PromptId = msg.id;
        send({ type: "agent_start" });
        send({ type: "tool_execution_start", toolCallId: "tc-hang", toolName: "bash", args: { command: "sleep 60" } });
        send({ type: "extension_ui_request", id: "ui-hang", method: "confirm", title: "Allow bash?", message: "sleep 60" });
      } else if (msg.message === "AFTER_FAILED_ABORT") {
        // Delayed junk from Turn 1 arrives right after Turn 2 is submitted, before Turn 2 starts.
        if (turn1PromptId) {
          send({ id: turn1PromptId, type: "response", command: "prompt", success: false, error: "late turn 1 prompt err" });
          turn1PromptId = null;
        }
        send({ type: "agent_end", aborted: true });
        send({ type: "agent_settled", aborted: true });
        send({ id: msg.id, type: "response", command: "prompt", success: true, data: {} });
        send({ type: "agent_start" });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "recovered-ok" } });
        send({ type: "agent_end" });
      }
    }
  }
});
"#,
    );

    // Subcase A: clear_queue unsupported, abort supported -> Ok(()), settles Interrupted.
    let mut env_a = BTreeMap::new();
    env_a.insert("FAKE_ABORT_SUPPORTED".to_owned(), "1".to_owned());
    let adapter_a = make_adapter(dir.path(), &fake_pi, env_a);
    let (tx_a, mut rx_a) = mpsc::unbounded_channel();
    let sid_a = SessionId::new("sess-int-a");
    let tid_a = ThreadId::new("thread-int-a");
    let run_a = RunId::new("run-int-a");
    adapter_a
        .open_session(open_input(sid_a.clone(), tid_a.clone(), None, None), tx_a)
        .await
        .expect("open a");
    adapter_a
        .start_turn(start_input(sid_a.clone(), tid_a.clone(), run_a.clone(), "HANG", "default", None, vec![]))
        .await
        .expect("start a");
    loop {
        if matches!(recv_event(&mut rx_a).await, ProviderEvent::RuntimeRequestOpened { .. }) {
            break;
        }
    }
    adapter_a
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid_a.clone(),
            thread_id: tid_a,
            run_id: run_a.clone(),
        })
        .await
        .expect("unsupported clear_queue must not fail interrupt when abort succeeds");
    loop {
        if let ProviderEvent::TurnSettled { run_id, summary, .. } = recv_event(&mut rx_a).await {
            assert_eq!(run_id, run_a);
            assert_eq!(summary.as_deref(), Some("Interrupted"));
            break;
        }
    }
    adapter_a.close_session(&sid_a).await.expect("close a");

    // Subcase B: abort unsupported -> Err(InterruptFailed), settles ONCE, cancels UI request, protects Turn 2.
    let log_b = dir.path().join("int-b.log");
    let mut env_b = BTreeMap::new();
    env_b.insert("FAKE_ABORT_SUPPORTED".to_owned(), "0".to_owned());
    env_b.insert("FAKE_PI_LOG".to_owned(), log_b.to_string_lossy().into_owned());
    let adapter_b = make_adapter(dir.path(), &fake_pi, env_b);
    let (tx_b, mut rx_b) = mpsc::unbounded_channel();
    let sid_b = SessionId::new("sess-int-b");
    let tid_b = ThreadId::new("thread-int-b");
    let run_b1 = RunId::new("run-int-b1");
    adapter_b
        .open_session(open_input(sid_b.clone(), tid_b.clone(), None, None), tx_b)
        .await
        .expect("open b");
    adapter_b
        .start_turn(start_input(sid_b.clone(), tid_b.clone(), run_b1.clone(), "HANG", "default", None, vec![]))
        .await
        .expect("start b1");
    let req_id = loop {
        if let ProviderEvent::RuntimeRequestOpened {
            request_id, kind, ..
        } = recv_event(&mut rx_b).await
        {
            assert_eq!(kind, RuntimeRequestKind::Command);
            break request_id;
        }
    };
    let err = adapter_b
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid_b.clone(),
            thread_id: tid_b.clone(),
            run_id: run_b1.clone(),
        })
        .await
        .expect_err("unsupported abort must return InterruptFailed");
    assert!(matches!(err, ProviderAdapterError::InterruptFailed(_)));
    assert!(err.to_string().contains("abort unsupported"), "got: {err}");

    let mut cancelled_tool = false;
    let mut settled_b1 = 0;
    while settled_b1 == 0 {
        match recv_event(&mut rx_b).await {
            ProviderEvent::ToolCallCompleted { status, .. } => {
                assert_eq!(status, ToolCallStatus::Cancelled);
                cancelled_tool = true;
            }
            ProviderEvent::TurnSettled { run_id, summary, .. } if run_id == run_b1 => {
                assert_eq!(summary.as_deref(), Some("Interrupted"));
                settled_b1 += 1;
            }
            _ => {}
        }
    }
    assert!(cancelled_tool);

    // Late approval reply must be rejected because pending request was drained on settle.
    let resp_err = adapter_b
        .respond_to_request(ProviderRespondRequestInput {
            session_id: sid_b.clone(),
            request_id: req_id,
            native_request_id: Some("ui-hang".to_owned()),
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
        })
        .await
        .expect_err("late response must fail");
    assert!(matches!(resp_err, ProviderAdapterError::RequestResponseFailed(_)));

    // Turn 2 must survive delayed Turn 1 prompt error / agent_end / agent_settled.
    let run_b2 = RunId::new("run-int-b2");
    adapter_b
        .start_turn(start_input(sid_b.clone(), tid_b, run_b2.clone(), "AFTER_FAILED_ABORT", "default", None, vec![]))
        .await
        .expect("start b2");
    let mut b2_text = String::new();
    let mut b2_settled = 0;
    while b2_settled == 0 {
        match recv_event(&mut rx_b).await {
            ProviderEvent::TextDelta { run_id, delta, .. } if run_id == run_b2 => b2_text.push_str(&delta),
            ProviderEvent::TurnSettled { run_id, .. } if run_id == run_b2 => b2_settled += 1,
            ProviderEvent::TurnFailed { message, .. } => panic!("turn 2 must not fail: {message}"),
            _ => {}
        }
    }
    assert_eq!(b2_text, "recovered-ok");

    // Verify Pi received cancelled: true for the pending extension UI request.
    let ui_log = fs::read_to_string(&log_b).expect("read ui log");
    assert!(ui_log.contains("\"id\":\"ui-hang\""));
    assert!(ui_log.contains("\"cancelled\":true"));

    // Verify no duplicate terminal event for run_b1 or run_b2.
    let extra = drain_events(&mut rx_b, 150).await;
    assert!(
        extra.iter().all(|e| !matches!(
            e,
            ProviderEvent::TurnSettled { .. } | ProviderEvent::TurnFailed { .. }
        )),
        "unexpected duplicate terminal events: {extra:?}"
    );

    adapter_b.close_session(&sid_b).await.expect("close b");
}

#[tokio::test]
async fn interrupt_skips_abort_when_turn_finishes_during_clear_queue() {
    let dir = TempDir::new("a53-interrupt-race");
    let log_path = dir.path().join("race.log");
    let fake_pi = write_script(
        dir.path(),
        "fake-pi-race",
        r#"#!/usr/bin/env node
const fs = require("fs");
const logPath = process.env.FAKE_PI_LOG;
function log(obj) { if (logPath) fs.appendFileSync(logPath, JSON.stringify(obj) + "\n"); }
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
let buffer = "";
let deferredClearId = null;
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionFile: "/tmp/race.jsonl" } });
    } else if (msg.type === "clear_queue") {
      deferredClearId = msg.id;
      send({ type: "agent_end" });
      log({ type: "clear_queue_seen" });
    } else if (msg.type === "abort") {
      log({ type: "abort_sent" });
      send({ id: msg.id, type: "response", command: "abort", success: true, data: {} });
    } else if (msg.type === "prompt") {
      send({ id: msg.id, type: "response", command: "prompt", success: true, data: {} });
      send({ type: "agent_start" });
      if (msg.message === "TURN_2" && deferredClearId !== null) {
        const cid = deferredClearId;
        deferredClearId = null;
        send({ id: cid, type: "response", command: "clear_queue", success: true, data: {} });
        setTimeout(() => {
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "turn2-uninterrupted" } });
          send({ type: "agent_end" });
        }, 50);
      }
    }
  }
});
"#,
    );

    let mut env = BTreeMap::new();
    env.insert("FAKE_PI_LOG".to_owned(), log_path.to_string_lossy().into_owned());
    let adapter = std::sync::Arc::new(make_adapter(dir.path(), &fake_pi, env));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess-race");
    let tid = ThreadId::new("thread-race");
    let run1 = RunId::new("run-race-1");
    adapter
        .open_session(open_input(sid.clone(), tid.clone(), None, None), tx)
        .await
        .expect("open");
    adapter
        .start_turn(start_input(sid.clone(), tid.clone(), run1.clone(), "TURN_1", "default", None, vec![]))
        .await
        .expect("start turn 1");
    loop {
        if matches!(recv_event(&mut rx).await, ProviderEvent::TurnStarted { .. }) {
            break;
        }
    }

    let interrupt_adapter = std::sync::Arc::clone(&adapter);
    let interrupt_sid = sid.clone();
    let interrupt_tid = tid.clone();
    let interrupt_task = tokio::spawn(async move {
        interrupt_adapter
            .interrupt_turn(ProviderInterruptTurnInput {
                session_id: interrupt_sid,
                thread_id: interrupt_tid,
                run_id: run1,
            })
            .await
    });

    // Wait for Turn 1 to settle (triggered when fake Pi saw clear_queue).
    loop {
        if let ProviderEvent::TurnSettled { run_id, .. } = recv_event(&mut rx).await
            && run_id.as_str() == "run-race-1"
        {
            break;
        }
    }

    // Start Turn 2 while clear_queue response is still in flight.
    let run2 = RunId::new("run-race-2");
    adapter
        .start_turn(start_input(sid.clone(), tid, run2.clone(), "TURN_2", "default", None, vec![]))
        .await
        .expect("start turn 2");

    interrupt_task.await.expect("join").expect("interrupt returns ok");

    let mut t2_text = String::new();
    let t2_summary = loop {
        match recv_event(&mut rx).await {
            ProviderEvent::TextDelta { run_id, delta, .. } if run_id == run2 => t2_text.push_str(&delta),
            ProviderEvent::TurnSettled { run_id, summary, .. } if run_id == run2 => {
                break summary;
            }
            _ => {}
        }
    };
    assert_eq!(t2_text, "turn2-uninterrupted");
    assert_eq!(t2_summary, None, "Turn 2 must not be marked Interrupted");

    let log = fs::read_to_string(&log_path).expect("read log");
    assert!(log.contains("clear_queue_seen"));
    assert!(!log.contains("abort_sent"), "must never send abort after Turn 1 already settled");

    adapter.close_session(&sid).await.expect("close");
}

#[tokio::test]
async fn start_turn_does_not_mutate_model_when_rejected_and_close_suppresses_old_pump() {
    let dir = TempDir::new("a53-model-close");
    let log_path = dir.path().join("model.log");
    let fake_pi = write_script(
        dir.path(),
        "fake-pi-model",
        r#"#!/usr/bin/env node
const fs = require("fs");
const logPath = process.env.FAKE_PI_LOG;
function log(obj) { if (logPath) fs.appendFileSync(logPath, JSON.stringify(obj) + "\n"); }
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionFile: "/tmp/m.jsonl" } });
    } else if (msg.type === "get_available_models") {
      send({ id: msg.id, type: "response", command: "get_available_models", success: true, data: { models: [{ provider: "openai", id: "gpt-4o" }] } });
    } else if (msg.type === "set_model" || msg.type === "set_thinking_level") {
      log({ type: msg.type, msg });
      send({ id: msg.id, type: "response", command: msg.type, success: true, data: {} });
    } else if (msg.type === "prompt") {
      send({ id: msg.id, type: "response", command: "prompt", success: true, data: {} });
      send({ type: "agent_start" });
      if (msg.message === "FINISH") {
        send({ type: "agent_end" });
      }
    }
  }
});
"#,
    );

    let mut env = BTreeMap::new();
    env.insert("FAKE_PI_LOG".to_owned(), log_path.to_string_lossy().into_owned());
    let adapter = make_adapter(dir.path(), &fake_pi, env);
    let sid = SessionId::new("sess-reopen");
    let tid = ThreadId::new("thread-reopen");

    let (tx1, mut rx1) = mpsc::unbounded_channel();
    adapter
        .open_session(open_input(sid.clone(), tid.clone(), None, None), tx1)
        .await
        .expect("open 1");

    // Start an active turn.
    adapter
        .start_turn(start_input(sid.clone(), tid.clone(), RunId::new("r1"), "ACTIVE", "default", None, vec![]))
        .await
        .expect("start r1");

    // Second start_turn while active must fail WITHOUT calling set_model or set_thinking_level.
    let err = adapter
        .start_turn(start_input(
            sid.clone(),
            tid.clone(),
            RunId::new("r2"),
            "BLOCKED",
            "openai/gpt-4o",
            Some("high"),
            vec![],
        ))
        .await
        .expect_err("concurrent start_turn must fail");
    assert!(matches!(err, ProviderAdapterError::TurnStartFailed(_)));
    let log = fs::read_to_string(&log_path).unwrap_or_default();
    assert!(!log.contains("set_model") && !log.contains("set_thinking_level"), "got log: {log}");

    // Close session 1 and immediately reopen with the same session_id; old pump exit must not evict new handle.
    adapter.close_session(&sid).await.expect("close 1");
    let mut closed_count = 0;
    for ev in drain_events(&mut rx1, 200).await {
        if matches!(ev, ProviderEvent::SessionClosed { .. }) {
            closed_count += 1;
        }
    }
    assert_eq!(closed_count, 1);

    let (tx2, mut rx2) = mpsc::unbounded_channel();
    adapter
        .open_session(open_input(sid.clone(), tid.clone(), None, None), tx2)
        .await
        .expect("reopen 2");
    tokio::time::sleep(Duration::from_millis(150)).await;

    // Invalid attachment must also not mutate model/thinking.
    let att_err = adapter
        .start_turn(start_input(
            sid.clone(),
            tid.clone(),
            RunId::new("r-bad-att"),
            "BAD",
            "openai/gpt-4o",
            Some("high"),
            vec![ChatAttachment {
                id: "bad".to_owned(),
                name: "bad.pdf".to_owned(),
                mime_type: "application/pdf".to_owned(),
                data_base64: None,
                file_path: None,
                size_bytes: None,
            }],
        ))
        .await
        .expect_err("bad attachment must fail");
    assert!(matches!(att_err, ProviderAdapterError::TurnStartFailed(_)));
    let log = fs::read_to_string(&log_path).unwrap_or_default();
    assert!(!log.contains("set_model") && !log.contains("set_thinking_level"), "got log: {log}");

    // New handle must still be registered and functional.
    adapter
        .start_turn(start_input(sid.clone(), tid, RunId::new("r3"), "FINISH", "default", None, vec![]))
        .await
        .expect("start r3 on reopened session");
    loop {
        if let ProviderEvent::TurnSettled { run_id, .. } = recv_event(&mut rx2).await {
            assert_eq!(run_id.as_str(), "r3");
            break;
        }
    }

    adapter.close_session(&sid).await.expect("close 2");
}
