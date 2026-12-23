use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    AuthScope, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind,
    ProviderInstanceDescriptor, ProviderInstanceId, ProviderInterruptTurnInput,
    ProviderModelInfo, ProviderOpenSessionInput, ProviderRespondRequestInput,
    ProviderSessionCapabilities, ProviderStartTurnInput, ProviderStatus, ProviderSteerTurnInput,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities,
    RuntimeMode, RuntimePolicyEnforcement, ServerSettings, SessionId,
};
use cgear_core::effect_worker::{
    ProviderInstanceRebuilder, ProviderRefreshError, RebuiltProviderInstance, RegisteredProvider,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_provider_antigravity::{AntigravityAdapterConfig, AntigravityProviderAdapter};
use cgear_provider_codex::{CodexAdapterConfig, CodexProviderAdapter};
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use cgear_server::provider_config::{
    AGY_GEMINI_DIR_ENV, ANTIGRAVITY_INSTANCE_ID, CODEX_INSTANCE_ID, PI_INSTANCE_ID,
    normalize_optional_setting_path, resolve_antigravity_config, resolve_codex_config,
    resolve_pi_config, sanitize_server_settings_paths,
};
use cgear_server::{
    AntigravityLaunchSpec, AppState, CodexLaunchSpec, ConfiguredProviderRebuilder, PiLaunchSpec,
    ProviderLaunchSpec, start_server,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn write_executable_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, body).expect("write script");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).expect("stat script").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod script");
    }
    path
}

fn fake_pi_script(model_id: &str, log_path: &Path) -> String {
    let log = log_path.display();
    format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "${{1:-}}" == "--version" ]]; then
  echo "pi 0.99.0-{model_id}"
  exit 0
fi
printf 'args=%s\nenv=%s\n' "$*" "${{CGEAR_TEST_CUSTOM_ENV:-}}" >> "{log}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  if [[ "$line" == *'"get_state"'* ]]; then
    printf '{{"type":"response","id":"%s","command":"get_state","success":true,"data":{{"model":{{"provider":"mock","id":"%s","name":"%s"}}}}}}\n' "$id" "{model_id}" "{model_id}"
  elif [[ "$line" == *'"get_available_models"'* ]]; then
    printf '{{"type":"response","id":"%s","command":"get_available_models","success":true,"data":{{"models":[{{"provider":"mock","id":"%s","name":"%s"}}]}}}}\n' "$id" "{model_id}" "{model_id}"
  else
    printf '{{"type":"response","id":"%s","command":"unknown","success":true,"data":{{}}}}\n' "$id"
  fi
done
"#,
    )
}

fn fake_codex_script(version_line: &str, log_path: &Path) -> String {
    let log = log_path.display();
    format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "${{1:-}}" == "--version" ]]; then
  echo "{version_line}"
  exit 0
fi
printf 'args=%s\nenv=%s\n' "$*" "${{CGEAR_TEST_CUSTOM_ENV:-}}" >> "{log}"
exit 0
"#,
    )
}

fn fake_agy_script(version_line: &str, log_path: &Path) -> String {
    let log = log_path.display();
    format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "${{1:-}}" == "--version" ]]; then
  echo "{version_line}"
  exit 0
fi
printf 'args=%s\ngemini_home=%s\nenv=%s\n' "$*" "${{GEMINI_HOME:-}}" "${{CGEAR_TEST_CUSTOM_ENV:-}}" >> "{log}"
exit 0
"#,
    )
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect server");
    let body_str = body.map(|v| serde_json::to_string(v).unwrap()).unwrap_or_default();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n"
    );
    if let Some(token) = token {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body_str.len()));
    }
    req.push_str("\r\n");
    req.push_str(&body_str);
    stream.write_all(req.as_bytes()).await.expect("write req");
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.expect("read resp");
    let text = String::from_utf8_lossy(&resp).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").expect("http separator");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status code");
    (status, body.to_owned())
}

fn issue_token(db: &Arc<Mutex<Database>>, label: &str, scopes: Vec<AuthScope>) -> String {
    issue_with_mode(db, label, scopes, RuntimeMode::FullAccess)
}

fn issue_with_mode(db: &Arc<Mutex<Database>>, label: &str, scopes: Vec<AuthScope>, mode: RuntimeMode) -> String {
    let mut guard = db.lock().unwrap();
    let invite = create_invite(&mut guard, Some(label.to_owned()), scopes, mode, 600)
        .expect("create invite");
    let req = cgear_contracts::PairingExchangeRequest {
        code: invite.code,
        device_label: label.to_owned(),
        device_os: None,
        device_type: None,
    };
    let env = cgear_contracts::EnvironmentDescriptor {
        environment_id: cgear_contracts::EnvironmentId::new("env_test"),
        name: "test".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: 1,
        listen_addr: "127.0.0.1:0".to_owned(),
        requires_pairing: true,
        providers: Vec::new(),
    };
    exchange_invite(&mut guard, &req, env)
        .expect("exchange invite")
        .access_token
}

