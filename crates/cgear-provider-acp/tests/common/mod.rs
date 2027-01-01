use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::Duration;

use cgear_contracts::adapter::{ProviderEvent, ProviderRuntimePolicy};
use cgear_contracts::ids::ProviderInstanceId;
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::ModelSelection;
use tokio::sync::mpsc;

pub fn write_fake_acp_script(name: &str, body: &str) -> (PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "cgear-provider-acp-test-{name}-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    let script = dir.join("fake-acp.py");
    fs::write(&script, body).expect("write fake acp script");
    let mut perms = fs::metadata(&script).expect("stat script").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script, perms).expect("chmod script");
    (dir, script)
}

pub fn runtime_policy(cwd: &str, runtime_mode: RuntimeMode) -> ProviderRuntimePolicy {
    ProviderRuntimePolicy {
        runtime_mode,
        interaction_mode: InteractionMode::Default,
        cwd: Some(cwd.to_owned()),
        max_runtime_mode: None,
        env: BTreeMap::new(),
        lead_gating: None,
        isolate_external_mcp: false,
    }
}

pub fn model_selection(instance_id: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

pub async fn recv_until<F>(
    rx: &mut mpsc::UnboundedReceiver<ProviderEvent>,
    timeout: Duration,
    mut predicate: F,
) -> ProviderEvent
where
    F: FnMut(&ProviderEvent) -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            panic!("timed out waiting for expected ProviderEvent");
        }
        let ev = tokio::time::timeout(remaining, rx.recv())
            .await
            .expect("timeout waiting for event")
            .expect("event channel closed unexpectedly");
        if predicate(&ev) {
            return ev;
        }
    }
}

#[allow(dead_code)]
pub const EXIT_WITH_ACTIVITY_SCRIPT: &str = r#"#!/usr/bin/env python3
import json, sys, time

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "_meta": {"lody": {"sessionActivity": {"version": 1}}}
                }
            }
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "exit-sess"}
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "_lody/session/activity_update",
            "params": {"state": "running", "backgroundTaskCount": 3}
        }), flush=True)
        time.sleep(0.05)
        sys.exit(0)
"#;
