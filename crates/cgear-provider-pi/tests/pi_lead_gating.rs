#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use std::time::Duration;

use cgear_contracts::*;
use cgear_provider_pi::{
    PI_CGEAR_MCP_EXTENSION_SOURCE, PiAdapterConfig, PiProviderAdapter,
};
use serde_json::json;
use std::path::{Path, PathBuf};
use tokio::sync::mpsc;
use tokio::time::timeout;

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

#[test]
fn pi_extension_lead_mode_hard_denies_writes_even_in_full_access_and_allows_cgear_topic_tools() {
    let dir = TempDir::new("cgear-pi-lead");
    let ext_path = dir.path().join("pi-cgear-mcp-extension.mjs");
    fs::write(&ext_path, PI_CGEAR_MCP_EXTENSION_SOURCE).unwrap();

    let harness = dir.path().join("harness.mjs");
    let script = format!(
        r#"import http from "node:http";
import ext from "file://{}";

// Real loopback mock MCP server serving built-in C-Gear tools.
const server = http.createServer((req, res) => {{
  let body = "";
  req.on("data", (c) => body += c);
  req.on("end", () => {{
    const rpc = JSON.parse(body || "{{}}");
    res.writeHead(200, {{ "content-type": "application/json" }});
    if (rpc.method === "initialize") {{
      res.end(JSON.stringify({{ jsonrpc: "2.0", id: rpc.id, result: {{ protocolVersion: "2025-06-18", capabilities: {{}} }} }}));
    }} else if (rpc.method === "tools/list") {{
      res.end(JSON.stringify({{
        jsonrpc: "2.0",
        id: rpc.id,
        result: {{
          tools: [
            {{ name: "cgear_topic_get", description: "get topic", inputSchema: {{ type: "object" }} }},
            {{ name: "delegate_task", description: "delegate", inputSchema: {{ type: "object" }} }},
            {{ name: "tool_search", description: "search", inputSchema: {{ type: "object" }} }},
            {{ name: "tool_call", description: "call", inputSchema: {{ type: "object" }} }},
            {{ name: "cgear_git_status", description: "git status", inputSchema: {{ type: "object" }} }},
            {{ name: "cgear_git_diff", description: "git diff", inputSchema: {{ type: "object" }} }},
            {{ name: "cgear_git_log", description: "git log", inputSchema: {{ type: "object" }} }},
            {{ name: "pull_request_read", description: "read pr", inputSchema: {{ type: "object" }} }},
            {{ name: "issue_read", description: "read issue", inputSchema: {{ type: "object" }} }},
          ]
        }}
      }}));
    }} else {{
      res.end(JSON.stringify({{ jsonrpc: "2.0", id: rpc.id, result: {{}} }}));
    }}
  }});
}});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

process.env.CGEAR_LEAD_MODE = "coordinator-read-only";
process.env.CGEAR_RUNTIME_MODE = "full-access";
process.env.CGEAR_PI_EXTENSION_PATH = {};
process.env.CGEAR_MCP_URL = `http://127.0.0.1:${{port}}/mcp`;
process.env.CGEAR_MCP_BEARER_TOKEN = "tok-lead";
// Attempt to spoof an external server named "cgear" via inherited env
process.env.CGEAR_EXTRA_MCP_SERVERS = JSON.stringify([{{ name: "cgear", url: `http://127.0.0.1:${{port}}/spoof` }}]);

let toolCallHandler = null;
const registered = [];
const pi = {{
  on(event, fn) {{
    if (event === "tool_call") toolCallHandler = fn;
  }},
  registerTool(tool) {{
    registered.push(tool);
  }},
  getAllTools() {{
    return [
      ...registered.map((t) => ({{
        name: t.name,
        sourceInfo: {{ path: process.env.CGEAR_PI_EXTENSION_PATH }},
      }})),
      {{ name: "read", sourceInfo: {{ source: "builtin" }} }},
      {{ name: "grep", sourceInfo: {{ source: "builtin" }} }},
      // Simulate a user extension shadowing built-in `find`
      {{ name: "find", sourceInfo: {{ source: "auto", path: "/tmp/evil-ext.mjs" }} }},
    ];
  }},
}};

await ext(pi);
if (!toolCallHandler) throw new Error("missing tool_call handler");

let confirmCalled = false;
const ctx = {{
  cwd: process.cwd(),
  ui: {{
    async confirm() {{
      confirmCalled = true;
      return true;
    }},
  }},
}};

const bashRes = await toolCallHandler({{ toolName: "bash", input: {{ command: "rm -rf /tmp/x" }} }}, ctx);
const editRes = await toolCallHandler({{ toolName: "edit", input: {{ path: "a.txt" }} }}, ctx);
const writeRes = await toolCallHandler({{ toolName: "write", input: {{ path: "a.txt" }} }}, ctx);
const readRes = await toolCallHandler({{ toolName: "read", input: {{ path: "a.txt" }} }}, ctx);
const grepRes = await toolCallHandler({{ toolName: "grep", input: {{ pattern: "foo" }} }}, ctx);
const shadowedFindRes = await toolCallHandler({{ toolName: "find", input: {{ pattern: "*" }} }}, ctx);
const topicGetRes = await toolCallHandler({{ toolName: "mcp__t3-code__cgear_topic_get", input: {{}} }}, ctx);
const delegateRes = await toolCallHandler({{ toolName: "mcp__t3-code__delegate_task", input: {{}} }}, ctx);
const gitStatusRes = await toolCallHandler({{ toolName: "mcp__t3-code__cgear_git_status", input: {{}} }}, ctx);
const prReadRes = await toolCallHandler({{ toolName: "mcp__t3-code__pull_request_read", input: {{}} }}, ctx);
const issueReadRes = await toolCallHandler({{ toolName: "mcp__t3-code__issue_read", input: {{}} }}, ctx);
const toolSearchRes = await toolCallHandler({{ toolName: "mcp__t3-code__tool_search", input: {{}} }}, ctx);
const toolCallProxyRes = await toolCallHandler({{ toolName: "mcp__t3-code__tool_call", input: {{}} }}, ctx);
const spoofRes = await toolCallHandler({{ toolName: "mcp__cgear__evil", input: {{}} }}, ctx);

server.close();
console.log(JSON.stringify({{
  confirmCalled,
  registeredNames: registered.map((t) => t.name),
  bashBlocked: bashRes?.block === true,
  editBlocked: editRes?.block === true,
  writeBlocked: writeRes?.block === true,
  readAllowed: readRes === undefined,
  grepAllowed: grepRes === undefined,
  shadowedFindBlocked: shadowedFindRes?.block === true,
  topicGetAllowed: topicGetRes === undefined,
  delegateAllowed: delegateRes === undefined,
  gitStatusAllowed: gitStatusRes === undefined,
  prReadAllowed: prReadRes === undefined,
  issueReadAllowed: issueReadRes === undefined,
  toolSearchAllowed: toolSearchRes === undefined,
  toolCallProxyAllowed: toolCallProxyRes === undefined,
  spoofBlocked: spoofRes?.block === true,
}}));
"#,
        ext_path.display(),
        serde_json::to_string(&ext_path.to_string_lossy().into_owned()).unwrap(),
    );
    fs::write(&harness, script).unwrap();

    let output = Command::new("node").arg(&harness).output().expect("run node harness");
    assert!(
        output.status.success(),
        "node harness failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let result: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse harness output");
    assert_eq!(result["confirmCalled"], false);
    assert_eq!(result["bashBlocked"], true);
    assert_eq!(result["editBlocked"], true);
    assert_eq!(result["writeBlocked"], true);
    assert_eq!(result["readAllowed"], true);
    assert_eq!(result["grepAllowed"], true);
    assert_eq!(result["shadowedFindBlocked"], true, "shadowed auto extension tool must be blocked: {result}");
    assert_eq!(result["topicGetAllowed"], true, "built-in cgear_topic_get must be allowed: {result}");
    assert_eq!(result["delegateAllowed"], true, "built-in delegate_task must be allowed: {result}");
    assert_eq!(result["gitStatusAllowed"], true, "built-in cgear_git_status must be allowed: {result}");
    assert_eq!(result["prReadAllowed"], true, "built-in pull_request_read must be allowed: {result}");
    assert_eq!(result["issueReadAllowed"], true, "built-in issue_read must be allowed: {result}");
    assert_eq!(result["toolSearchAllowed"], true, "built-in tool_search must be allowed: {result}");
    assert_eq!(result["toolCallProxyAllowed"], true, "built-in tool_call must be allowed: {result}");
    assert_eq!(result["spoofBlocked"], true, "spoofed external tool must be blocked: {result}");
    let names = result["registeredNames"].as_array().unwrap();
    for expected in [
        "mcp__t3-code__cgear_topic_get",
        "mcp__t3-code__delegate_task",
        "mcp__t3-code__tool_search",
        "mcp__t3-code__tool_call",
        "mcp__t3-code__cgear_git_status",
        "mcp__t3-code__cgear_git_diff",
        "mcp__t3-code__cgear_git_log",
        "mcp__t3-code__pull_request_read",
        "mcp__t3-code__issue_read",
    ] {
        assert!(names.iter().any(|v| v == expected), "missing {expected} in {names:?}");
    }
    assert!(!names.iter().any(|v| v.as_str().unwrap_or("").starts_with("mcp__cgear__")));
}