fn stub_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: false,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: false,
            supports_queued_messages: false,
            emits_turn_started: true,
            emits_turn_completed: true,
        },
        streaming: ProviderStreamingCapabilities {
            streams_assistant_text: true,
            streams_reasoning: false,
            streams_tool_output: false,
        },
        tools: ProviderToolCapabilities {
            emits_tool_started: false,
            emits_tool_completed: false,
            supports_mcp_tools: false,
        },
        approvals: ProviderApprovalCapabilities {
            supports_command_approval: false,
            supports_file_change_approval: false,
            supports_structured_questions: false,
        },
        runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
    }
}

struct StubAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    label: String,
    alive: AtomicBool,
}

impl StubAdapter {
    fn new(id: &str, driver: ProviderDriverKind, label: &str) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(id),
            driver,
            label: label.to_owned(),
            alive: AtomicBool::new(true),
        }
    }
}

#[async_trait]
impl ProviderAdapter for StubAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        self.driver
    }

    fn capabilities(&self) -> ProviderCapabilities {
        stub_capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: self.label.clone(),
            label: Some(self.label.clone()),
            description: None,
            options: Vec::new(),
            context_window: None,
            is_default: Some(true),
        }])
    }

    async fn open_session(
        &self,
        _input: ProviderOpenSessionInput,
        _events: tokio::sync::mpsc::UnboundedSender<cgear_contracts::ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        Ok(format!("native-{}", self.label))
    }

    async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        if self.alive.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(ProviderAdapterError::SessionClosed("closed".to_owned()))
        }
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn interrupt_turn(
        &self,
        _input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn respond_to_request(
        &self,
        _input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        self.alive.store(false, Ordering::SeqCst);
        Ok(())
    }
}

enum ScriptedOutcome {
    ReplaceWith {
        id: String,
        driver: ProviderDriverKind,
        label: String,
        delay: Duration,
    },
    Fail(ProviderRefreshError),
}

struct ScriptedRebuilder {
    outcomes: Arc<Mutex<BTreeMap<String, Vec<ScriptedOutcome>>>>,
    calls: Arc<AtomicUsize>,
    in_flight_a: Arc<AtomicUsize>,
    max_in_flight_a: Arc<AtomicUsize>,
    b_finished_during_a: Arc<AtomicBool>,
    a_entered: Arc<tokio::sync::Notify>,
}

#[async_trait]
impl ProviderInstanceRebuilder for ScriptedRebuilder {
    fn manages_instance(&self, _instance_id: &ProviderInstanceId) -> bool {
        true
    }

    async fn rebuild_instance(
        &self,
        current: &RegisteredProvider,
        _settings: &ServerSettings,
    ) -> Result<RebuiltProviderInstance, ProviderRefreshError> {
        let id = current.adapter.instance_id().as_str().to_owned();
        self.calls.fetch_add(1, Ordering::SeqCst);
        let outcome = self
            .outcomes
            .lock()
            .unwrap()
            .get_mut(&id)
            .and_then(|q| if q.is_empty() { None } else { Some(q.remove(0)) })
            .expect("scripted outcome");

        if id == "inst-a" {
            let cur = self.in_flight_a.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight_a.fetch_max(cur, Ordering::SeqCst);
            self.a_entered.notify_waiters();
        }
        let result = match outcome {
            ScriptedOutcome::ReplaceWith {
                id: next_id,
                driver,
                label,
                delay,
            } => {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                if id == "inst-b" && self.in_flight_a.load(Ordering::SeqCst) > 0 {
                    self.b_finished_during_a.store(true, Ordering::SeqCst);
                }
                let adapter = Arc::new(StubAdapter::new(&next_id, driver, &label));
                let models = adapter.list_models().await.unwrap();
                Ok(RebuiltProviderInstance {
                    adapter: adapter.clone(),
                    display_name: current.display_name.clone(),
                    enabled: current.enabled,
                    descriptor: ProviderInstanceDescriptor {
                        instance_id: ProviderInstanceId::new(next_id),
                        driver,
                        display_name: current.display_name.clone(),
                        enabled: current.enabled,
                        status: ProviderStatus::Ready,
                        capabilities: stub_capabilities(),
                        models,
                    },
                })
            }
            ScriptedOutcome::Fail(err) => Err(err),
        };
        if id == "inst-a" {
            self.in_flight_a.fetch_sub(1, Ordering::SeqCst);
        }
        result
    }
}

