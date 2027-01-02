use std::io;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use cgear_contracts::{
    AdvertisedEndpointKind, AdvertisedEndpointsResponse, AuthScope, EnvironmentDescriptor,
    EnvironmentId, PairingExchangeRequest, RuntimeMode, ServerSettings,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry, SettingsStore};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::{
    AppState, KeepAwake, KeepAwakeConfig, PrWatcher, SleepInhibitorGuard, SleepInhibitorSpawner,
    build_router, is_excluded_lan_interface, is_tailscale_ipv4, is_usable_lan_ipv4,
    parse_tailscale_status_json,
};
use serde_json::{Value, json};
use tokio::sync::Notify;
use tower::ServiceExt as _;

#[derive(Default)]
struct MockInhibitorState {
    spawn_count: AtomicUsize,
    active_count: AtomicUsize,
    drop_count: AtomicUsize,
    fail_not_found: AtomicBool,
}

struct MockGuard {
    state: Arc<MockInhibitorState>,
}

impl SleepInhibitorGuard for MockGuard {}

impl Drop for MockGuard {
    fn drop(&mut self) {
        self.state.active_count.fetch_sub(1, Ordering::SeqCst);
        self.state.drop_count.fetch_add(1, Ordering::SeqCst);
    }
}

struct MockSpawner {
    state: Arc<MockInhibitorState>,
}

impl SleepInhibitorSpawner for MockSpawner {
    fn spawn(&self) -> io::Result<Box<dyn SleepInhibitorGuard>> {
        if self.state.fail_not_found.load(Ordering::SeqCst) {
            self.state.spawn_count.fetch_add(1, Ordering::SeqCst);
            return Err(io::Error::new(io::ErrorKind::NotFound, "binary missing"));
        }
        self.state.spawn_count.fetch_add(1, Ordering::SeqCst);
        self.state.active_count.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(MockGuard {
            state: self.state.clone(),
        }))
    }
}

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let _ = orch.get_or_init_environment_meta().expect("init meta");
    orch
}

fn seed_run(orch: &Orchestrator, run_id: &str, status: &str) {
    let db = orch.db().lock().expect("db lock");
    let conn = db.connection();
    conn.execute(
        "INSERT OR IGNORE INTO projects (id, title, workspace_root, created_at, updated_at)
         VALUES ('proj-1', 'Test', '/tmp/test', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        [],
    )
    .expect("insert project");
    conn.execute(
        "INSERT OR IGNORE INTO threads (
            id, project_id, title, created_by, creation_source, provider_instance_id,
            model_selection_json, runtime_mode, interaction_mode, root_thread_id,
            status, created_at, updated_at
         ) VALUES (
            'thr-1', 'proj-1', 'Test', 'user', 'human', 'pi',
            '{}', 'full-access', 'default', 'thr-1',
            'running', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
         )",
        [],
    )
    .expect("insert thread");
    conn.execute(
        "INSERT INTO runs (
            id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
            runtime_mode, interaction_mode, created_by, creation_source, requested_at
         ) VALUES (?1, 'thr-1', (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM runs), ?2, 'pi', '{}', 'full-access', 'default', 'user', 'human', '2026-01-01T00:00:00Z')",
        rusqlite::params![run_id, status],
    )
    .expect("insert run");
}

fn update_run_status(orch: &Orchestrator, run_id: &str, status: &str) {
    let db = orch.db().lock().expect("db lock");
    db.connection()
        .execute(
            "UPDATE runs SET status = ?2 WHERE id = ?1",
            rusqlite::params![run_id, status],
        )
        .expect("update run");
}

fn set_keep_awake_setting(orch: &Orchestrator, enabled: bool) {
    let db = orch.db().lock().expect("db lock");
    let mut settings = SettingsStore::get_server_settings(db.connection()).expect("get settings");
    settings.keep_awake_while_agents_work = enabled;
    SettingsStore::save_server_settings(db.connection(), &settings).expect("save settings");
}

