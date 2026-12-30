use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use cgear_contracts::{
    Actor, AuthScope, CreationSource, EnvironmentDescriptor, EnvironmentId, HostDiskMetrics,
    HostPressureKind, HostPressureLevel, HostResourceSample, HostResourcesResponse,
    InteractionMode, IsoDateTime, ModelSelection, PROTOCOL_VERSION, PairingExchangeRequest,
    ProjectId, ProjectShell, ProviderInstanceId, RunId, RunRecord, RunStatus, RuntimeMode,
    ThreadId, ThreadLineage, ThreadShell, ThreadStatus,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::{
    AppState, MAX_HISTORY_SAMPLES, ResourceTelemetryStore, build_router, compute_cpu_percent,
    evaluate_host_pressure, parse_proc_loadavg, parse_proc_meminfo, parse_proc_stat_cpu,
};
use tower::ServiceExt;

const GIB: u64 = 1024 * 1024 * 1024;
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
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn sample_disk(total_gib: u64, available_gib: u64) -> HostDiskMetrics {
    let total_bytes = total_gib * GIB;
    let available_bytes = available_gib.min(total_gib) * GIB;
    let used_bytes = total_bytes.saturating_sub(available_bytes);
    let used_percent = if total_bytes > 0 {
        (used_bytes as f64 / total_bytes as f64) * 100.0
    } else {
        0.0
    };
    HostDiskMetrics {
        mount_path: "/data".to_owned(),
        total_bytes,
        available_bytes,
        used_bytes,
        used_percent,
    }
}

fn make_synthetic_sample(seq: u64) -> HostResourceSample {
    let disk = sample_disk(100, 60);
    let sampled_at = format!("2026-12-25T09:00:{:02}.000Z", seq % 60);
    let pressure = evaluate_host_pressure(10.0, 4, 0.5, 40.0, &disk, &sampled_at);
    HostResourceSample {
        sampled_at,
        cpu_percent: 10.0,
        cpu_cores: 4,
        load_avg_1m: 0.5,
        load_avg_5m: 0.4,
        load_avg_15m: 0.3,
        memory_total_bytes: 16 * GIB,
        memory_used_bytes: 6 * GIB,
        memory_available_bytes: 10 * GIB,
        memory_used_percent: 37.5,
        disk,
        active_runs: seq as u32,
        pressure,
    }
}

#[test]
fn parses_proc_stat_and_computes_cpu_percent_delta() {
    let s1 = "\
cpu  1000 100 200 600 100 0 0 0 0 0
cpu0 500 50 100 300 50 0 0 0 0 0
";
    let s2 = "\
cpu  1400 100 300 1050 150 0 0 0 0 0
cpu0 700 50 150 525 75 0 0 0 0 0
";
    let t1 = parse_proc_stat_cpu(s1).expect("first sample");
    let t2 = parse_proc_stat_cpu(s2).expect("second sample");

    assert_eq!(t1.idle, 700);
    assert_eq!(t1.total, 2000);
    assert_eq!(t2.idle, 1200);
    assert_eq!(t2.total, 3000);

    // First sample falls back to 0.0%.
    assert_eq!(compute_cpu_percent(None, t1), 0.0);
    // Delta total = 1000, delta idle = 500 => 50% busy.
    assert!((compute_cpu_percent(Some(t1), t2) - 50.0).abs() < 1e-6);
    // Counter regression / zero delta returns 0.0.
    assert_eq!(compute_cpu_percent(Some(t2), t1), 0.0);
    assert_eq!(compute_cpu_percent(Some(t2), t2), 0.0);
    assert!(parse_proc_stat_cpu("intr 12345\n").is_none());
}

#[test]
fn parses_proc_meminfo_with_available_and_fallback() {
    let with_available = "\
MemTotal:       16777216 kB
MemFree:         2097152 kB
MemAvailable:    4194304 kB
Buffers:          524288 kB
Cached:          1048576 kB
";
    let mem = parse_proc_meminfo(with_available).expect("meminfo with MemAvailable");
    assert_eq!(mem.total_bytes, 16 * GIB);
    assert_eq!(mem.available_bytes, 4 * GIB);
    assert_eq!(mem.used_bytes, 12 * GIB);
    assert!((mem.used_percent - 75.0).abs() < 1e-6);

    let without_available = "\
MemTotal:       16777216 kB
MemFree:         1048576 kB
Buffers:         1048576 kB
Cached:          2097152 kB
";
    let fallback = parse_proc_meminfo(without_available).expect("meminfo fallback");
    assert_eq!(fallback.available_bytes, 4 * GIB);
    assert_eq!(fallback.used_bytes, 12 * GIB);
    assert!((fallback.used_percent - 75.0).abs() < 1e-6);

    assert!(parse_proc_meminfo("MemFree: 1024 kB\n").is_none());
}

#[test]
fn parses_proc_loadavg() {
    assert_eq!(parse_proc_loadavg("1.25 0.75 0.50 2/412 12345\n"), (1.25, 0.75, 0.50));
    assert_eq!(parse_proc_loadavg("invalid"), (0.0, 0.0, 0.0));
}

#[test]
fn evaluates_host_pressure_thresholds_and_ordering() {
    let calm_disk = sample_disk(200, 100);
    let calm = evaluate_host_pressure(25.0, 8, 1.0, 40.0, &calm_disk, "2026-12-25T09:00:00.000Z");
    assert_eq!(calm.level, HostPressureLevel::Calm);
    assert!(calm.kinds.is_empty());
    assert!(calm.summary.is_none());

    // Elevated by disk free < 10 GiB even when used% is low on a small disk.
    let small_low_free = sample_disk(20, 9);
    let disk_elevated = evaluate_host_pressure(
        10.0,
        4,
        0.5,
        30.0,
        &small_low_free,
        "2026-12-25T09:00:00.000Z",
    );
    assert_eq!(disk_elevated.level, HostPressureLevel::Elevated);
    assert_eq!(disk_elevated.kinds, vec![HostPressureKind::Disk]);
    assert!(disk_elevated.summary.as_deref().unwrap_or("").contains("Disk"));

    // Severe by disk free < 3 GiB.
    let disk_crit = sample_disk(20, 2);
    let disk_severe =
        evaluate_host_pressure(10.0, 4, 0.5, 30.0, &disk_crit, "2026-12-25T09:00:00.000Z");
    assert_eq!(disk_severe.level, HostPressureLevel::Severe);
    assert_eq!(disk_severe.kinds, vec![HostPressureKind::Disk]);

    // Elevated by disk used% >= 85% with plenty of free bytes.
    let big_disk_86 = sample_disk(1000, 140);
    let pct_elevated =
        evaluate_host_pressure(10.0, 4, 0.5, 30.0, &big_disk_86, "2026-12-25T09:00:00.000Z");
    assert_eq!(pct_elevated.level, HostPressureLevel::Elevated);

    // Severe by memory >= 94%, elevated by CPU >= 88%, elevated by disk >= 85%.
    // Most severe first (`memory`), then ties broken `disk`, `memory`, `cpu`.
    let mixed = evaluate_host_pressure(90.0, 4, 1.0, 95.0, &big_disk_86, "2026-12-25T09:00:00.000Z");
    assert_eq!(mixed.level, HostPressureLevel::Severe);
    assert_eq!(
        mixed.kinds,
        vec![
            HostPressureKind::Memory,
            HostPressureKind::Disk,
            HostPressureKind::Cpu
        ]
    );

    // All three elevated => tie-broken disk, memory, cpu.
    let all_elevated =
        evaluate_host_pressure(89.0, 4, 1.0, 86.0, &big_disk_86, "2026-12-25T09:00:00.000Z");
    assert_eq!(all_elevated.level, HostPressureLevel::Elevated);
    assert_eq!(
        all_elevated.kinds,
        vec![
            HostPressureKind::Disk,
            HostPressureKind::Memory,
            HostPressureKind::Cpu
        ]
    );

    // CPU load ratio >= 2.5 triggers severe even when cpu_percent is modest.
    let load_severe =
        evaluate_host_pressure(50.0, 4, 10.5, 40.0, &calm_disk, "2026-12-25T09:00:00.000Z");
    assert_eq!(load_severe.level, HostPressureLevel::Severe);
    assert_eq!(load_severe.kinds, vec![HostPressureKind::Cpu]);

    // CPU load ratio >= 1.5 triggers elevated.
    let load_elevated =
        evaluate_host_pressure(50.0, 4, 6.2, 40.0, &calm_disk, "2026-12-25T09:00:00.000Z");
    assert_eq!(load_elevated.level, HostPressureLevel::Elevated);
    assert_eq!(load_elevated.kinds, vec![HostPressureKind::Cpu]);

    // Unknown disk (total_bytes == 0) does not trigger false disk pressure.
    let unknown_disk = HostDiskMetrics {
        mount_path: "/".to_owned(),
        total_bytes: 0,
        available_bytes: 0,
        used_bytes: 0,
        used_percent: 0.0,
    };
    let no_disk = evaluate_host_pressure(10.0, 4, 0.2, 20.0, &unknown_disk, "2026-12-25T09:00:00.000Z");
    assert_eq!(no_disk.level, HostPressureLevel::Calm);
}

#[test]
fn telemetry_store_retains_ring_buffer_cap() {
    let mut store = ResourceTelemetryStore::new();
    assert!(store.is_empty());
    for i in 0..(MAX_HISTORY_SAMPLES as u64 + 7) {
        store.record_sample(make_synthetic_sample(i));
    }
    assert_eq!(store.len(), MAX_HISTORY_SAMPLES);
    let snap = store.snapshot().expect("snapshot present");
    assert_eq!(snap.history.len(), MAX_HISTORY_SAMPLES);
    assert_eq!(snap.current.active_runs, (MAX_HISTORY_SAMPLES + 6) as u32);
    assert_eq!(snap.history.first().unwrap().active_runs, 7);
}

#[tokio::test]
async fn get_host_resources_enforces_auth_and_returns_camel_case_payload() {
    let dir = TempDir::new("cgear-resource-telemetry");
    let db = Database::open(&dir.path.join("cgear.db")).expect("open db");
    let registry = ProviderRegistry::new();
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..OrchestratorConfig::default()
        },
    );
    let addr: SocketAddr = "127.0.0.1:0".parse().expect("addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator,
        registry,
        addr,
        dir.path.join("worktrees"),
    )
    .with_data_dir(dir.path.clone());

    let (read_token, no_read_token) = {
        let env_desc = EnvironmentDescriptor {
            environment_id: EnvironmentId::new("env-telemetry-test"),
            name: "test".to_owned(),
            version: state.version.clone(),
            protocol_version: PROTOCOL_VERSION,
            listen_addr: state.listen_addr.clone(),
            requires_pairing: true,
            server_public_key: None,
            providers: vec![],
        };
        let mut db = state.orchestrator.db().lock().expect("db lock");
        let read_invite = create_invite(
            &mut db,
            Some("telemetry-reader".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::Auto,
            300,
        )
        .expect("read invite");
        let read_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: read_invite.code,
                device_label: "reader".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc.clone(),
        )
        .expect("exchange read");

        let limited_invite = create_invite(
            &mut db,
            Some("no-read".to_owned()),
            vec![AuthScope::AccessRead],
            RuntimeMode::Auto,
            300,
        )
        .expect("limited invite");
        let limited_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: limited_invite.code,
                device_label: "limited".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange limited");

        let proj_id = ProjectId::new("proj-telemetry");
        let thread_id = ThreadId::new("thread-telemetry");
        let inst = ProviderInstanceId::new("pi-default");
        let now = IsoDateTime::new("2026-12-25T09:00:00.000Z");
        let model = ModelSelection {
            instance_id: inst.clone(),
            model: "default".to_owned(),
            options: vec![],
        };
        let workspace_root = dir.path.to_string_lossy().into_owned();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_project(
                tx,
                &ProjectShell {
                    id: proj_id.clone(),
                    title: "Telemetry".to_owned(),
                    workspace_root,
                    project_kind: cgear_contracts::ProjectKind::User,
                    default_model_selection: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    archived_at: None,
                },
            )?;
            ProjectionStore::upsert_thread(
                tx,
                &ThreadShell {
                    id: thread_id.clone(),
                    project_id: Some(proj_id),
                    title: "Active Run Thread".to_owned(),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    provider_instance_id: inst.clone(),
                    model_selection: model.clone(),
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    lineage: ThreadLineage {
                        parent_thread_id: None,
                        relationship_to_parent: None,
                        root_thread_id: thread_id.clone(),
                        side_chat_context_thread_id: None,
                    },
                    forked_from_thread_id: None,
                    forked_from_run_id: None,
                    status: ThreadStatus::Running,
                    active_activity: None,
                    active_run_id: Some(RunId::new("run-active-1")),
                    latest_run_id: Some(RunId::new("run-active-1")),
                    active_provider_thread_id: None,
                    pending_request_count: 0,
                    item_count: 0,
                    last_error: None,
                    latest_message_preview: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    archived_at: None,
                    pinned_at: None,
                    settled_override: None,
                    settled_at: None,
                    unsettled_at: None,
                    snoozed_until: None,
                    last_visited_at: None,
                    last_activity_at: None,
                    unread_override: false,
                    tags: vec![],
                    group: None,
                    workspace: None,
                    link_origin: None,
                    handoff: None,
                    goal: None,
                    side_chat: false,
                    queue_held: false,
                    limit_recovery: None,
                    issues: Vec::new(),
                    pull_requests: Vec::new(),
                    session_epoch: 1,
                    attached_topic_id: None,
                    context_policy: cgear_contracts::ThreadContextPolicy::Normal,
                },
            )?;
            ProjectionStore::upsert_run(
                tx,
                &RunRecord {
                    id: RunId::new("run-active-1"),
                    thread_id,
                    ordinal: 1,
                    status: RunStatus::Running,
                    provider_instance_id: inst,
                    model_selection: model,
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: Some(now.clone()),
                    completed_at: None,
                    error: None,
                    attachments: vec![],
                    usage: None,
                    queue_order: None,
                    follows_thread_selection: false,
                    output_schema: None,
                    structured_output: None,
                    fresh_context: false,
                    delegation_grant: None,
                },
            )?;
            Ok(())
        })
        .expect("seed active run");

        (read_session.access_token, limited_session.access_token)
    };

    let router = build_router(state);

    // Unauthenticated => 401.
    let unauth = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/host/resources")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Missing OrchestrationRead => 403.
    let forbidden = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/host/resources")
                .header(header::AUTHORIZATION, format!("Bearer {no_read_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    // Authorized => 200 with immediate sample and camelCase wire shape.
    let ok = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/host/resources")
                .header(header::AUTHORIZATION, format!("Bearer {read_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::OK);
    let body = to_bytes(ok.into_body(), 1024 * 1024).await.unwrap();
    let raw_json: serde_json::Value = serde_json::from_slice(&body).expect("valid json");
    let current = &raw_json["current"];
    for field in [
        "sampledAt",
        "cpuPercent",
        "cpuCores",
        "loadAvg1m",
        "loadAvg5m",
        "loadAvg15m",
        "memoryTotalBytes",
        "memoryUsedBytes",
        "memoryAvailableBytes",
        "memoryUsedPercent",
        "disk",
        "activeRuns",
        "pressure",
    ] {
        assert!(current.get(field).is_some(), "missing camelCase field {field}");
    }
    assert!(current["disk"].get("mountPath").is_some());
    assert!(current["pressure"].get("sampledAt").is_some());

    let parsed: HostResourcesResponse = serde_json::from_slice(&body).expect("decode response");
    assert_eq!(parsed.history.len(), 1);
    assert_eq!(parsed.current.active_runs, 1);
    assert!(parsed.current.cpu_cores >= 1);
    assert!(parsed.current.disk.total_bytes > 0);
}