#[test]
fn config_precedence_and_sanitization() {
    let dir = TempDir::new("a52-precedence");
    let launch_profile = dir.path().join("launch-profile");
    let env_profile = dir.path().join("env-profile");
    let saved_profile = dir.path().join("saved-profile");
    std::fs::create_dir_all(&launch_profile).unwrap();
    std::fs::create_dir_all(&env_profile).unwrap();
    std::fs::create_dir_all(&saved_profile).unwrap();

    // Sanitization rules.
    let mut bad = ServerSettings {
        pi_bin: Some("--eval".to_owned()),
        ..Default::default()
    };
    assert!(sanitize_server_settings_paths(&mut bad).is_err());
    assert!(normalize_optional_setting_path("piBin", Some("pi\0bin".to_owned()), true).is_err());
    assert!(normalize_optional_setting_path("piBin", Some("pi\nbin".to_owned()), true).is_err());
    assert_eq!(
        normalize_optional_setting_path("piBin", Some("   ".to_owned()), true).unwrap(),
        None
    );

    let mut env = BTreeMap::new();
    env.insert("CUSTOM_KEY".to_owned(), "keep-val".to_owned());

    // Pi: saved applies when no launch override; launch args & env preserved.
    let settings = ServerSettings {
        pi_bin: Some("  /saved/pi  ".to_owned()),
        codex_bin: Some("/saved/codex".to_owned()),
        agy_bin: Some("/saved/agy".to_owned()),
        agy_gemini_dir: Some(saved_profile.to_string_lossy().into_owned()),
        ..Default::default()
    };
    let pi_spec = PiLaunchSpec::from_startup(
        ProviderInstanceId::new(PI_INSTANCE_ID),
        None,
        dir.path().join("pi-ext"),
    )
    .with_extra_args(vec!["--flag".to_owned()])
    .with_env(env.clone());
    let pi_cfg = resolve_pi_config(&pi_spec, &settings).expect("resolve pi");
    assert_eq!(pi_cfg.binary_path, "/saved/pi");
    assert_eq!(pi_cfg.extra_args, vec!["--flag"]);
    assert_eq!(pi_cfg.env.get("CUSTOM_KEY").map(String::as_str), Some("keep-val"));

    // Pi: launch override wins over saved setting.
    let pi_pinned = PiLaunchSpec {
        launch_binary_override: Some("/launch/pi".to_owned()),
        ..pi_spec
    };
    let pi_pinned_cfg = resolve_pi_config(&pi_pinned, &settings).expect("resolve pinned pi");
    assert_eq!(pi_pinned_cfg.binary_path, "/launch/pi");
    assert_eq!(pi_pinned_cfg.extra_args, vec!["--flag"]);

    // Secondary Pi instance ignores global ServerSettings.pi_bin.
    let pi_secondary = PiLaunchSpec::from_startup(
        ProviderInstanceId::new("pi-work"),
        None,
        dir.path().join("pi-ext-2"),
    )
    .with_default_binary("/dedicated/pi");
    let pi_secondary_cfg = resolve_pi_config(&pi_secondary, &settings).expect("resolve secondary");
    assert_eq!(pi_secondary_cfg.binary_path, "/dedicated/pi");

    // Codex: launch override wins; saved applies when unpinned.
    let codex_unpinned = CodexLaunchSpec::from_startup(
        ProviderInstanceId::new(CODEX_INSTANCE_ID),
        None,
    )
    .with_extra_args(vec!["--codex-arg".to_owned()])
    .with_env(env.clone());
    assert_eq!(
        resolve_codex_config(&codex_unpinned, &settings).unwrap().binary_path,
        "/saved/codex"
    );
    let codex_pinned = CodexLaunchSpec {
        launch_binary_override: Some("/launch/codex".to_owned()),
        ..codex_unpinned
    };
    let codex_pinned_cfg = resolve_codex_config(&codex_pinned, &settings).unwrap();
    assert_eq!(codex_pinned_cfg.binary_path, "/launch/codex");
    assert_eq!(codex_pinned_cfg.extra_args, vec!["--codex-arg"]);

    // Antigravity: launch override > custom env CGEAR_AGY_GEMINI_DIR > saved agyGeminiDir.
    let agy_from_saved = AntigravityLaunchSpec::from_startup(
        ProviderInstanceId::new(ANTIGRAVITY_INSTANCE_ID),
        None,
        None,
    )
    .with_env(env.clone());
    assert_eq!(
        resolve_antigravity_config(&agy_from_saved, &settings)
            .unwrap()
            .gemini_dir
            .as_deref(),
        Some(saved_profile.as_path())
    );

    let mut env_with_gemini = env.clone();
    env_with_gemini.insert(
        AGY_GEMINI_DIR_ENV.to_owned(),
        env_profile.to_string_lossy().into_owned(),
    );
    let agy_from_env = AntigravityLaunchSpec::from_startup(
        ProviderInstanceId::new(ANTIGRAVITY_INSTANCE_ID),
        None,
        None,
    )
    .with_env(env_with_gemini);
    assert_eq!(
        resolve_antigravity_config(&agy_from_env, &settings)
            .unwrap()
            .gemini_dir
            .as_deref(),
        Some(env_profile.as_path())
    );

    let agy_from_launch = AntigravityLaunchSpec {
        launch_gemini_dir_override: Some(launch_profile.clone()),
        ..agy_from_env
    };
    assert_eq!(
        resolve_antigravity_config(&agy_from_launch, &settings)
            .unwrap()
            .gemini_dir
            .as_deref(),
        Some(launch_profile.as_path())
    );

    // Non-directory file rejected for gemini_dir.
    let regular_file = dir.path().join("not-a-dir");
    std::fs::write(&regular_file, b"hi").unwrap();
    let bad_settings = ServerSettings {
        agy_gemini_dir: Some(regular_file.to_string_lossy().into_owned()),
        ..Default::default()
    };
    assert!(matches!(
        resolve_antigravity_config(&agy_from_saved, &bad_settings),
        Err(ProviderRefreshError::InvalidConfig { .. })
    ));
}