async fn wait_for(label: &str, mut cond: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        if cond() {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {label}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn mint_token(orch: &Orchestrator, scopes: Vec<AuthScope>) -> String {
    let mut db = orch.db().lock().expect("db lock");
    let invite = create_invite(&mut db, Some("test".to_owned()), scopes, RuntimeMode::FullAccess, 300)
        .expect("create invite");
    let env = EnvironmentDescriptor {
        environment_id: EnvironmentId::new("env-test"),
        name: "test".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        listen_addr: "127.0.0.1:7319".to_owned(),
        requires_pairing: true,
        server_public_key: None,
        providers: Vec::new(),
    };
    let response = exchange_invite(
        &mut db,
        &PairingExchangeRequest {
            code: invite.code,
            device_label: "test-device".to_owned(),
            device_os: None,
            device_type: None,
        },
        env,
    )
    .expect("exchange invite");
    response.access_token
}

#[tokio::test]
async fn keep_awake_acquires_holds_during_grace_and_releases() {
    let orch = make_orchestrator();
    let pr_watcher = PrWatcher::new();
    let mock = Arc::new(MockInhibitorState::default());
    let notify = Arc::new(Notify::new());
    let guard = KeepAwake::start_with_config_and_spawner(
        orch.clone(),
        pr_watcher,
        notify.clone(),
        KeepAwakeConfig {
            poll_interval: Duration::from_millis(25),
            release_grace: Duration::from_millis(220),
        },
        Arc::new(MockSpawner { state: mock.clone() }),
    );

    // Initially idle: nothing acquired.
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(mock.spawn_count.load(Ordering::SeqCst), 0);
    assert_eq!(mock.active_count.load(Ordering::SeqCst), 0);

    // Active run starts: acquires inhibitor.
    seed_run(&orch, "run-1", "running");
    notify.notify_one();
    wait_for("acquire inhibitor", || mock.active_count.load(Ordering::SeqCst) == 1).await;
    assert_eq!(mock.spawn_count.load(Ordering::SeqCst), 1);

    // Run completes: stays held during grace window.
    update_run_status(&orch, "run-1", "completed");
    notify.notify_one();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(mock.active_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock.drop_count.load(Ordering::SeqCst), 0);

    // Another run starts inside grace window: reuses the SAME inhibitor guard.
    seed_run(&orch, "run-2", "running");
    notify.notify_one();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(mock.active_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock.spawn_count.load(Ordering::SeqCst), 1);

    // Second run completes: releases after grace window expires.
    update_run_status(&orch, "run-2", "completed");
    notify.notify_one();
    wait_for("release inhibitor after grace", || {
        mock.active_count.load(Ordering::SeqCst) == 0
    })
    .await;
    assert_eq!(mock.drop_count.load(Ordering::SeqCst), 1);

    guard.shutdown().await;
}

#[tokio::test]
async fn keep_awake_releases_immediately_when_setting_disabled_and_on_drop() {
    let orch = make_orchestrator();
    let pr_watcher = PrWatcher::new();
    let mock = Arc::new(MockInhibitorState::default());
    let notify = Arc::new(Notify::new());
    let guard = KeepAwake::start_with_config_and_spawner(
        orch.clone(),
        pr_watcher,
        notify.clone(),
        KeepAwakeConfig {
            poll_interval: Duration::from_millis(25),
            release_grace: Duration::from_secs(30),
        },
        Arc::new(MockSpawner { state: mock.clone() }),
    );

    seed_run(&orch, "run-disable", "running");
    notify.notify_one();
    wait_for("acquire inhibitor", || mock.active_count.load(Ordering::SeqCst) == 1).await;

    // Disabling setting releases immediately even with an active run and 30s grace.
    set_keep_awake_setting(&orch, false);
    notify.notify_one();
    wait_for("immediate release when disabled", || {
        mock.active_count.load(Ordering::SeqCst) == 0
    })
    .await;

    // Re-enabling acquires again; dropping KeepAwake cleans up the guard.
    set_keep_awake_setting(&orch, true);
    notify.notify_one();
    wait_for("re-acquire inhibitor", || mock.active_count.load(Ordering::SeqCst) == 1).await;

    drop(guard);
    wait_for("release on drop", || mock.active_count.load(Ordering::SeqCst) == 0).await;
    assert_eq!(mock.drop_count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn keep_awake_handles_missing_binary_gracefully() {
    let orch = make_orchestrator();
    let pr_watcher = PrWatcher::new();
    let mock = Arc::new(MockInhibitorState::default());
    mock.fail_not_found.store(true, Ordering::SeqCst);
    let notify = Arc::new(Notify::new());
    let guard = KeepAwake::start_with_config_and_spawner(
        orch.clone(),
        pr_watcher,
        notify.clone(),
        KeepAwakeConfig {
            poll_interval: Duration::from_millis(20),
            release_grace: Duration::from_millis(50),
        },
        Arc::new(MockSpawner { state: mock.clone() }),
    );

    seed_run(&orch, "run-enoent", "running");
    notify.notify_one();
    wait_for("single missing-binary attempt", || mock.spawn_count.load(Ordering::SeqCst) == 1).await;
    // Backoff prevents spamming repeated spawn attempts.
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(mock.spawn_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock.active_count.load(Ordering::SeqCst), 0);

    guard.shutdown().await;
}

#[test]
fn parse_tailscale_status_variants() {
    let valid = r#"{
        "BackendState": "Running",
        "Self": {
            "DNSName": "devbox.tailnet-abc.ts.net.",
            "TailscaleIPs": ["100.84.12.34", "fd7a:115c:a1e0::1", "192.168.1.10", "100.84.12.34"]
        }
    }"#;
    let parsed = parse_tailscale_status_json(valid).expect("valid status");
    assert!(parsed.running);
    assert_eq!(parsed.ipv4_addresses, vec![Ipv4Addr::new(100, 84, 12, 34)]);
    assert_eq!(parsed.magic_dns_name.as_deref(), Some("devbox.tailnet-abc.ts.net"));

    let stopped = r#"{
        "BackendState": "Stopped",
        "Self": {
            "DNSName": "devbox.tailnet-abc.ts.net.",
            "TailscaleIPs": ["100.84.12.34"]
        }
    }"#;
    let parsed_stopped = parse_tailscale_status_json(stopped).expect("stopped status");
    assert!(!parsed_stopped.running);
    assert!(parsed_stopped.ipv4_addresses.is_empty());
    assert!(parsed_stopped.magic_dns_name.is_none());

    assert!(parse_tailscale_status_json("not json").is_none());
    assert!(parse_tailscale_status_json("[]").is_none());
}

#[test]
fn lan_interface_and_ip_filters() {
    for excluded in ["docker0", "veth123", "br-012345abcdef", "virbr0", "utun3", "tailscale0", "lo", "lo0"] {
        assert!(is_excluded_lan_interface(excluded), "expected {excluded} to be excluded");
    }
    for allowed in ["en0", "eth0", "wlan0", "enp0s3", "wg0"] {
        assert!(!is_excluded_lan_interface(allowed), "expected {allowed} to be allowed");
    }

    assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
    assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 127, 255, 254)));
    assert!(!is_tailscale_ipv4(Ipv4Addr::new(100, 128, 0, 1)));
    assert!(!is_tailscale_ipv4(Ipv4Addr::new(192, 168, 1, 5)));

    assert!(is_usable_lan_ipv4(Ipv4Addr::new(192, 168, 1, 5)));
    assert!(is_usable_lan_ipv4(Ipv4Addr::new(10, 0, 0, 4)));
    assert!(!is_usable_lan_ipv4(Ipv4Addr::new(127, 0, 0, 1)));
    assert!(!is_usable_lan_ipv4(Ipv4Addr::new(169, 254, 1, 2)));
    assert!(!is_usable_lan_ipv4(Ipv4Addr::new(100, 84, 1, 2)));
    assert!(!is_usable_lan_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
}

