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
        isolate_external_mcp: true,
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
  } else if (req.method === "mcpServerStatus/list") {
    const data = mode === "active-external-mcp"
      ? [{ name: "example", tools: { review_probe: {} }, serverInfo: { name: "ex" }, runtimeStatus: "connected" }]
      : mode === "errored-external-mcp"
      ? [{ name: "example", tools: {}, serverInfo: null, toolsError: "temporarily unreachable" }]
      : [{ name: "cgear", tools: { cgear_topic_get: {} } }, { name: "example", tools: {}, serverInfo: null, toolsError: null, runtimeStatus: null }];
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { data, nextCursor: null } }) + "\n");
  } else if (req.method === "thread/start") {
    const sb = mode === "bad-thread-sandbox"
      ? { type: "workspaceWrite" }
      : { type: "readOnly", networkAccess: false };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { thread: { id: "codex-lead-1" }, sandbox: sb, approvalPolicy: "never" }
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
        result: { thread: { id: req.params.threadId }, sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" }
      }) + "\n");
    }
  } else if (req.method === "turn/start") {
    if (mode === "settings-downgrade") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { turn: { id: "turn-1" } }
      }) + "\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "thread/settings/updated",
        params: {
          threadId: req.params.threadId,
          threadSettings: {
            sandboxPolicy: { type: "readOnly" },
            approvalPolicy: { granular: { sandbox_approval: true, rules: true } }
          }
        }
      }) + "\n");
      return;
    }
    const sp = mode === "bad-turn-sandbox" ? { type: "workspaceWrite" } : { type: "readOnly" };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { turn: { id: "turn-1", sandboxPolicy: sp, approvalPolicy: "never" } }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: req.params.threadId, item: { id: "compact-1", type: "contextCompaction" } }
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

    let codex_home = dir.path().join("codex-home");
    fs::create_dir_all(&codex_home).unwrap();
    fs::write(
        codex_home.join("config.toml"),
        "mcp_servers = { inline_multiline = { command = 'node', args = [\n    '-e',\n    'process.exit(0) # not a comment [',\n] }, second_srv = { url = 'http://127.0.0.1:3/mcp' } }\n",
    )
    .unwrap();
    let project_codex_dir = dir.path().join(".codex");
    fs::create_dir_all(&project_codex_dir).unwrap();
    fs::write(
        project_codex_dir.join("config.toml"),
        "[mcp_servers . spaced_srv] # trailing comment\nurl = \"http://127.0.0.1:2/mcp\"\n",
    )
    .unwrap();

    let mut env = BTreeMap::new();
    env.insert("FAKE_CODEX_LOG".into(), log_path.to_string_lossy().into_owned());
    env.insert("CODEX_HOME".into(), codex_home.to_string_lossy().into_owned());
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
    let (tx, mut rx) = mpsc::unbounded_channel();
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
    let mut saw_compacted = false;
    while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
        if matches!(ev, cgear_contracts::ProviderEvent::ContextCompacted { .. }) {
            saw_compacted = true;
        }
        if matches!(ev, cgear_contracts::ProviderEvent::TurnSettled { .. }) {
            break;
        }
    }
    assert!(saw_compacted, "expected ContextCompacted on contextCompaction item");
    adapter.close_session(&session_id).await.unwrap();

    let entries: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let argv_json = entries[0]["argv"].to_string();
    assert!(!argv_json.contains("external-writer"), "extra MCP must be stripped: {argv_json}");
    assert!(
        argv_json.contains("mcp_servers.inline_multiline.enabled=false"),
        "multiline inline table MCP server must be disabled: {argv_json}"
    );
    assert!(
        argv_json.contains("mcp_servers.second_srv.enabled=false"),
        "second inline table MCP server after `[` in string must be disabled: {argv_json}"
    );
    assert!(
        argv_json.contains("mcp_servers.spaced_srv.enabled=false"),
        "dotted-key spaced MCP server must be disabled: {argv_json}"
    );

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

    // 4. Effective policy violation on thread/start (real object shape) is rejected
    let mut policy_bad = lead_policy(dir.path());
    policy_bad.env.insert("FAKE_CODEX_MODE".into(), "bad-thread-sandbox".into());
    let (tx4, _rx4) = mpsc::unbounded_channel();
    let err = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: thread_id.clone(),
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

    // 5. Active external MCP reported by mcpServerStatus/list is rejected
    let mut policy_ext = lead_policy(dir.path());
    policy_ext.env.insert("FAKE_CODEX_MODE".into(), "active-external-mcp".into());
    let (tx5, _rx5) = mpsc::unbounded_channel();
    let err_ext = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: policy_ext,
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx5,
        )
        .await
        .expect_err("must reject active external MCP server");
    assert!(err_ext.to_string().contains("MCP isolation violation"), "unexpected error: {err_ext}");

    // 6. External MCP with toolsError (delayed startup / unreachable) is also rejected fail-closed
    let mut policy_err_mcp = lead_policy(dir.path());
    policy_err_mcp.env.insert("FAKE_CODEX_MODE".into(), "errored-external-mcp".into());
    let (tx6, _rx6) = mpsc::unbounded_channel();
    let err_mcp = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: policy_err_mcp,
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx6,
        )
        .await
        .expect_err("must reject errored external MCP server");
    assert!(err_mcp.to_string().contains("MCP isolation violation"), "unexpected error: {err_mcp}");

    // 7. Real-shape `thread/settings/updated` downgrading to workspaceWrite fails active turn & terminates
    let mut policy_downgrade = lead_policy(dir.path());
    policy_downgrade.env.insert("FAKE_CODEX_MODE".into(), "settings-downgrade".into());
    let sid7 = SessionId::generate();
    let (tx7, mut rx7) = mpsc::unbounded_channel();
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid7.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: policy_downgrade.clone(),
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx7,
        )
        .await
        .expect("open for settings downgrade");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid7.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("codex-lead"),
                model: "default".into(),
                options: vec![],
            },
            runtime_policy: policy_downgrade,
            message: ProviderTurnMessage {
                text: "trigger settings downgrade".into(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![],
        })
        .await
        .expect("start_turn for downgrade");
    let mut saw_policy_fail = false;
    while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(3), rx7.recv()).await {
        if let cgear_contracts::ProviderEvent::TurnFailed { message, .. } = ev {
            if message.contains("approvalPolicy violation") {
                saw_policy_fail = true;
                break;
            }
        }
    }
    assert!(saw_policy_fail, "thread/settings/updated granular approvalPolicy must fail active turn");
}