#[tokio::test]
async fn registry_isolates_instances_preserves_on_failure_and_serializes_same_instance() {
    let registry = ProviderRegistry::new();
    let id_a = ProviderInstanceId::new("inst-a");
    let id_b = ProviderInstanceId::new("inst-b");

    let old_a = Arc::new(StubAdapter::new("inst-a", ProviderDriverKind::Pi, "a-v1"));
    let old_b = Arc::new(StubAdapter::new("inst-b", ProviderDriverKind::Codex, "b-v1"));
    registry.register(old_a.clone(), "A", true);
    registry.register(old_b.clone(), "B", true);

    // Without a rebuilder, refresh_instance_with_settings returns ReconfigureUnavailable.
    let err = registry
        .refresh_instance_with_settings(&id_a, &ServerSettings::default())
        .await
        .unwrap_err();
    assert!(matches!(err, ProviderRefreshError::ReconfigureUnavailable { .. }));
    assert!(Arc::ptr_eq(&registry.get(&id_a).unwrap().adapter, &(old_a.clone() as Arc<dyn ProviderAdapter>)));

    let outcomes = Arc::new(Mutex::new(BTreeMap::new()));
    let rebuilder = Arc::new(ScriptedRebuilder {
        outcomes: outcomes.clone(),
        calls: Arc::new(AtomicUsize::new(0)),
        in_flight_a: Arc::new(AtomicUsize::new(0)),
        max_in_flight_a: Arc::new(AtomicUsize::new(0)),
        b_finished_during_a: Arc::new(AtomicBool::new(false)),
        a_entered: Arc::new(tokio::sync::Notify::new()),
    });
    registry.set_instance_rebuilder(rebuilder.clone());

    // Failure, instance mismatch, and driver mismatch all leave old_a intact.
    {
        let mut q = outcomes.lock().unwrap();
        q.insert(
            "inst-a".to_owned(),
            vec![
                ScriptedOutcome::Fail(ProviderRefreshError::ProbeFailed {
                    instance_id: id_a.clone(),
                    reason: "boom".to_owned(),
                }),
                ScriptedOutcome::ReplaceWith {
                    id: "other".to_owned(),
                    driver: ProviderDriverKind::Pi,
                    label: "wrong-id".to_owned(),
                    delay: Duration::ZERO,
                },
                ScriptedOutcome::ReplaceWith {
                    id: "inst-a".to_owned(),
                    driver: ProviderDriverKind::Codex,
                    label: "wrong-driver".to_owned(),
                    delay: Duration::ZERO,
                },
            ],
        );
    }
    assert!(matches!(
        registry.refresh_instance_with_settings(&id_a, &ServerSettings::default()).await,
        Err(ProviderRefreshError::ProbeFailed { .. })
    ));
    assert!(matches!(
        registry.refresh_instance_with_settings(&id_a, &ServerSettings::default()).await,
        Err(ProviderRefreshError::InstanceMismatch { .. })
    ));
    assert!(matches!(
        registry.refresh_instance_with_settings(&id_a, &ServerSettings::default()).await,
        Err(ProviderRefreshError::DriverMismatch { .. })
    ));
    assert!(Arc::ptr_eq(&registry.get(&id_a).unwrap().adapter, &(old_a.clone() as Arc<dyn ProviderAdapter>)));
    assert!(Arc::ptr_eq(&registry.get(&id_b).unwrap().adapter, &(old_b.clone() as Arc<dyn ProviderAdapter>)));

    // Unknown instance returns NotFound.
    assert!(matches!(
        registry
            .refresh_instance_with_settings(&ProviderInstanceId::new("missing"), &ServerSettings::default())
            .await,
        Err(ProviderRefreshError::NotFound(_))
    ));

    // Concurrent refreshes on inst-a serialize while inst-b proceeds unblocked.
    {
        let mut q = outcomes.lock().unwrap();
        q.insert(
            "inst-a".to_owned(),
            vec![
                ScriptedOutcome::ReplaceWith {
                    id: "inst-a".to_owned(),
                    driver: ProviderDriverKind::Pi,
                    label: "a-v2".to_owned(),
                    delay: Duration::from_millis(120),
                },
                ScriptedOutcome::ReplaceWith {
                    id: "inst-a".to_owned(),
                    driver: ProviderDriverKind::Pi,
                    label: "a-v3".to_owned(),
                    delay: Duration::from_millis(10),
                },
            ],
        );
        q.insert(
            "inst-b".to_owned(),
            vec![ScriptedOutcome::ReplaceWith {
                id: "inst-b".to_owned(),
                driver: ProviderDriverKind::Codex,
                label: "b-v2".to_owned(),
                delay: Duration::ZERO,
            }],
        );
    }

    let reg1 = registry.clone();
    let reg2 = registry.clone();
    let reg_b = registry.clone();
    let a_entered = rebuilder.a_entered.clone();
    let id_a1 = id_a.clone();
    let id_a2 = id_a.clone();
    let id_b1 = id_b.clone();

    let t1 = tokio::spawn(async move {
        reg1.refresh_instance_with_settings(&id_a1, &ServerSettings::default()).await
    });
    a_entered.notified().await;
    let t2 = tokio::spawn(async move {
        reg2.refresh_instance_with_settings(&id_a2, &ServerSettings::default()).await
    });
    let tb = tokio::spawn(async move {
        reg_b.refresh_instance_with_settings(&id_b1, &ServerSettings::default()).await
    });

    let r_b = tb.await.unwrap().expect("b refresh");
    let r1 = t1.await.unwrap().expect("a1 refresh");
    let r2 = t2.await.unwrap().expect("a2 refresh");
    assert_eq!(r1.models[0].id, "a-v2");
    assert_eq!(r2.models[0].id, "a-v3");
    assert_eq!(r_b.models[0].id, "b-v2");
    assert_eq!(rebuilder.max_in_flight_a.load(Ordering::SeqCst), 1);
    assert!(rebuilder.b_finished_during_a.load(Ordering::SeqCst));

    // Active session handle captured before replacement remains usable.
    assert!(old_a.alive.load(Ordering::SeqCst));
    assert_eq!(
        old_a.list_models().await.unwrap()[0].id,
        "a-v1"
    );
    assert_eq!(
        registry.get(&id_a).unwrap().adapter.list_models().await.unwrap()[0].id,
        "a-v3"
    );
}

