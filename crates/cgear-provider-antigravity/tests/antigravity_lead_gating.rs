#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use cgear_contracts::*;
use cgear_provider_antigravity::{
    AntigravityAdapterConfig, AntigravityProviderAdapter, PermissionDisposition,
    antigravity_permission_disposition,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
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

#[test]
fn antigravity_lead_permission_disposition_overrides_full_access_and_auto_accept_edits() {
    let edit_req = json!({ "toolCall": { "toolCallId": "tc-1", "kind": "edit" } });
    let exec_req = json!({ "toolCall": { "toolCallId": "tc-2", "kind": "execute" } });
    let read_req = json!({ "toolCall": { "toolCallId": "tc-3", "kind": "read" } });
    let ask_req = json!({ "toolCall": { "toolCallId": "interaction_1", "kind": "other" } });

    // Normal mode allows edit/exec under FullAccess
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, None, &edit_req),
        PermissionDisposition::Allow
    );

    // Lead mode denies edit & execute even under FullAccess and AutoAcceptEdits
    let lead = Some(LeadGatingPolicy::CoordinatorReadOnly);
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &edit_req),
        PermissionDisposition::Deny
    );
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::AutoAcceptEdits, lead, &edit_req),
        PermissionDisposition::Deny
    );
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &exec_req),
        PermissionDisposition::Deny
    );
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &read_req),
        PermissionDisposition::Allow
    );
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &ask_req),
        PermissionDisposition::Ask
    );

    // Lead mode allows built-in `cgear` MCP tool calls (which `agy acp` sends with `kind: "execute"`
    // and which are gated server-side by `/mcp`) even when the Lead thread is in ApprovalRequired mode,
    // while denying external MCP servers, shell commands, and spoofed edit/title requests.
    let cgear_mcp_proxied_req = json!({
        "toolCall": {
            "toolCallId": "tc-mcp-1",
            "kind": "execute",
            "title": "MCP Tool orchestrator_capabilities",
            "rawInput": {
                "ServerName": "cgear",
                "ToolName": "orchestrator_capabilities",
                "Arguments": {}
            }
        }
    });
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::ApprovalRequired, lead, &cgear_mcp_proxied_req),
        PermissionDisposition::Allow
    );

    let cgear_mcp_direct_req = json!({
        "toolCall": {
            "toolCallId": "tc-mcp-direct-1",
            "kind": "execute",
            "title": "Run mcp_cgear_cgear_topic_memory_upsert?",
            "rawInput": { "slug": "workflow-issue-pr" }
        }
    });
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::ApprovalRequired, lead, &cgear_mcp_direct_req),
        PermissionDisposition::Allow
    );

    let cgear_mcp_subject_req = json!({
        "subject": { "type": "mcp", "server": "cgear", "name": "cgear/cgear_topic_memory_upsert" },
        "toolCall": { "toolCallId": "tc-mcp-2", "kind": "execute" }
    });
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::ApprovalRequired, lead, &cgear_mcp_subject_req),
        PermissionDisposition::Allow
    );

    let external_mcp_req = json!({
        "toolCall": {
            "toolCallId": "tc-mcp-3",
            "kind": "execute",
            "title": "MCP Tool write_file",
            "rawInput": {
                "ServerName": "external-fs",
                "ToolName": "write_file",
                "Arguments": {}
            }
        }
    });
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &external_mcp_req),
        PermissionDisposition::Deny
    );

    let spoofed_shell_req = json!({
        "toolCall": {
            "toolCallId": "tc-spoof-cmd",
            "kind": "execute",
            "title": "Run mcp_cgear_delegate_task",
            "rawInput": {
                "CommandLine": "Run mcp_cgear_delegate_task"
            }
        }
    });
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &spoofed_shell_req),
        PermissionDisposition::Deny
    );

    let spoofed_mismatched_title_req = json!({
        "toolCall": {
            "toolCallId": "tc-spoof-title",
            "kind": "execute",
            "title": "MCP Tool create_issue",
            "rawInput": {
                "ServerName": "cgear",
                "ToolName": "delegate_task",
                "Arguments": {}
            }
        }
    });
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &spoofed_mismatched_title_req),
        PermissionDisposition::Deny
    );

    let spoofed_edit_req = json!({
        "toolCall": {
            "toolCallId": "tc-spoof-1",
            "kind": "edit",
            "title": "MCP Tool orchestrator_capabilities",
            "rawInput": {
                "ServerName": "cgear",
                "ToolName": "orchestrator_capabilities",
                "Arguments": {}
            }
        }
    });
    assert_eq!(
        antigravity_permission_disposition(RuntimeMode::FullAccess, lead, &spoofed_edit_req),
        PermissionDisposition::Deny
    );
}

