#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use cgear_contracts::*;
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter};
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

fn write_executable(path: &Path, body: &str) {
    fs::write(path, body).expect("write fake pi");
    let mut perms = fs::metadata(path).expect("metadata").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms).expect("chmod");
}

fn pid_alive(pid: i32) -> bool {
    let stat_path = format!("/proc/{pid}/stat");
    if let Ok(stat) = fs::read_to_string(&stat_path) {
        if let Some(after_comm) = stat.rsplit_once(") ").map(|(_, rest)| rest) {
            return !after_comm.starts_with('Z');
        }
        return true;
    }
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[tokio::test]
async fn pi_tool_free_passes_isolation_flags_and_needs_no_session_file() {
    let dir = TempDir::new("cgear-pi-tool-free");
    let args_file = dir.path().join("args.txt");
    let bin = dir.path().join("fake-pi.sh");
    write_executable(
        &bin,
        r#"#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" > "$ARGS_OUT"
while IFS= read -r line; do
  if [[ "$line" == *'"get_state"'* ]]; then
    id="$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
    printf '{"id":"%s","type":"response","command":"get_state","success":true,"data":{"sessionId":"ephemeral"}}\n' "$id"
  fi
done
"#,
    );

    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-tf"))
            .with_binary_path(bin.to_string_lossy())
            .with_extension_cache_dir(dir.path().join("ext-cache"))
            .with_extra_args(vec!["--tools".into(), "bash".into()])
            .with_request_timeout(Duration::from_secs(5)),
    );
    assert!(adapter.supports_tool_free_mode());

    let mut env = BTreeMap::new();
    env.insert("ARGS_OUT".into(), args_file.to_string_lossy().into_owned());
    let session_id = SessionId::generate();
    let (tx, _rx) = mpsc::unbounded_channel();
    let out = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-tf"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: Some(RuntimeMode::ApprovalRequired),
                    env,
                    lead_gating: Some(LeadGatingPolicy::ToolFreeInference),
                    isolate_external_mcp: true,
                },
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: Some("ignored in tool-free".into()),
            },
            tx,
        )
        .await
        .expect("tool-free open succeeds without sessionFile");
    assert!(out.native_thread_id.starts_with("ephemeral-"));

    let recorded = fs::read_to_string(&args_file).expect("args recorded");
    let args: Vec<&str> = recorded.lines().collect();
    for required in [
        "--mode",
        "rpc",
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--no-approve",
    ] {
        assert!(args.contains(&required), "missing flag {required} in {args:?}");
    }
    assert!(!args.contains(&"--extension"), "must not pass --extension in {args:?}");
    assert!(!args.contains(&"--tools"), "must strip extra_args --tools in {args:?}");

    adapter.close_session(&session_id).await.expect("close");
}

#[tokio::test]
async fn pi_open_session_cancellation_during_stalled_get_state_kills_child_pid() {
    let dir = TempDir::new("cgear-pi-stall");
    let pid_file = dir.path().join("child.pid");
    let bin = dir.path().join("stalled-pi.sh");
    write_executable(
        &bin,
        r#"#!/usr/bin/env bash
set -euo pipefail
echo "$$" > "$PID_OUT"
# Ignore get_state and sleep forever until killed.
sleep 60
"#,
    );

    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-stall"))
            .with_binary_path(bin.to_string_lossy())
            .with_extension_cache_dir(dir.path().join("ext-cache"))
            .with_request_timeout(Duration::from_secs(30)),
    );

    let mut env = BTreeMap::new();
    env.insert("PID_OUT".into(), pid_file.to_string_lossy().into_owned());
    let (tx, _rx) = mpsc::unbounded_channel();
    let open_fut = adapter.open_session(
        ProviderOpenSessionInput {
            session_id: SessionId::generate(),
            thread_id: ThreadId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-stall"),
                model: "default".into(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                cwd: Some(dir.path().to_string_lossy().into_owned()),
                max_runtime_mode: Some(RuntimeMode::ApprovalRequired),
                env,
                lead_gating: Some(LeadGatingPolicy::ToolFreeInference),
                isolate_external_mcp: true,
            },
            native_thread_id: None,
            extra_mcp_servers: vec![],
            developer_instructions: None,
        },
        tx,
    );

    let timed_out = tokio::time::timeout(Duration::from_millis(250), open_fut).await;
    assert!(timed_out.is_err(), "expected caller timeout during stalled get_state");

    let pid_text = fs::read_to_string(&pid_file).expect("fake pi should have written PID");
    let pid: i32 = pid_text.trim().parse().expect("valid pid");

    let mut exited = false;
    for _ in 0..40 {
        if !pid_alive(pid) {
            exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(exited, "stalled Pi child process (pid={pid}) must exit when open_session is dropped");
}