#[tokio::test]
async fn http_provider_settings_refresh_end_to_end() {
    let dir = TempDir::new("a52-http");
    let pi_v1_log = dir.path().join("pi-v1.log");
    let pi_v2_log = dir.path().join("pi-v2.log");
    let pi_sec_log = dir.path().join("pi-sec.log");
    let codex_log = dir.path().join("codex.log");
    let agy_v1_log = dir.path().join("agy-v1.log");
    let agy_v2_log = dir.path().join("agy-v2.log");
    let agy_profile = dir.path().join("agy-profile");
    std::fs::create_dir_all(&agy_profile).unwrap();

    let pi_v1 = write_executable_script(dir.path(), "pi-v1", &fake_pi_script("pi-model-v1", &pi_v1_log));
    let pi_v2 = write_executable_script(dir.path(), "pi-v2", &fake_pi_script("pi-model-v2", &pi_v2_log));
    let pi_sec = write_executable_script(dir.path(), "pi-sec", &fake_pi_script("pi-model-sec", &pi_sec_log));
    let codex_v1 = write_executable_script(dir.path(), "codex-v1", &fake_codex_script("codex-cli 0.179.0", &codex_log));
    let agy_v1 = write_executable_script(dir.path(), "agy-v1", &fake_agy_script("1.5.1", &agy_v1_log));
    let agy_v2 = write_executable_script(dir.path(), "agy-v2", &fake_agy_script("1.5.2", &agy_v2_log));

    let pi_nonexec = dir.path().join("pi-nonexec");
    std::fs::write(&pi_nonexec, "#!/usr/bin/env bash\necho pi 1.0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&pi_nonexec).unwrap().permissions();
        perms.set_mode(0o644);
        std::fs::set_permissions(&pi_nonexec, perms).unwrap();
    }
    let pi_fail_exit = write_executable_script(dir.path(), "pi-fail-exit", "#!/usr/bin/env bash\nexit 1\n");
    let pi_hang = write_executable_script(dir.path(), "pi-hang", "#!/usr/bin/env bash\nsleep 5\n");
    let pi_bad_rpc = write_executable_script(
        dir.path(),
        "pi-bad-rpc",
        "#!/usr/bin/env bash\nif [[ \"${1:-}\" == \"--version\" ]]; then echo 'pi 1.0'; exit 0; fi\nexit 2\n",
    );

    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let _ = orchestrator.get_or_init_environment_meta().unwrap();

    let mut custom_env = BTreeMap::new();
    custom_env.insert("CGEAR_TEST_CUSTOM_ENV".to_owned(), "keep-me".to_owned());

    let pi_id = ProviderInstanceId::new(PI_INSTANCE_ID);
    let pi_sec_id = ProviderInstanceId::new("pi-secondary");
    let codex_id = ProviderInstanceId::new(CODEX_INSTANCE_ID);
    let agy_id = ProviderInstanceId::new(ANTIGRAVITY_INSTANCE_ID);

    let pi_initial = Arc::new(PiProviderAdapter::new(
        PiAdapterConfig::new(pi_id.clone())
            .with_binary_path(pi_v1.to_string_lossy().into_owned())
            .with_extra_args(vec!["--test-extra-flag".to_owned()])
            .with_env(custom_env.clone())
            .with_extension_cache_dir(dir.path().join("pi-ext")),
    ));
    let pi_sec_initial = Arc::new(PiProviderAdapter::new(
        PiAdapterConfig::new(pi_sec_id.clone())
            .with_binary_path(pi_sec.to_string_lossy().into_owned())
            .with_extension_cache_dir(dir.path().join("pi-sec-ext")),
    ));
    let codex_initial = Arc::new(CodexProviderAdapter::new(
        CodexAdapterConfig::new(codex_id.clone())
            .with_binary_path(codex_v1.to_string_lossy().into_owned())
            .with_extra_args(vec!["--codex-extra".to_owned()])
            .with_env(custom_env.clone()),
    ));
    let agy_initial = Arc::new(AntigravityProviderAdapter::new(
        AntigravityAdapterConfig::new(agy_id.clone())
            .with_binary_path(agy_v1.to_string_lossy().into_owned())
            .with_extra_args(vec!["--agy-extra".to_owned()])
            .with_env(custom_env.clone()),
    ));

    let registry = ProviderRegistry::new();
    registry.register(pi_initial.clone(), "Pi", true);
    registry.register(pi_sec_initial.clone(), "Pi Secondary", true);
    registry.register(codex_initial.clone(), "Codex", true);
    registry.register(agy_initial.clone(), "Antigravity", true);

    let rebuilder = Arc::new(
        ConfiguredProviderRebuilder::new()
            .with_spec(ProviderLaunchSpec::Pi(
                PiLaunchSpec::from_startup(pi_id.clone(), None, dir.path().join("pi-ext"))
                    .with_default_binary(pi_v1.to_string_lossy().into_owned())
                    .with_extra_args(vec!["--test-extra-flag".to_owned()])
                    .with_env(custom_env.clone())
                    .with_probe_timeout(Duration::from_millis(500)),
            ))
            .with_spec(ProviderLaunchSpec::Pi(
                PiLaunchSpec::from_startup(pi_sec_id.clone(), None, dir.path().join("pi-sec-ext"))
                    .with_default_binary(pi_sec.to_string_lossy().into_owned())
                    .with_probe_timeout(Duration::from_millis(500)),
            ))
            .with_spec(ProviderLaunchSpec::Codex(
                CodexLaunchSpec::from_startup(
                    codex_id.clone(),
                    Some(codex_v1.to_string_lossy().into_owned()),
                )
                .with_extra_args(vec!["--codex-extra".to_owned()])
                .with_env(custom_env.clone())
                .with_probe_timeout(Duration::from_millis(500)),
            ))
            .with_spec(ProviderLaunchSpec::Antigravity(
                AntigravityLaunchSpec::from_startup(agy_id.clone(), None, None)
                    .with_default_binary(agy_v1.to_string_lossy().into_owned())
                    .with_extra_args(vec!["--agy-extra".to_owned()])
                    .with_env(custom_env.clone())
                    .with_probe_timeout(Duration::from_millis(500)),
            )),
    );
    registry.set_instance_rebuilder(rebuilder);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server = tokio::spawn(start_server(listener, state));

    let admin_token = issue_token(orchestrator.db(), "admin", default_scopes());
    let writer_only_token = issue_token(
        orchestrator.db(),
        "writer-only",
        vec![AuthScope::AccessRead, AuthScope::AccessWrite],
    );

    let limited = issue_with_mode(
        orchestrator.db(), "limited", default_scopes(), RuntimeMode::ApprovalRequired,
    );
    let (status, _) = http_request(
        addr, "PUT", "/api/settings", Some(&limited), Some(&json!({"piBin": "pi-limited"})),
    ).await;
    assert_eq!(status, 403);
    let (status, _) = http_request(
        addr, "POST", "/api/providers/pi/refresh", Some(&limited), None,
    ).await;
    assert_eq!(status, 403);

    // 1. AccessWrite-only session can update general settings but NOT provider paths or refresh.
    let (status, body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&writer_only_token),
        Some(&json!({ "customInstructions": "be concise" })),
    )
    .await;
    assert_eq!(status, 200, "general settings update failed: {body}");

    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&writer_only_token),
        Some(&json!({ "piBin": pi_v2.to_string_lossy() })),
    )
    .await;
    assert_eq!(status, 403, "writer-only must not change piBin");

    let (status, _) = http_request(
        addr,
        "POST",
        "/api/providers/pi/refresh",
        Some(&writer_only_token),
        None,
    )
    .await;
    assert_eq!(status, 403, "writer-only must not refresh provider");

    // Admin cannot save invalid flag-injection or control-character paths.
    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({ "piBin": "--eval" })),
    )
    .await;
    assert_eq!(status, 400);

    // 2. Save piBin=pi_v2; running instance stays on v1 until explicit refresh.
    let (status, body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({ "piBin": pi_v2.to_string_lossy() })),
    )
    .await;
    assert_eq!(status, 200, "save piBin failed: {body}");

    let (status, body) = http_request(
        addr,
        "GET",
        "/api/providers/pi/models",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "list v1 models failed: {body}");
    assert!(body.contains("pi-model-v1"), "expected v1 before refresh: {body}");

    // Capture adapter Arc representing an active session on v1.
    let active_session_adapter = registry.get(&pi_id).unwrap().adapter;

    // Spreading unchanged piBin while updating customInstructions still works for writer-only.
    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&writer_only_token),
        Some(&json!({
            "piBin": pi_v2.to_string_lossy(),
            "customInstructions": "keep unchanged piBin"
        })),
    )
    .await;
    assert_eq!(status, 200);

    // Writer-only cannot clear an existing piBin back to null either.
    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&writer_only_token),
        Some(&json!({ "piBin": null })),
    )
    .await;
    assert_eq!(status, 403, "writer-only must not clear piBin");

    // Explicit refresh applies pi_v2 to `pi` only and preserves extra_args + env.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/pi/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "refresh pi failed: {body}");
    let desc: ProviderInstanceDescriptor = serde_json::from_str(&body).unwrap();
    assert_eq!(desc.instance_id, pi_id);
    assert!(
        desc.models.iter().any(|m| m.id.contains("pi-model-v2")),
        "expected v2 models after refresh: {body}"
    );
    let v2_log_text = std::fs::read_to_string(&pi_v2_log).expect("pi-v2 log");
    assert!(v2_log_text.contains("--test-extra-flag"), "extra_args lost: {v2_log_text}");
    assert!(v2_log_text.contains("env=keep-me"), "custom env lost: {v2_log_text}");

    // Secondary instance, Codex, and active-session adapter Arc remain unaffected.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/pi-secondary/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "refresh secondary failed: {body}");
    assert!(body.contains("pi-model-sec"), "secondary must ignore global piBin: {body}");
    assert!(Arc::ptr_eq(
        &registry.get(&codex_id).unwrap().adapter,
        &(codex_initial.clone() as Arc<dyn ProviderAdapter>)
    ));
    let old_models = active_session_adapter.list_models().await.unwrap();
    assert!(old_models.iter().any(|m| m.id.contains("pi-model-v1")));

    // 3. Failure modes preserve the working v2 instance.
    let working_v2_adapter = registry.get(&pi_id).unwrap().adapter;
    for (bad_path, expected_status, expected_code) in [
        (dir.path().join("missing-pi"), 400u16, "invalid_provider_config"),
        (pi_nonexec, 400u16, "invalid_provider_config"),
        (pi_fail_exit, 502u16, "provider_probe_failed"),
        (pi_hang, 502u16, "provider_probe_failed"),
        (pi_bad_rpc, 502u16, "provider_probe_failed"),
    ] {
        let (status, body) = http_request(
            addr,
            "PUT",
            "/api/settings",
            Some(&admin_token),
            Some(&json!({ "piBin": bad_path.to_string_lossy() })),
        )
        .await;
        assert_eq!(status, 200, "save bad piBin failed: {body}");
        let (status, body) = http_request(
            addr,
            "POST",
            "/api/providers/pi/refresh",
            Some(&admin_token),
            None,
        )
        .await;
        assert_eq!(status, expected_status, "expected {expected_status} for {}: {body}", bad_path.display());
        let err_json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(err_json["code"], expected_code);
        assert!(
            Arc::ptr_eq(&registry.get(&pi_id).unwrap().adapter, &working_v2_adapter),
            "working v2 adapter must be preserved after failed refresh"
        );
    }

    // 4. Launch override precedence on Codex: saved nonexistent codexBin does not break refresh.
    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({ "codexBin": dir.path().join("ignored-codex").to_string_lossy() })),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/codex/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "pinned codex launch override should win: {body}");
    let codex_log_text = std::fs::read_to_string(&codex_log).expect("codex log");
    assert!(codex_log_text.contains("--codex-extra"), "codex extra_args lost: {codex_log_text}");
    assert!(codex_log_text.contains("env=keep-me"), "codex env lost: {codex_log_text}");

    // 5. Antigravity applies agyBin + agyGeminiDir and rejects non-directory profile path.
    let working_agy = registry.get(&agy_id).unwrap().adapter;
    let bad_dir_file = dir.path().join("not-a-gemini-dir");
    std::fs::write(&bad_dir_file, b"file").unwrap();
    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "agyBin": agy_v2.to_string_lossy(),
            "agyGeminiDir": bad_dir_file.to_string_lossy(),
        })),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/antigravity/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 400, "non-directory gemini dir must fail: {body}");
    assert!(Arc::ptr_eq(&registry.get(&agy_id).unwrap().adapter, &working_agy));

    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "agyBin": agy_v2.to_string_lossy(),
            "agyGeminiDir": agy_profile.to_string_lossy(),
        })),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/antigravity/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "agy refresh failed: {body}");
    let agy_log_text = std::fs::read_to_string(&agy_v2_log).expect("agy-v2 log");
    assert!(
        agy_log_text.contains(&format!("--gemini-dir {}", agy_profile.display())),
        "agy --gemini-dir missing: {agy_log_text}"
    );
    assert!(
        agy_log_text.contains(&format!("gemini_home={}", agy_profile.display())),
        "agy GEMINI_HOME missing: {agy_log_text}"
    );
    assert!(agy_log_text.contains("--agy-extra"), "agy extra_args lost: {agy_log_text}");
    assert!(agy_log_text.contains("env=keep-me"), "agy env lost: {agy_log_text}");

    server.abort();
}