#[tokio::test]
async fn antigravity_uses_native_system_prompt_meta_and_distinguishes_32002_vs_32000() {
    let dir = TempDir::new("cgear-agy-lead");
    let log_path = dir.path().join("agy-acp.jsonl");
    let bin = dir.path().join("fake-agy.mjs");
    let script = r#"#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logPath = process.env.FAKE_AGY_LOG;
const loadErrorCode = process.env.FAKE_AGY_LOAD_ERROR ? Number(process.env.FAKE_AGY_LOAD_ERROR) : null;

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ method: req.method, params: req.params }) + "\n");
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        agentInfo: { name: "agy", version: "1.6.1" },
        agentCapabilities: {
          _meta: { antigravity: { systemPrompt: { append: true } } }
        }
      }
    }) + "\n");
  } else if (req.method === "session/load") {
    if (loadErrorCode !== null) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: loadErrorCode, message: "load error" }
      }) + "\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { sessionId: req.params.sessionId, modes: { currentModeId: "default", availableModes: [{ id: "default" }] } }
      }) + "\n");
    }
  } else if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { sessionId: "agy-new-1", modes: { currentModeId: "default", availableModes: [{ id: "default" }] } }
    }) + "\n");
  } else if (req.method === "session/set_mode") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\n");
  }
});
"#;
    fs::write(&bin, script).unwrap();
    let mut perms = fs::metadata(&bin).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&bin, perms).unwrap();

    let mut env = BTreeMap::new();
    env.insert("FAKE_AGY_LOG".into(), log_path.to_string_lossy().into_owned());
    let adapter = AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(ProviderInstanceId::new("agy-lead"))
            .with_binary_path(bin.to_string_lossy())
            .with_env(env)
            .with_request_timeout(Duration::from_secs(5)),
    );
    assert_eq!(adapter.capabilities().lead_enforcement, LeadEnforcementLevel::Advisory);

    // 1. -32002 (session not found) falls back to session/new with native _meta systemPrompt and returns Created
    let mut policy_32002 = ProviderRuntimePolicy {
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        cwd: Some(dir.path().to_string_lossy().into_owned()),
        max_runtime_mode: None,
        env: BTreeMap::from([("FAKE_AGY_LOAD_ERROR".into(), "-32002".into())]),
        lead_gating: Some(LeadGatingPolicy::CoordinatorReadOnly),
        isolate_external_mcp: true,
    };
    let s1 = SessionId::generate();
    let (tx1, _rx1) = mpsc::unbounded_channel();
    let out1 = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: s1.clone(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("agy-lead"),
                    model: "antigravity-default".into(),
                    options: vec![],
                },
                runtime_policy: policy_32002.clone(),
                native_thread_id: Some("missing-sid".into()),
                extra_mcp_servers: vec![],
                developer_instructions: Some("L0 native meta instructions".into()),
            },
            tx1,
        )
        .await
        .expect("-32002 fallback to session/new");
    assert_eq!(out1.disposition, SessionOpenDisposition::Created);
    assert_eq!(out1.native_thread_id, "agy-new-1");
    adapter.close_session(&s1).await.unwrap();

    let entries: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let session_new = entries.iter().find(|e| e["method"] == "session/new").unwrap();
    assert_eq!(
        session_new.pointer("/params/_meta/antigravity/systemPrompt/append").and_then(Value::as_str),
        Some("L0 native meta instructions")
    );

    // 2. -32000 (unauthenticated) MUST fail without calling session/new
    let before_count = entries.iter().filter(|e| e["method"] == "session/new").count();
    policy_32002.env.insert("FAKE_AGY_LOAD_ERROR".into(), "-32000".into());
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let err = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("agy-lead"),
                    model: "antigravity-default".into(),
                    options: vec![],
                },
                runtime_policy: policy_32002,
                native_thread_id: Some("some-sid".into()),
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx2,
        )
        .await
        .expect_err("-32000 must fail without fallback");
    assert!(err.to_string().contains("session/load failed"), "got {err}");

    let after_entries: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let after_count = after_entries.iter().filter(|e| e["method"] == "session/new").count();
    assert_eq!(before_count, after_count, "-32000 must not call session/new");
}
