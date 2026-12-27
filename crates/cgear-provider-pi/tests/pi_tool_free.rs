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
async fn pi_tool_free_isolates_agent_dir_flags_policy_and_needs_no_session_file() {
    let dir = TempDir::new("cgear-pi-tool-free");
    let src_agent_dir = dir.path().join("src-agent");
    fs::create_dir_all(&src_agent_dir).unwrap();
    fs::write(src_agent_dir.join("auth.json"), r#"{"ok":true}"#).unwrap();
    fs::write(src_agent_dir.join("models.json"), r#"{"models":[]}"#).unwrap();
    fs::write(src_agent_dir.join("SYSTEM.md"), "SENTINEL_SYSTEM").unwrap();
    fs::write(src_agent_dir.join("APPEND_SYSTEM.md"), "SENTINEL_APPEND").unwrap();
    fs::write(src_agent_dir.join("settings.json"), r#"{"extensions":["bad.mjs"]}"#).unwrap();

    let args_file = dir.path().join("args.txt");
    let agent_snapshot = dir.path().join("agent-files.txt");
    let agent_dir_file = dir.path().join("agent-dir.txt");
    let bin = dir.path().join("fake-pi.sh");
    write_executable(
        &bin,
        r#"#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" > "$ARGS_OUT"
printf '%s' "$PI_CODING_AGENT_DIR" > "$AGENT_DIR_OUT"
ls -1 "$PI_CODING_AGENT_DIR" | sort > "$AGENT_FILES_OUT"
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
    env.insert(
        "AGENT_DIR_OUT".into(),
        agent_dir_file.to_string_lossy().into_owned(),
    );
    env.insert(
        "AGENT_FILES_OUT".into(),
        agent_snapshot.to_string_lossy().into_owned(),
    );
    env.insert(
        "PI_CODING_AGENT_DIR".into(),
        src_agent_dir.to_string_lossy().into_owned(),
    );
    let session_id = SessionId::generate();
    let thread_id = ThreadId::generate();
    let (tx, _rx) = mpsc::unbounded_channel();
    let out = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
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
                developer_instructions: Some("JSON only.".into()),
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
        "--agent-dir",
        "--system-prompt",
        "JSON only.",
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

    let agent_files: Vec<String> = fs::read_to_string(&agent_snapshot)
        .expect("agent files")
        .lines()
        .map(ToOwned::to_owned)
        .collect();
    assert_eq!(agent_files, vec!["auth.json", "models.json"]);

    let isolated_dir_path = fs::read_to_string(&agent_dir_file).expect("agent dir path");
    let isolated_path = Path::new(&isolated_dir_path);
    let dir_mode = fs::metadata(isolated_path)
        .expect("isolated dir metadata")
        .permissions()
        .mode()
        & 0o777;
    let auth_mode = fs::metadata(isolated_path.join("auth.json"))
        .expect("auth.json metadata")
        .permissions()
        .mode()
        & 0o777;
    let models_mode = fs::metadata(isolated_path.join("models.json"))
        .expect("models.json metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(dir_mode, 0o700, "isolated agent dir must be 0700, got {dir_mode:o}");
    assert_eq!(auth_mode, 0o600, "copied auth.json must be 0600, got {auth_mode:o}");
    assert_eq!(models_mode, 0o600, "copied models.json must be 0600, got {models_mode:o}");

    // Starting a non-tool-free turn on a tool-free session must be rejected.
    let mismatch = adapter
        .start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id,
            run_id: RunId::generate(),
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
                env: BTreeMap::new(),
                lead_gating: None,
                isolate_external_mcp: true,
            },
            message: ProviderTurnMessage {
                text: "try weaken".into(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![],
        })
        .await;
    assert!(mismatch.is_err(), "tool-free session must reject non-tool-free turn");

    adapter.close_session(&session_id).await.expect("close");
    let mut removed = false;
    for _ in 0..40 {
        if !Path::new(&isolated_dir_path).exists() {
            removed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(removed, "isolated agent dir must be cleaned up on close: {isolated_dir_path}");
}

#[tokio::test]
async fn pi_open_session_cancellation_kills_wrapper_and_sigterm_ignoring_descendant() {
    let dir = TempDir::new("cgear-pi-stall");
    let pid_file = dir.path().join("child.pid");
    let desc_pid_file = dir.path().join("desc.pid");
    let bin = dir.path().join("stalled-pi.sh");
    write_executable(
        &bin,
        r#"#!/usr/bin/env bash
set -euo pipefail
echo "$$" > "$PID_OUT"
(
  trap '' TERM
  sleep 60
) &
echo "$!" > "$DESC_PID_OUT"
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
    env.insert(
        "DESC_PID_OUT".into(),
        desc_pid_file.to_string_lossy().into_owned(),
    );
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

    let timed_out = tokio::time::timeout(Duration::from_millis(300), open_fut).await;
    assert!(timed_out.is_err(), "expected caller timeout during stalled get_state");

    let wrapper_pid: i32 = fs::read_to_string(&pid_file)
        .expect("wrapper pid")
        .trim()
        .parse()
        .expect("valid wrapper pid");
    let desc_pid: i32 = fs::read_to_string(&desc_pid_file)
        .expect("descendant pid")
        .trim()
        .parse()
        .expect("valid desc pid");

    let mut all_exited = false;
    for _ in 0..60 {
        if !pid_alive(wrapper_pid) && !pid_alive(desc_pid) {
            all_exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        all_exited,
        "both wrapper (pid={wrapper_pid}, alive={}) and SIGTERM-ignoring descendant (pid={desc_pid}, alive={}) must exit",
        pid_alive(wrapper_pid),
        pid_alive(desc_pid),
    );
}

#[tokio::test]
async fn pi_wrapper_exits_first_cancellation_still_kills_sigterm_ignoring_descendant() {
    let dir = TempDir::new("cgear-pi-wrap-exit");
    let pid_file = dir.path().join("wrapper.pid");
    let desc_pid_file = dir.path().join("desc.pid");
    let bin = dir.path().join("wrap-exit-pi.sh");
    write_executable(
        &bin,
        r#"#!/usr/bin/env bash
set -euo pipefail
echo "$$" > "$PID_OUT"
(
  trap '' TERM
  sleep 60
) &
echo "$!" > "$DESC_PID_OUT"
# Wrapper exits immediately while the SIGTERM-ignoring descendant keeps pipes open.
exit 0
"#,
    );

    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-wrap-exit"))
            .with_binary_path(bin.to_string_lossy())
            .with_extension_cache_dir(dir.path().join("ext-cache"))
            .with_request_timeout(Duration::from_secs(30)),
    );

    let mut env = BTreeMap::new();
    env.insert("PID_OUT".into(), pid_file.to_string_lossy().into_owned());
    env.insert(
        "DESC_PID_OUT".into(),
        desc_pid_file.to_string_lossy().into_owned(),
    );
    let (tx, _rx) = mpsc::unbounded_channel();
    let open_fut = adapter.open_session(
        ProviderOpenSessionInput {
            session_id: SessionId::generate(),
            thread_id: ThreadId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-wrap-exit"),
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

    // Wait briefly so wrapper exits FIRST while descendant remains alive.
    let timed_out = tokio::time::timeout(Duration::from_millis(350), open_fut).await;
    assert!(timed_out.is_err(), "expected caller timeout while descendant holds pipes");

    let wrapper_pid: i32 = fs::read_to_string(&pid_file)
        .expect("wrapper pid")
        .trim()
        .parse()
        .expect("valid wrapper pid");
    let desc_pid: i32 = fs::read_to_string(&desc_pid_file)
        .expect("descendant pid")
        .trim()
        .parse()
        .expect("valid desc pid");

    let mut all_exited = false;
    for _ in 0..80 {
        if !pid_alive(wrapper_pid) && !pid_alive(desc_pid) {
            all_exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        all_exited,
        "after wrapper exits first (pid={wrapper_pid}, alive={}), SIGTERM-ignoring descendant (pid={desc_pid}, alive={}) must exit",
        pid_alive(wrapper_pid),
        pid_alive(desc_pid),
    );
}

#[tokio::test]
async fn pi_wrapper_exits_first_under_empty_path_still_kills_descendant() {
    let dir = TempDir::new("cgear-pi-empty-path");
    let empty_bin = dir.path().join("empty-bin");
    fs::create_dir(&empty_bin).unwrap();
    let pid_file = dir.path().join("wrapper.pid");
    let desc_pid_file = dir.path().join("desc.pid");
    let bin = dir.path().join("wrap-exit-no-path.sh");
    write_executable(
        &bin,
        r#"#!/bin/bash
set -euo pipefail
echo "$$" > "$PID_OUT"
(
  trap '' TERM
  /bin/sleep 60
) &
echo "$!" > "$DESC_PID_OUT"
exit 0
"#,
    );

    let orig_path = std::env::var_os("PATH");
    struct PathGuard(Option<std::ffi::OsString>);
    impl Drop for PathGuard {
        fn drop(&mut self) {
            unsafe {
                match &self.0 {
                    Some(v) => std::env::set_var("PATH", v),
                    None => std::env::remove_var("PATH"),
                }
            }
        }
    }
    let _path_guard = PathGuard(orig_path);
    // SAFETY: integration tests run with `--test-threads=1` and PathGuard restores PATH on drop.
    unsafe {
        std::env::set_var("PATH", &empty_bin);
    }

    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-empty-path"))
            .with_binary_path(bin.to_string_lossy())
            .with_extension_cache_dir(dir.path().join("ext-cache"))
            .with_request_timeout(Duration::from_secs(30)),
    );

    let mut env = BTreeMap::new();
    env.insert("PID_OUT".into(), pid_file.to_string_lossy().into_owned());
    env.insert(
        "DESC_PID_OUT".into(),
        desc_pid_file.to_string_lossy().into_owned(),
    );
    let (tx, _rx) = mpsc::unbounded_channel();
    let open_fut = adapter.open_session(
        ProviderOpenSessionInput {
            session_id: SessionId::generate(),
            thread_id: ThreadId::generate(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-empty-path"),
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

    let timed_out = tokio::time::timeout(Duration::from_millis(350), open_fut).await;
    assert!(timed_out.is_err(), "expected caller timeout while descendant holds pipes");

    let wrapper_pid: i32 = fs::read_to_string(&pid_file)
        .expect("wrapper pid")
        .trim()
        .parse()
        .expect("valid wrapper pid");
    let desc_pid: i32 = fs::read_to_string(&desc_pid_file)
        .expect("descendant pid")
        .trim()
        .parse()
        .expect("valid desc pid");

    let mut all_exited = false;
    for _ in 0..80 {
        if !pid_alive(wrapper_pid) && !pid_alive(desc_pid) {
            all_exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        all_exited,
        "under empty PATH both wrapper (pid={wrapper_pid}, alive={}) and descendant (pid={desc_pid}, alive={}) must exit",
        pid_alive(wrapper_pid),
        pid_alive(desc_pid),
    );
}

#[tokio::test]
async fn pi_tool_free_rejects_fifo_and_oversized_credential_files_promptly() {
    let dir = TempDir::new("cgear-pi-fifo");
    let src_agent_dir = dir.path().join("src-agent");
    fs::create_dir_all(&src_agent_dir).unwrap();
    let fifo_path = src_agent_dir.join("models.json");
    let mkfifo_status = std::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .status()
        .expect("run mkfifo");
    assert!(mkfifo_status.success(), "mkfifo failed");

    let bin = dir.path().join("noop-pi.sh");
    write_executable(&bin, "#!/usr/bin/env bash\nexit 0\n");
    let adapter = PiProviderAdapter::new(
        PiAdapterConfig::new(ProviderInstanceId::new("pi-fifo"))
            .with_binary_path(bin.to_string_lossy())
            .with_extension_cache_dir(dir.path().join("ext-cache"))
            .with_request_timeout(Duration::from_secs(5)),
    );

    let before_dirs: std::collections::HashSet<_> = fs::read_dir(std::env::temp_dir())
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.file_name()))
        .filter(|n| n.to_string_lossy().starts_with("cgear-pi-agent-"))
        .collect();

    let mut env = BTreeMap::new();
    env.insert(
        "PI_CODING_AGENT_DIR".into(),
        src_agent_dir.to_string_lossy().into_owned(),
    );
    let (tx, _rx) = mpsc::unbounded_channel();
    let fifo_res = tokio::time::timeout(
        Duration::from_secs(2),
        adapter.open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-fifo"),
                    model: "default".into(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: Some(RuntimeMode::ApprovalRequired),
                    env: env.clone(),
                    lead_gating: Some(LeadGatingPolicy::ToolFreeInference),
                    isolate_external_mcp: true,
                },
                native_thread_id: None,
                extra_mcp_servers: vec![],
                developer_instructions: None,
            },
            tx,
        ),
    )
    .await
    .expect("FIFO credential check must not hang");
    assert!(fifo_res.is_err(), "FIFO models.json must be rejected");

    // Replace FIFO with oversized auth.json (> 1 MiB).
    fs::remove_file(&fifo_path).unwrap();
    fs::write(src_agent_dir.join("auth.json"), vec![b'a'; 1024 * 1024 + 1]).unwrap();
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let oversized_res = adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: ThreadId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-fifo"),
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
            tx2,
        )
        .await;
    assert!(oversized_res.is_err(), "oversized auth.json must be rejected");

    let after_dirs: std::collections::HashSet<_> = fs::read_dir(std::env::temp_dir())
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.file_name()))
        .filter(|n| n.to_string_lossy().starts_with("cgear-pi-agent-"))
        .collect();
    let leaked: Vec<_> = after_dirs.difference(&before_dirs).collect();
    assert!(leaked.is_empty(), "isolated agent temp dirs must not leak: {leaked:?}");
}

#[tokio::test]
async fn pi_catalog_preserves_distinct_pairs_and_rejects_ambiguous_slug_in_both_orders() {
    use cgear_provider_pi::models::{
        PiReportedModelLookup, find_reported_pi_model, lookup_reported_pi_model,
        parse_available_models,
    };

    for (label, models_json) in [
        (
            "org_first",
            r#"[{"provider":"org","id":"team/mini"},{"provider":"org/team","id":"mini"}]"#,
        ),
        (
            "org_team_first",
            r#"[{"provider":"org/team","id":"mini"},{"provider":"org","id":"team/mini"}]"#,
        ),
    ] {
        let data: serde_json::Value =
            serde_json::from_str(&format!(r#"{{"models":{models_json}}}"#)).unwrap();
        let parsed = parse_available_models(&data).expect("parse available models");
        assert_eq!(parsed.len(), 2, "{label}: both distinct (provider, id) pairs must be kept");
        assert_eq!(
            lookup_reported_pi_model("org/team/mini", &parsed),
            PiReportedModelLookup::Ambiguous,
            "{label}: ambiguous slug must be detected"
        );
        assert_eq!(
            lookup_reported_pi_model("org/team/mini:low", &parsed),
            PiReportedModelLookup::Ambiguous,
            "{label}: ambiguous slug with :thinking suffix must be detected"
        );
        assert_eq!(find_reported_pi_model("org/team/mini", &parsed), None);

        let dir = TempDir::new(&format!("cgear-pi-ambig-{label}"));
        let bin = dir.path().join("fake-pi.sh");
        write_executable(
            &bin,
            &format!(
                r#"#!/usr/bin/env bash
set -euo pipefail
while IFS= read -r line; do
  id="$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
  if [[ "$line" == *'"get_state"'* ]]; then
    printf '{{"id":"%s","type":"response","command":"get_state","success":true,"data":{{"sessionId":"s"}}}}\n' "$id"
  elif [[ "$line" == *'"get_available_models"'* ]]; then
    printf '{{"id":"%s","type":"response","command":"get_available_models","success":true,"data":{{"models":{models_json}}}}}\n' "$id"
  fi
done
"#
            ),
        );
        let adapter = PiProviderAdapter::new(
            PiAdapterConfig::new(ProviderInstanceId::new("pi-ambig"))
                .with_binary_path(bin.to_string_lossy())
                .with_extension_cache_dir(dir.path().join("ext-cache"))
                .with_request_timeout(Duration::from_secs(5)),
        );
        let _ = adapter.list_models().await.expect("list_models");
        assert_eq!(
            adapter.resolve_model_identity("org/team/mini"),
            None,
            "{label}: resolve_model_identity must return None for ambiguous slug"
        );
        assert_eq!(
            adapter.resolve_model_identity("org/team/mini:low"),
            None,
            "{label}: resolve_model_identity must return None for ambiguous slug with :low"
        );

        let (tx, _rx) = mpsc::unbounded_channel();
        let open_res = adapter
            .open_session(
                ProviderOpenSessionInput {
                    session_id: SessionId::generate(),
                    thread_id: ThreadId::generate(),
                    model_selection: ModelSelection {
                        instance_id: ProviderInstanceId::new("pi-ambig"),
                        model: "org/team/mini".into(),
                        options: vec![],
                    },
                    runtime_policy: ProviderRuntimePolicy {
                        runtime_mode: RuntimeMode::ApprovalRequired,
                        interaction_mode: InteractionMode::Default,
                        cwd: Some(dir.path().to_string_lossy().into_owned()),
                        max_runtime_mode: Some(RuntimeMode::ApprovalRequired),
                        env: BTreeMap::new(),
                        lead_gating: Some(LeadGatingPolicy::ToolFreeInference),
                        isolate_external_mcp: true,
                    },
                    native_thread_id: None,
                    extra_mcp_servers: vec![],
                    developer_instructions: None,
                },
                tx,
            )
            .await;
        assert!(open_res.is_err(), "{label}: ambiguous tool-free model must fail closed");
    }
}

#[tokio::test]
async fn pi_tool_free_compares_structured_model_ref_and_confirms_set_model() {
    for (mode, expect_ok, expect_prompts) in [
        ("confirm_direct", true, 1usize),
        ("confirm_via_get_state", true, 1usize),
        ("refuse_wrong_provider", false, 0usize),
        ("set_model_error", false, 0usize),
    ] {
        let dir = TempDir::new(&format!("cgear-pi-struct-{mode}"));
        let log_file = dir.path().join("rpc.log");
        let bin = dir.path().join("fake-pi.sh");
        write_executable(
            &bin,
            r#"#!/usr/bin/env bash
set -euo pipefail
switched=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$RPC_LOG"
  id="$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
  if [[ "$line" == *'"get_available_models"'* ]]; then
    printf '{"id":"%s","type":"response","command":"get_available_models","success":true,"data":{"models":[{"provider":"verify","id":"team/mini"}]}}\n' "$id"
  elif [[ "$line" == *'"get_state"'* ]]; then
    if [[ "$switched" == "1" ]]; then
      printf '{"id":"%s","type":"response","command":"get_state","success":true,"data":{"sessionId":"ephem","model":{"provider":"verify","id":"team/mini"}}}\n' "$id"
    else
      printf '{"id":"%s","type":"response","command":"get_state","success":true,"data":{"sessionId":"ephem","model":{"provider":"verify/team","id":"mini"}}}\n' "$id"
    fi
  elif [[ "$line" == *'"set_model"'* ]]; then
    case "$SET_MODE" in
      confirm_direct)
        switched=1
        printf '{"id":"%s","type":"response","command":"set_model","success":true,"data":{"provider":"verify","id":"team/mini"}}\n' "$id"
        ;;
      confirm_via_get_state)
        switched=1
        printf '{"id":"%s","type":"response","command":"set_model","success":true,"data":{}}\n' "$id"
        ;;
      refuse_wrong_provider)
        printf '{"id":"%s","type":"response","command":"set_model","success":true,"data":{"provider":"verify/team","id":"mini"}}\n' "$id"
        ;;
      set_model_error)
        printf '{"id":"%s","type":"response","command":"set_model","success":false,"error":"model denied"}\n' "$id"
        ;;
    esac
  elif [[ "$line" == *'"prompt"'* ]]; then
    printf '{"id":"%s","type":"response","command":"prompt","success":true,"data":{}}\n' "$id"
    printf '{"type":"agent_end","messages":[]}\n'
  fi
done
"#,
        );

        let adapter = PiProviderAdapter::new(
            PiAdapterConfig::new(ProviderInstanceId::new("pi-struct"))
                .with_binary_path(bin.to_string_lossy())
                .with_extension_cache_dir(dir.path().join("ext-cache"))
                .with_request_timeout(Duration::from_secs(5)),
        );
        let mut env = BTreeMap::new();
        env.insert("RPC_LOG".into(), log_file.to_string_lossy().into_owned());
        env.insert("SET_MODE".into(), mode.to_owned());

        let session_id = SessionId::generate();
        let thread_id = ThreadId::generate();
        let (tx, mut rx) = mpsc::unbounded_channel();
        adapter
            .open_session(
                ProviderOpenSessionInput {
                    session_id: session_id.clone(),
                    thread_id: thread_id.clone(),
                    model_selection: ModelSelection {
                        instance_id: ProviderInstanceId::new("pi-struct"),
                        model: "verify/team/mini".into(),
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
            )
            .await
            .expect("open succeeds with unambiguous catalog entry");

        let turn_res = adapter
            .start_turn(ProviderStartTurnInput {
                session_id: session_id.clone(),
                thread_id,
                run_id: RunId::generate(),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi-struct"),
                    model: "verify/team/mini".into(),
                    options: vec![],
                },
                runtime_policy: ProviderRuntimePolicy {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    max_runtime_mode: Some(RuntimeMode::ApprovalRequired),
                    env: BTreeMap::new(),
                    lead_gating: Some(LeadGatingPolicy::ToolFreeInference),
                    isolate_external_mcp: true,
                },
                message: ProviderTurnMessage {
                    text: "Generate onboarding".into(),
                    sender_thread_id: None,
                    created_by: Actor::System,
                    creation_source: CreationSource::Server,
                },
                attachments: vec![],
            })
            .await;

        assert_eq!(turn_res.is_ok(), expect_ok, "{mode}: turn_res={turn_res:?}");
        if expect_ok {
            tokio::time::timeout(Duration::from_secs(3), async {
                while let Some(ev) = rx.recv().await {
                    if matches!(ev, ProviderEvent::TurnSettled { .. }) {
                        break;
                    }
                }
            })
            .await
            .expect("expected TurnSettled after prompt");
        } else {
            // Give the subprocess a brief chance to log any erroneously sent prompt before close.
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let log = fs::read_to_string(&log_file).unwrap_or_default();
        assert!(
            log.contains(r#""type":"set_model""#)
                && log.contains(r#""provider":"verify""#)
                && log.contains(r#""modelId":"team/mini""#),
            "{mode}: must call set_model with structured (verify, team/mini); log:\n{log}"
        );
        let prompt_count = log.lines().filter(|l| l.contains(r#""type":"prompt""#)).count();
        assert_eq!(prompt_count, expect_prompts, "{mode}: unexpected prompt count; log:\n{log}");

        adapter.close_session(&session_id).await.expect("close");
    }
}