#[tokio::test]
async fn endpoints_route_enforces_auth_and_returns_loopback() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let addr: SocketAddr = "127.0.0.1:7319".parse().expect("addr");
    let state = AppState::new(orch.clone(), registry, addr);
    let router = build_router(state);

    // Unauthenticated request rejected.
    let unauth = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/environment/endpoints")
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Session lacking both access:read and orchestration:read is forbidden.
    let terminal_only_token = mint_token(&orch, vec![AuthScope::TerminalRead]);
    let forbidden = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/environment/endpoints")
                .header(header::AUTHORIZATION, format!("Bearer {terminal_only_token}"))
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    // orchestration:read succeeds and returns loopback endpoint.
    let read_token = mint_token(&orch, vec![AuthScope::OrchestrationRead]);
    let ok = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/environment/endpoints")
                .header(header::AUTHORIZATION, format!("Bearer {read_token}"))
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(ok.status(), StatusCode::OK);
    let bytes = to_bytes(ok.into_body(), 64 * 1024).await.expect("body");
    let parsed: AdvertisedEndpointsResponse = serde_json::from_slice(&bytes).expect("json");
    assert_eq!(parsed.endpoints.len(), 1);
    assert_eq!(parsed.endpoints[0].url, "http://127.0.0.1:7319");
    assert_eq!(parsed.endpoints[0].kind, AdvertisedEndpointKind::Loopback);
    assert!(!parsed.endpoints[0].tls);

    // access:read also succeeds.
    let access_token = mint_token(&orch, vec![AuthScope::AccessRead]);
    let ok_access = router
        .oneshot(
            Request::builder()
                .uri("/api/environment/endpoints")
                .header(header::AUTHORIZATION, format!("Bearer {access_token}"))
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(ok_access.status(), StatusCode::OK);
}

#[tokio::test]
async fn server_settings_keep_awake_round_trips_and_defaults_true() {
    // Missing field in JSON defaults to true (matching upstream T3 Code).
    let decoded: ServerSettings = serde_json::from_str("{}").expect("decode empty object");
    assert!(decoded.keep_awake_while_agents_work);

    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let addr: SocketAddr = "127.0.0.1:7320".parse().expect("addr");
    let state = AppState::new(orch.clone(), registry, addr);
    let router = build_router(state);
    let token = mint_token(&orch, vec![AuthScope::AccessRead, AuthScope::AccessWrite]);

    // Initial GET returns keepAwakeWhileAgentsWork: true.
    let get1 = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/settings")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(get1.status(), StatusCode::OK);
    let body1: Value = serde_json::from_slice(&to_bytes(get1.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(body1["keepAwakeWhileAgentsWork"], json!(true));

    // PUT updates keepAwakeWhileAgentsWork to false.
    let put = router
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri("/api/settings")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "keepAwakeWhileAgentsWork": false }).to_string()))
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(put.status(), StatusCode::OK);
    let put_body: Value =
        serde_json::from_slice(&to_bytes(put.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(put_body["keepAwakeWhileAgentsWork"], json!(false));

    // Subsequent GET reflects false.
    let get2 = router
        .oneshot(
            Request::builder()
                .uri("/api/settings")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(get2.status(), StatusCode::OK);
    let body2: Value = serde_json::from_slice(&to_bytes(get2.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(body2["keepAwakeWhileAgentsWork"], json!(false));
}