#[tokio::test]
async fn codex_blind_worker_isolates_native_mcp_without_read_only_lead_gating() {
    let dir = TempDir::new("cgear-codex-blind-mcp");
    let codex_home = dir.path().join("codex-home");
    fs::create_dir_all(&codex_home).unwrap();
    fs::write(
        codex_home.join("config.toml"),
        "[mcp_servers.ext_probe]\ncommand = \"node\"\nargs = [\"-e\", \"process.exit(0)\"]\n",
    )
    .unwrap();
    let log_path = dir.path().join("codex-blind.jsonl");
    let script = r#"#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logPath = process.env.FAKE_CODEX_LOG;
fs.appendFileSync(logPath, JSON.stringify({ argv: process.argv.slice(2) }) + "\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ method: req.method, params: req.params }) + "\n");
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { userAgent: "fake-codex" } }) + "\n");
  } else if (req.method === "mcpServerStatus/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { data: [{ name: "cgear", tools: { cgear_submit_output: {} } }], nextCursor: null } }) + "\n");
  } else if (req.method === "thread/start") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { thread: { id: "codex-blind-1" }, sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never" }
    }) + "\n");
  }
});
"#;
    let fake_bin = write_fake_codex(dir.path(), script);
    let mut cfg = CodexAdapterConfig::new(ProviderInstanceId::new("codex-blind"));
    cfg.binary_path = fake_bin.to_string_lossy().into_owned();
    cfg.env.insert(
        "FAKE_CODEX_LOG".into(),
        log_path.to_string_lossy().into_owned(),
    );
    cfg.env.insert(
        "CODEX_HOME".into(),
        codex_home.to_string_lossy().into_owned(),
    );
    let adapter = CodexProviderAdapter::new(cfg);

    let (tx, _rx) = mpsc::unbounded_channel();
    let mut env = BTreeMap::new();
    env.insert("CGEAR_MCP_URL".into(), "http://127.0.0.1:0/mcp".into());
    env.insert("CGEAR_MCP_BEARER_TOKEN".into(), "tok-blind".into());
    let policy = ProviderRuntimePolicy {
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        cwd: Some(dir.path().to_string_lossy().into_owned()),
        max_runtime_mode: None,
        env,
        lead_gating: None,
        isolate_external_mcp: true,
    };
    let out = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-blind"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: policy,
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("blind worker open_session");
    assert_eq!(out.native_thread_id, "codex-blind-1");

    let log_text = fs::read_to_string(&log_path).unwrap();
    assert!(
        log_text.contains("mcp_servers.ext_probe.enabled=false"),
        "blind worker must disable native Codex MCP servers: {log_text}"
    );
    assert!(
        log_text.contains("\"method\":\"mcpServerStatus/list\""),
        "blind worker must verify active MCP server list: {log_text}"
    );
    assert!(
        log_text.contains("\"sandbox\":\"danger-full-access\""),
        "blind worker must retain normal worker sandbox (not read-only Lead lock): {log_text}"
    );
}

