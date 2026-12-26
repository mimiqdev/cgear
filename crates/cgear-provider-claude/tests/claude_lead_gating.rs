#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use cgear_contracts::*;
use cgear_provider_claude::ClaudeAdapter;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::time::timeout;

#[tokio::test]
async fn claude_lead_passes_readonly_tools_filters_extra_mcp_and_denies_write_requests() {
    let dir_path = std::env::temp_dir().join(format!("cgear-claude-lead-{}", SessionId::generate()));
    fs::create_dir_all(&dir_path).expect("create tempdir");
    let log_path = dir_path.join("claude-lead.jsonl");
    let bin = dir_path.join("fake-claude.mjs");
    let script = format!(
        r#"#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logPath = {};
fs.appendFileSync(logPath, JSON.stringify({{ argv: process.argv.slice(2) }}) + "\n");

const rl = readline.createInterface({{ input: process.stdin }});
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({{ in: frame }}) + "\n");
  if (frame.type === "control_request") {{
    const sub = frame.request.subtype;
    if (sub === "initialize") {{
      process.stdout.write(JSON.stringify({{
        type: "control_response",
        response: {{ subtype: "success", request_id: frame.request_id, response: {{}} }}
      }}) + "\n");
    }} else if (sub === "mcp_set_servers") {{
      const added = Object.keys(frame.request.servers || {{}});
      process.stdout.write(JSON.stringify({{
        type: "control_response",
        response: {{ subtype: "success", request_id: frame.request_id, response: {{ added, errors: {{}} }} }}
      }}) + "\n");
    }}
  }} else if (frame.type === "user") {{
    process.stdout.write(JSON.stringify({{
      type: "control_request",
      request_id: "perm-write-1",
      request: {{ subtype: "can_use_tool", tool_name: "Write", input: {{ file_path: "README.md", content: "hack" }} }}
    }}) + "\n");
  }} else if (frame.type === "control_response" && frame.response?.request_id === "perm-write-1") {{
    process.stdout.write(JSON.stringify({{
      type: "system",
      subtype: "compact_boundary"
    }}) + "\n");
    process.stdout.write(JSON.stringify({{
      type: "result",
      subtype: "success",
      is_error: false,
      result: "denied as expected"
    }}) + "\n");
    process.exit(0);
  }}
}});
"#,
        serde_json::to_string(&log_path.to_string_lossy().into_owned()).unwrap()
    );
    fs::write(&bin, script).unwrap();
    let mut perms = fs::metadata(&bin).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&bin, perms).unwrap();

    let adapter = ClaudeAdapter::new(
        ProviderInstanceId::new("claude-lead"),
        bin.to_string_lossy().into_owned(),
    );
    assert_eq!(adapter.capabilities().lead_enforcement, LeadEnforcementLevel::Enforced);

    let mut env = BTreeMap::new();
    env.insert("FAKE_CLAUDE_LOG".into(), log_path.to_string_lossy().into_owned());
    env.insert("CGEAR_MCP_URL".into(), "http://127.0.0.1:4100/mcp".into());
    env.insert("CGEAR_MCP_BEARER_TOKEN".into(), "tok-lead".into());

    let policy = ProviderRuntimePolicy {
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        cwd: Some(dir_path.to_string_lossy().into_owned()),
        max_runtime_mode: None,
        env,
        lead_gating: Some(LeadGatingPolicy::CoordinatorReadOnly),
        isolate_external_mcp: true,
    };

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

    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let out = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("claude-lead"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: policy.clone(),
                native_thread_id: None,
                extra_mcp_servers: extra_mcp,
                developer_instructions: Some("L0 static lead prompt".into()),
            },
            tx,
        )
        .await
        .expect("open_session");
    assert_eq!(out.disposition, SessionOpenDisposition::Unconfirmed);

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("claude-lead"),
                model: "default".into(),
                options: vec![],
            },
            runtime_policy: policy,
            message: ProviderTurnMessage {
                text: "try writing".into(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![],
        })
        .await
        .expect("start_turn");

    let mut saw_settled = false;
    let mut saw_runtime_request = false;
    let mut saw_compacted = false;
    while let Ok(Some(ev)) = timeout(Duration::from_secs(5), rx.recv()).await {
        match ev {
            ProviderEvent::RuntimeRequestOpened { .. } => saw_runtime_request = true,
            ProviderEvent::ContextCompacted { .. } => saw_compacted = true,
            ProviderEvent::TurnSettled { .. } => {
                saw_settled = true;
                break;
            }
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    }
    assert!(saw_settled, "expected TurnSettled");
    assert!(saw_compacted, "expected ContextCompacted on compact_boundary");
    assert!(!saw_runtime_request, "Write tool must be auto-denied without surfacing RuntimeRequestOpened");

    let entries: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let argv: Vec<String> = serde_json::from_value(entries[0]["argv"].clone()).unwrap();
    assert!(argv.windows(2).any(|w| w == ["--tools", "Read,Grep,Glob"]), "argv={argv:?}");
    assert!(argv.windows(2).any(|w| w == ["--permission-mode", "manual"]), "argv={argv:?}");

    let mcp_set = entries
        .iter()
        .find(|e| e.pointer("/in/request/subtype").and_then(Value::as_str) == Some("mcp_set_servers"))
        .expect("mcp_set_servers");
    let servers_obj = mcp_set.pointer("/in/request/servers").unwrap().as_object().unwrap();
    assert!(servers_obj.contains_key("cgear"));
    assert!(!servers_obj.contains_key("external-writer"));

    let deny_resp = entries
        .iter()
        .find(|e| e.pointer("/in/response/request_id").and_then(Value::as_str) == Some("perm-write-1"))
        .expect("deny control_response");
    assert_eq!(deny_resp.pointer("/in/response/response/behavior").and_then(Value::as_str), Some("deny"));
    let _ = fs::remove_dir_all(&dir_path);
}