#[tokio::test]
async fn http_refresh_without_rebuilder_rejects_saved_override_explicitly() {
    let dir = TempDir::new("a52-no-rebuilder");
    let db = Database::open(&dir.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let _ = orchestrator.get_or_init_environment_meta().unwrap();

    let registry = ProviderRegistry::new();
    let pi_id = ProviderInstanceId::new(PI_INSTANCE_ID);
    let codex_id = ProviderInstanceId::new(CODEX_INSTANCE_ID);
    let pi_adapter = Arc::new(StubAdapter::new(PI_INSTANCE_ID, ProviderDriverKind::Pi, "pi-stub"));
    let codex_adapter = Arc::new(StubAdapter::new(CODEX_INSTANCE_ID, ProviderDriverKind::Codex, "codex-stub"));
    registry.register(pi_adapter.clone(), "Pi", true);
    registry.register(codex_adapter.clone(), "Codex", true);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server = tokio::spawn(start_server(listener, state));
    let admin_token = issue_token(orchestrator.db(), "admin", default_scopes());

    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({ "piBin": "/custom/pi" })),
    )
    .await;
    assert_eq!(status, 200);

    // Unknown instance still returns 404.
    let (status, _) = http_request(
        addr,
        "POST",
        "/api/providers/unknown/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 404);

    // Built-in instance with saved override fails loudly instead of silently ignoring it.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/pi/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 409, "expected 409 when rebuilder missing: {body}");
    let err: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(err["code"], "provider_reconfigure_unavailable");
    assert!(Arc::ptr_eq(&registry.get(&pi_id).unwrap().adapter, &(pi_adapter as Arc<dyn ProviderAdapter>)));

    // Instance without saved override still refreshes normally.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/codex/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "codex without override should refresh: {body}");
    let desc: ProviderInstanceDescriptor = serde_json::from_str(&body).unwrap();
    assert_eq!(desc.instance_id, codex_id);

    server.abort();
}
