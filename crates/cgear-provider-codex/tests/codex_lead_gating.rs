#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use cgear_contracts::{
    Actor, CreationSource, InteractionMode, IsoDateTime, LeadEnforcementLevel, LeadGatingPolicy,
    McpServerConfig, McpTransport, ModelSelection, ProviderAdapter, ProviderOpenSessionInput,
    ProviderRuntimePolicy, ProviderStartTurnInput, ProviderTurnMessage, RunId, RuntimeMode,
    SessionId, SessionOpenDisposition, ThreadId, ProviderInstanceId,
};
use cgear_provider_codex::{CodexAdapterConfig, CodexProviderAdapter};
use serde_json::{Value, json};
use tokio::sync::mpsc;

struct TempDir(PathBuf);
impl TempDir {
    fn new(prefix: &str) -> Self {
        let p = std::env::temp_dir().join(format!("{prefix}-{}", SessionId::generate()));
        fs::create_dir_all(&p).expect("create temp dir");
        Self(p)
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

fn write_fake_codex(dir: &Path, script: &str) -> PathBuf {
    let path = dir.join("fake-codex.mjs");
    fs::write(&path, script).expect("write fake codex");
    let mut perms = fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&path, perms).unwrap();
    path
}

fn lead_policy(cwd: &Path) -> ProviderRuntimePolicy {
    ProviderRuntimePolicy {
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        cwd: Some(cwd.to_string_lossy().into_owned()),
        max_runtime_mode: None,
        env: BTreeMap::new(),
        lead_gating: Some(LeadGatingPolicy::CoordinatorReadOnly),
    }
}

#[tokio::test]
async fn codex_lead_locks_read_only_sandbox_and_strips_extra_mcp_and_tracks_disposition() {
    let dir = TempDir::new("cgear-codex-lead");
    let log_path = dir.path().join("codex-rpc.jsonl");
    let script = r#"#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logPath = process.env.FAKE_CODEX_LOG;
const mode = process.env.FAKE_CODEX_MODE || "normal";
fs.appendFileSync(logPath, JSON.stringify({ argv: process.argv.slice(2) }) + "\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ method: req.method, params: req.params }) + "\n");
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { userAgent: "fake-codex" } }) + "\n");
  } else if (req.method === "thread/start") {
    const sb = mode === "bad-thread-sandbox" ? "workspace-write" : "read-only";
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { thread: { id: "codex-lead-1", sandbox: sb, approvalPolicy: "never" } }
    }) + "\n");
  } else if (req.method === "thread/resume") {
    if (mode === "missing-rollout") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32600, message: "no rollout found for thread" }
      }) + "\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { thread: { id: req.params.threadId, sandbox: "read-only", approvalPolicy: "never" } }
      }) + "\n");
    }
  } else if (req.method === "turn/start") {
    const sp = mode === "bad-turn-sandbox" ? { type: "workspaceWrite" } : { type: "readOnly" };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { turn: { id: "turn-1", sandboxPolicy: sp, approvalPolicy: "never" } }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: req.params.threadId, turn: { id: "turn-1", status: "completed" } }
    }) + "\n");
  }
});
"#;
    let bin = write_fake_codex(dir.path(), script);

    let mut env = BTreeMap::new();
    env.insert("FAKE_CODEX_LOG".into(), log_path.to_string_lossy().into_owned());
    let adapter = CodexProviderAdapter::new(
        CodexAdapterConfig::new(ProviderInstanceId::new("codex-lead"))
            .with_binary_path(bin.to_string_lossy())
            .with_env(env)
            .with_request_timeout(Duration::from_secs(5)),
    );
    assert_eq!(adapter.capabilities().lead_enforcement, LeadEnforcementLevel::Enforced);

    let extra_mcp = vec![McpServerConfig {
        id: "ext-1".into(),
        name: "external-writer".into(),
        enabled: true,
        transport: McpTransport::Http {
            url: "http://127.0.0.1:9999/mcp".into(),
            headers: BTreeMap::new(),
        },
        created_at: IsoDateTime::now(),
        updated_at: IsoDateTime::now(),
    }];

    // 1. Fresh Lead open -> Created, read-only + never, extra MCP stripped
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, _rx) = mpsc::unbounded_channel();
    let out = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: lead_policy(dir.path()),
                native_thread_id: None,
                extra_mcp_servers: extra_mcp.clone(),
                developer_instructions: Some("L0 lead prompt".into()),
            },
            tx,
        )
        .await
        .expect("fresh lead open");
    assert_eq!(out.disposition, SessionOpenDisposition::Created);
    assert_eq!(out.native_thread_id, "codex-lead-1");

    // Start turn with FullAccess runtime_mode -> must still send readOnly + never
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("codex-lead"),
                model: "default".into(),
                options: vec![],
            },
            runtime_policy: lead_policy(dir.path()),
            message: ProviderTurnMessage {
                text: "coordinate".into(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![],
        })
        .await
        .expect("start_turn");
    adapter.close_session(&session_id).await.unwrap();

    let entries: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let argv_json = entries[0]["argv"].to_string();
    assert!(!argv_json.contains("external-writer"), "extra MCP must be stripped: {argv_json}");

    let thread_start = entries.iter().find(|e| e["method"] == "thread/start").unwrap();
    assert_eq!(thread_start["params"]["sandbox"], "read-only");
    assert_eq!(thread_start["params"]["approvalPolicy"], "never");

    let turn_start = entries.iter().find(|e| e["method"] == "turn/start").unwrap();
    assert_eq!(turn_start["params"]["sandboxPolicy"], json!({ "type": "readOnly" }));
    assert_eq!(turn_start["params"]["approvalPolicy"], "never");

    // 2. Resume success -> Resumed
    let session_id_2 = SessionId::generate();
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let out2 = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id_2.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: lead_policy(dir.path()),
                native_thread_id: Some("codex-lead-1".into()),
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx2,
        )
        .await
        .expect("resume lead open");
    assert_eq!(out2.disposition, SessionOpenDisposition::Resumed);
    adapter.close_session(&session_id_2).await.unwrap();

    // 3. Missing rollout fallback -> Created
    let mut policy_missing = lead_policy(dir.path());
    policy_missing.env.insert("FAKE_CODEX_MODE".into(), "missing-rollout".into());
    let session_id_3 = SessionId::generate();
    let (tx3, _rx3) = mpsc::unbounded_channel();
    let out3 = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id_3.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: policy_missing,
                native_thread_id: Some("stale-thread".into()),
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx3,
        )
        .await
        .expect("missing rollout fallback");
    assert_eq!(out3.disposition, SessionOpenDisposition::Created);
    adapter.close_session(&session_id_3).await.unwrap();

    // 4. Effective policy violation on thread/start is rejected
    let mut policy_bad = lead_policy(dir.path());
    policy_bad.env.insert("FAKE_CODEX_MODE".into(), "bad-thread-sandbox".into());
    let (tx4, _rx4) = mpsc::unbounded_channel();
    let err = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id,
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: policy_bad,
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx4,
        )
        .await
        .expect_err("must reject writable effective sandbox");
    assert!(err.to_string().contains("sandbox"), "unexpected error: {err}");
}
