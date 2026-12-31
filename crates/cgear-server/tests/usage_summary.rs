use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use cgear_contracts::{
    Actor, AuthScope, CreationSource, EnvironmentDescriptor, EnvironmentId, InteractionMode,
    IsoDateTime, ModelSelection, PairingExchangeRequest, ProjectId, ProjectShell, PROTOCOL_VERSION,
    ProviderInstanceId, RunId, RunRecord, RunStatus, RuntimeMode, ThreadId, ThreadLineage,
    ThreadShell, ThreadStatus, TokenUsage, UsageSummaryResponse,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::{AppState, build_router};
use rusqlite::params;
use tower::ServiceExt;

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

struct TestApp {
    _dir: TempDir,
    state: AppState,
    read_token: String,
    no_read_token: String,
}

fn setup_app() -> TestApp {
    let dir = TempDir::new("cgear-usage-summary");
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
    );

    let (read_token, no_read_token) = {
        let env_desc = EnvironmentDescriptor {
            environment_id: EnvironmentId::new("env-test"),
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
            Some("usage-reader".to_owned()),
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
        .expect("exchange");

        let no_read_invite = create_invite(
            &mut db,
            Some("settings-only".to_owned()),
            vec![AuthScope::AccessRead],
            RuntimeMode::Auto,
            300,
        )
        .expect("no-read invite");
        let no_read_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: no_read_invite.code,
                device_label: "other".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange");
        (read_session.access_token, no_read_session.access_token)
    };

    TestApp {
        _dir: dir,
        state,
        read_token,
        no_read_token,
    }
}

fn seed_project_and_thread(
    app: &TestApp,
    project_id: &str,
    project_title: &str,
    thread_id: &str,
    provider_id: &str,
    model_id: &str,
    now: &str,
) {
    let mut db = app.state.orchestrator.db().lock().expect("db lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        let pid = ProjectId::new(project_id);
        let tid = ThreadId::new(thread_id);
        let inst = ProviderInstanceId::new(provider_id);
        let model = ModelSelection {
            instance_id: inst.clone(),
            model: model_id.to_owned(),
            options: vec![],
        };
        let ts = IsoDateTime::new(now);

        if ProjectionStore::get_project_shell(tx, &pid)?.is_none() {
            ProjectionStore::upsert_project(
                tx,
                &ProjectShell {
                    id: pid.clone(),
                    title: project_title.to_owned(),
                    workspace_root: format!("/tmp/{project_id}"),
                    default_model_selection: None,
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                    archived_at: None,
                },
            )?;
        }

        ProjectionStore::upsert_thread(
            tx,
            &ThreadShell {
                id: tid.clone(),
                project_id: Some(pid),
                title: format!("Thread {thread_id}"),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                provider_instance_id: inst,
                model_selection: model,
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                lineage: ThreadLineage {
                    parent_thread_id: None,
                    relationship_to_parent: None,
                    root_thread_id: tid,
                    side_chat_context_thread_id: None,
                },
                forked_from_thread_id: None,
                forked_from_run_id: None,
                status: ThreadStatus::Idle,
                active_activity: None,
                active_run_id: None,
                latest_run_id: None,
                active_provider_thread_id: None,
                pending_request_count: 0,
                item_count: 0,
                last_error: None,
                latest_message_preview: None,
                created_at: ts.clone(),
                updated_at: ts.clone(),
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
        Ok(())
    })
    .expect("commit project and thread");
}

#[allow(clippy::too_many_arguments)]
fn seed_run(
    app: &TestApp,
    run_id: &str,
    thread_id: &str,
    ordinal: u64,
    provider_id: &str,
    model_id: &str,
    requested_at: &str,
    completed_at: Option<&str>,
    usage: Option<TokenUsage>,
) {
    let mut db = app.state.orchestrator.db().lock().expect("db lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        let inst = ProviderInstanceId::new(provider_id);
        ProjectionStore::upsert_run(
            tx,
            &RunRecord {
                id: RunId::new(run_id),
                thread_id: ThreadId::new(thread_id),
                ordinal,
                status: RunStatus::Completed,
                provider_instance_id: inst.clone(),
                model_selection: ModelSelection {
                    instance_id: inst,
                    model: model_id.to_owned(),
                    options: vec![],
                },
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                parent_run_id: None,
                delegated_task_id: None,
                requested_at: IsoDateTime::new(requested_at),
                started_at: Some(IsoDateTime::new(requested_at)),
                completed_at: completed_at.map(IsoDateTime::new),
                error: None,
                attachments: vec![],
                usage,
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
    .expect("commit run");
}

async fn get_usage(
    app: &TestApp,
    path: &str,
    token: Option<&str>,
) -> (StatusCode, Vec<u8>) {
    let mut builder = Request::builder().uri(path).method("GET");
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = build_router(app.state.clone())
        .oneshot(builder.body(Body::empty()).expect("body"))
        .await
        .expect("response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    (status, bytes.to_vec())
}

fn day_rfc3339(days_ago: i64, hour: u32) -> (String, String) {
    let date = chrono::Utc::now().date_naive() - chrono::Duration::days(days_ago);
    let ymd = date.format("%Y-%m-%d").to_string();
    (ymd.clone(), format!("{ymd}T{hour:02}:15:00Z"))
}

#[tokio::test]
async fn usage_summary_auth_and_empty_db() {
    let app = setup_app();

    let (status, _) = get_usage(&app, "/api/usage/summary", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = get_usage(&app, "/api/usage/summary", Some(&app.no_read_token)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = get_usage(&app, "/api/usage/summary?days=0", Some(&app.read_token)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, body) = get_usage(&app, "/api/usage/summary", Some(&app.read_token)).await;
    assert_eq!(status, StatusCode::OK);
    let summary: UsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(summary.days, None);
    assert_eq!(summary.totals.input_tokens, 0);
    assert_eq!(summary.totals.output_tokens, 0);
    assert_eq!(summary.totals.cache_read_tokens, 0);
    assert_eq!(summary.totals.cache_write_tokens, 0);
    assert_eq!(summary.totals.total_tokens, 0);
    assert_eq!(summary.totals.run_count, 0);
    assert_eq!(summary.totals.thread_count, 0);
    assert!(summary.daily.is_empty());
    assert!(summary.by_model.is_empty());
    assert!(summary.by_project.is_empty());
}

#[tokio::test]
async fn usage_summary_aggregates_and_filters() {
    let app = setup_app();
    let (today, today_ts) = day_rfc3339(0, 10);
    let (two_days_ago, two_days_ts) = day_rfc3339(2, 14);
    let (_twenty_days_ago, twenty_days_ts) = day_rfc3339(20, 8);

    seed_project_and_thread(
        &app,
        "proj-alpha",
        "Alpha",
        "thr-a1",
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
    );
    seed_project_and_thread(
        &app,
        "proj-alpha",
        "Alpha",
        "thr-a2",
        "codex-main",
        "gpt-5.4",
        &two_days_ts,
    );
    seed_project_and_thread(
        &app,
        "proj-beta",
        "Beta",
        "thr-b1",
        "claude-main",
        "claude-sonnet-4-6",
        &twenty_days_ts,
    );

    // Run 1: today, Alpha/thr-a1, Claude with cache read & write.
    seed_run(
        &app,
        "run-1",
        "thr-a1",
        1,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(&today_ts),
        Some(TokenUsage {
            input_tokens: 100,
            output_tokens: 40,
            cache_read_tokens: 900,
            cache_write_tokens: 200,
            total_tokens: 1240,
            context_tokens: None,
        }),
    );
    // Run 2: today, Alpha/thr-a1, Claude with total_tokens=0 (fallback sum).
    seed_run(
        &app,
        "run-2",
        "thr-a1",
        2,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(&today_ts),
        Some(TokenUsage {
            input_tokens: 50,
            output_tokens: 25,
            cache_read_tokens: 100,
            cache_write_tokens: 0,
            total_tokens: 0,
            context_tokens: None,
        }),
    );
    // Run 3: today, NULL usage (skipped).
    seed_run(
        &app,
        "run-3",
        "thr-a1",
        3,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(&today_ts),
        None,
    );
    // Run 4: today, malformed usage JSON (skipped safely).
    seed_run(
        &app,
        "run-4",
        "thr-a1",
        4,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(&today_ts),
        None,
    );
    {
        let db = app.state.orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "UPDATE runs SET usage_json = ?1 WHERE id = ?2",
                params!["{not-valid-json", "run-4"],
            )
            .expect("corrupt usage_json");
    }
    // Run 5: 2 days ago, Alpha/thr-a2, Codex.
    seed_run(
        &app,
        "run-5",
        "thr-a2",
        1,
        "codex-main",
        "gpt-5.4",
        &two_days_ts,
        Some(&two_days_ts),
        Some(TokenUsage {
            input_tokens: 300,
            output_tokens: 100,
            cache_read_tokens: 400,
            cache_write_tokens: 0,
            total_tokens: 800,
            context_tokens: None,
        }),
    );
    // Run 6: 20 days ago, Beta/thr-b1, Claude (excluded by days=7).
    seed_run(
        &app,
        "run-6",
        "thr-b1",
        1,
        "claude-main",
        "claude-sonnet-4-6",
        &twenty_days_ts,
        Some(&twenty_days_ts),
        Some(TokenUsage {
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_tokens: 2000,
            cache_write_tokens: 100,
            total_tokens: 3600,
            context_tokens: None,
        }),
    );

    // 1. All-time summary.
    let (status, body) = get_usage(&app, "/api/usage/summary", Some(&app.read_token)).await;
    assert_eq!(status, StatusCode::OK);
    let all: UsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(all.totals.input_tokens, 1450);
    assert_eq!(all.totals.output_tokens, 665);
    assert_eq!(all.totals.cache_read_tokens, 3400);
    assert_eq!(all.totals.cache_write_tokens, 300);
    assert_eq!(all.totals.total_tokens, 5815);
    assert_eq!(all.totals.run_count, 4);
    assert_eq!(all.totals.thread_count, 3);
    assert_eq!(all.daily.len(), 3);
    assert_eq!(all.by_model.len(), 2);
    assert_eq!(all.by_model[0].model_id, "claude-sonnet-4-6");
    assert_eq!(all.by_model[0].totals.total_tokens, 5015);
    assert_eq!(all.by_model[0].totals.thread_count, 2);
    assert_eq!(all.by_model[1].model_id, "gpt-5.4");
    assert_eq!(all.by_model[1].totals.total_tokens, 800);
    assert_eq!(all.by_project.len(), 2);
    assert_eq!(all.by_project[0].project_id.as_str(), "proj-beta");
    assert_eq!(all.by_project[0].project_name, "Beta");
    assert_eq!(all.by_project[1].project_id.as_str(), "proj-alpha");
    assert_eq!(all.by_project[1].totals.total_tokens, 2215);
    assert_eq!(all.by_project[1].totals.thread_count, 2);

    // 2. 7-day window filter excludes Beta's 20-day-old run.
    let (status, body) = get_usage(&app, "/api/usage/summary?days=7", Some(&app.read_token)).await;
    assert_eq!(status, StatusCode::OK);
    let week: UsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(week.days, Some(7));
    assert_eq!(week.totals.total_tokens, 2215);
    assert_eq!(week.totals.run_count, 3);
    assert_eq!(week.totals.thread_count, 2);
    assert_eq!(week.daily.len(), 2);
    assert_eq!(week.daily[0].date, two_days_ago);
    assert_eq!(week.daily[1].date, today);
    assert_eq!(week.daily[1].totals.total_tokens, 1415);
    assert_eq!(week.daily[1].totals.thread_count, 1);
    assert_eq!(week.by_project.len(), 1);
    assert_eq!(week.by_project[0].project_id.as_str(), "proj-alpha");

    // 3. projectId filter.
    let (status, body) = get_usage(
        &app,
        "/api/usage/summary?projectId=proj-beta",
        Some(&app.read_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let beta: UsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(beta.totals.total_tokens, 3600);
    assert_eq!(beta.totals.run_count, 1);
    assert_eq!(beta.by_project.len(), 1);
    assert_eq!(beta.by_project[0].project_id.as_str(), "proj-beta");

    // 4. providerInstanceId filter.
    let (status, body) = get_usage(
        &app,
        "/api/usage/summary?providerInstanceId=codex-main",
        Some(&app.read_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let codex: UsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(codex.totals.total_tokens, 800);
    assert_eq!(codex.by_model.len(), 1);
    assert_eq!(codex.by_model[0].provider_instance_id.as_str(), "codex-main");
}