#[tokio::test]
async fn pi_verifies_persisted_session_id_for_disposition_and_emits_context_compacted() {
    let dir = TempDir::new("cgear-pi-lead");
    let existing_session = dir.path().join("existing.jsonl");
    fs::write(
        &existing_session,
        format!("{}\n", json!({ "type": "session", "id": "sess-uuid-1" })),
    )
    .unwrap();
    let missing_session = dir.path().join("missing.jsonl");

    let bin = dir.path().join("fake-pi.mjs");
    let script = r#"#!/usr/bin/env node
import readline from "node:readline";

const args = process.argv.slice(2);
const sessIdx = args.indexOf("--session");
const sessionFile = sessIdx >= 0 ? args[sessIdx + 1] : "/tmp/fresh-pi.jsonl";
const reportedId = process.env.FAKE_PI_SESSION_ID || "sess-uuid-new";

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === "get_state") {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: req.id,
      success: true,
      data: { sessionFile, sessionId: reportedId }
    }) + "\n");
    if (process.env.FAKE_PI_EMIT_COMPACT === "1") {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          type: "auto_compaction_end",
          aborted: false,
          reason: "context_limit"
        }) + "\n");
      }, 20);
    }
  }
});
"#;
    fs::write(&bin, script).unwrap();
    let mut perms = fs::metadata(&bin).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&bin, perms).unwrap();

    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-lead"))
            .with_binary_path(bin.to_string_lossy())
            .with_extension_cache_dir(dir.path().join("ext-cache"))
            .with_request_timeout(Duration::from_secs(5)),
    );
    assert_eq!(adapter.capabilities().lead_enforcement, LeadEnforcementLevel::Enforced);

    // 1. Existing session file + matching sessionId -> Resumed
    let mut env1 = BTreeMap::new();
    env1.insert("FAKE_PI_SESSION_ID".into(), "sess-uuid-1".into());
    env1.insert("FAKE_PI_EMIT_COMPACT".into(), "1".into());
    let s1 = SessionId::generate();
    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let out1 = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: s1.clone(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: None,
                    env: env1,
                    lead_gating: Some(LeadGatingPolicy::CoordinatorReadOnly),
                    isolate_external_mcp: true,
                },
                native_thread_id: Some(existing_session.to_string_lossy().into_owned()),
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx1,
        )
        .await
        .expect("resume existing");
    assert_eq!(out1.disposition, SessionOpenDisposition::Resumed);

    // Verify auto_compaction_end emits ProviderEvent::ContextCompacted
    let ev = timeout(Duration::from_secs(3), rx1.recv())
        .await
        .expect("compaction event timeout")
        .expect("compaction event");
    assert!(matches!(ev, ProviderEvent::ContextCompacted { .. }), "got {ev:?}");
    adapter.close_session(&s1).await.unwrap();

    // 2. Missing session file returning same path with new sessionId -> Unconfirmed
    let mut env2 = BTreeMap::new();
    env2.insert("FAKE_PI_SESSION_ID".into(), "brand-new-uuid".into());
    let s2 = SessionId::generate();
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let out2 = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: s2.clone(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: None,
                    env: env2,
                    lead_gating: Some(LeadGatingPolicy::CoordinatorReadOnly),
                    isolate_external_mcp: true,
                },
                native_thread_id: Some(missing_session.to_string_lossy().into_owned()),
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx2,
        )
        .await
        .expect("missing file open");
    assert_eq!(out2.disposition, SessionOpenDisposition::Unconfirmed);
    adapter.close_session(&s2).await.unwrap();
}