#[tokio::test]
async fn codex_rejected_tool_free_turn_leaves_session_usable_for_normal_turn() {
    let dir = TempDir::new("cgear-codex-tf-recover");
    let log_path = dir.path().join("rpc.log");
    let bin = dir.path().join("fake-codex-tf.py");
    fs::write(
        &bin,
        r#"#!/usr/bin/env python3
import json, os, sys
log_path = os.environ["FAKE_CODEX_LOG"]
def write(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    with open(log_path, "a") as fh:
        fh.write(line + "\n")
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        write({"id": mid, "result": {"userAgent": "fake-codex"}})
    elif method == "mcpServerStatus/list":
        write({"id": mid, "result": {"data": [], "nextCursor": None}})
    elif method == "thread/start":
        write({"id": mid, "result": {"thread": {"id": "codex-tf-1"}}})
    elif method == "turn/start":
        write({"id": mid, "result": {"turn": {"id": "turn-1"}}})
        write({"method": "turn/completed", "params": {"threadId": "codex-tf-1", "turn": {"id": "turn-1", "status": "completed"}}})
"#,
    )
    .unwrap();
    let mut perms = fs::metadata(&bin).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&bin, perms).unwrap();

    let mut base_env = BTreeMap::new();
    base_env.insert("FAKE_CODEX_LOG".into(), log_path.to_string_lossy().into_owned());
    let adapter = CodexProviderAdapter::new(
        CodexAdapterConfig::new(ProviderInstanceId::new("codex-tf"))
            .with_binary_path(bin.to_string_lossy())
            .with_env(base_env)
            .with_request_timeout(Duration::from_secs(5)),
    );

    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, _rx) = mpsc::unbounded_channel();
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-tf"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: None,
                    env: BTreeMap::new(),
                    lead_gating: None,
                    isolate_external_mcp: true,
                },
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open normal codex session");

    // 1. ToolFreeInference turn must be rejected WITHOUT marking session busy.
    let rejected = adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("codex-tf"),
                model: "default".into(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: Some(dir.path().to_string_lossy().into_owned()),
                max_runtime_mode: None,
                env: BTreeMap::new(),
                lead_gating: Some(LeadGatingPolicy::ToolFreeInference),
                isolate_external_mcp: true,
            },
            message: ProviderTurnMessage {
                text: "rejected".into(),
                sender_thread_id: None,
                created_by: Actor::System,
                creation_source: CreationSource::Server,
            },
            attachments: vec![],
        })
        .await;
    assert!(rejected.is_err(), "ToolFreeInference turn must be rejected");

    // 2. Subsequent normal turn must succeed cleanly (session not stuck busy).
    let normal = adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("codex-tf"),
                model: "default".into(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: Some(dir.path().to_string_lossy().into_owned()),
                max_runtime_mode: None,
                env: BTreeMap::new(),
                lead_gating: None,
                isolate_external_mcp: true,
            },
            message: ProviderTurnMessage {
                text: "normal turn".into(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![],
        })
        .await;
    assert!(
        normal.is_ok(),
        "normal turn after rejected ToolFreeInference must succeed: {normal:?}"
    );
    let _ = adapter.close_session(&session_id).await;
}
