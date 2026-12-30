use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use cgear_contracts::{
    Actor, AuthScope, CreationSource, EnvironmentDescriptor, EnvironmentId, InteractionMode,
    IsoDateTime, ModelSelection, PROTOCOL_VERSION, PairingExchangeRequest, ProjectId, ProjectKind,
    ProjectShell, ProviderInstanceId, RunId, RunRecord, RunStatus, RuntimeMode, ThreadId,
    ThreadLineage, ThreadRelationship, ThreadShell, ThreadStatus, TokenUsage, TopicId,
    TopicLeadMode, TopicProjectBinding, TopicShell, TopicStatus, TopicUsageSummaryResponse,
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
    let dir = TempDir::new("cgear-topic-usage-summary");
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
            Some("topic-usage-reader".to_owned()),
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
            Some("access-only".to_owned()),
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

fn seed_project(app: &TestApp, project_id: &str, title: &str, kind: ProjectKind, now: &str) {
    let mut db = app.state.orchestrator.db().lock().expect("db lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        let ts = IsoDateTime::new(now);
        ProjectionStore::upsert_project(
            tx,
            &ProjectShell {
                id: ProjectId::new(project_id),
                title: title.to_owned(),
                workspace_root: format!("/tmp/{project_id}"),
                project_kind: kind,
                default_model_selection: None,
                created_at: ts.clone(),
                updated_at: ts,
                archived_at: None,
            },
        )?;
        Ok(())
    })
    .expect("seed project");
}

#[allow(clippy::too_many_arguments)]
fn seed_thread(
    app: &TestApp,
    thread_id: &str,
    project_id: &str,
    parent_thread_id: Option<&str>,
    relationship: Option<ThreadRelationship>,
    archived_at: Option<&str>,
    now: &str,
) {
    let mut db = app.state.orchestrator.db().lock().expect("db lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        let tid = ThreadId::new(thread_id);
        let root_id = parent_thread_id
            .map(ThreadId::new)
            .unwrap_or_else(|| tid.clone());
        let ts = IsoDateTime::new(now);
        let inst = ProviderInstanceId::new("claude-main");
        ProjectionStore::upsert_thread(
            tx,
            &ThreadShell {
                id: tid,
                project_id: Some(ProjectId::new(project_id)),
                title: format!("Thread {thread_id}"),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                provider_instance_id: inst.clone(),
                model_selection: ModelSelection {
                    instance_id: inst,
                    model: "claude-sonnet-4-6".to_owned(),
                    options: vec![],
                },
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                lineage: ThreadLineage {
                    parent_thread_id: parent_thread_id.map(ThreadId::new),
                    relationship_to_parent: relationship,
                    root_thread_id: root_id,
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
                updated_at: ts,
                archived_at: archived_at.map(IsoDateTime::new),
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
    .expect("seed thread");
}

fn seed_topic(
    app: &TestApp,
    topic_id: &str,
    slug: &str,
    scratch_project_id: &str,
    lead_thread_id: &str,
    bound_project_id: &str,
    now: &str,
) {
    let mut db = app.state.orchestrator.db().lock().expect("db lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        let tid = TopicId::new(topic_id);
        let ts = IsoDateTime::new(now);
        ProjectionStore::upsert_topic(
            tx,
            &TopicShell {
                id: tid.clone(),
                slug: slug.to_owned(),
                title: format!("Topic {slug}"),
                brief_md: String::new(),
                brief_revision: 1,
                lead_thread_id: ThreadId::new(lead_thread_id),
                scratch_project_id: Some(ProjectId::new(scratch_project_id)),
                lead_mode: TopicLeadMode::ReadOnly,
                strict_enforcement: true,
                worker_runtime_ceiling: RuntimeMode::FullAccess,
                automation_paused: false,
                automation_pause_reason: None,
                max_auto_turns_per_human_turn: 15,
                default_model_selection: None,
                status: TopicStatus::Active,
                revision: 1,
                projects: vec![],
                created_at: ts.clone(),
                updated_at: ts.clone(),
                archived_at: None,
            },
        )?;
        ProjectionStore::upsert_topic_project(
            tx,
            &TopicProjectBinding {
                topic_id: tid,
                project_id: ProjectId::new(bound_project_id),
                is_primary: true,
                note: String::new(),
                added_at: ts,
            },
        )?;
        Ok(())
    })
    .expect("seed topic");
}

#[allow(clippy::too_many_arguments)]
fn seed_run(
    app: &TestApp,
    run_id: &str,
    thread_id: &str,
    ordinal: u64,
    status: RunStatus,
    created_by: Actor,
    creation_source: CreationSource,
    provider_id: &str,
    model_id: &str,
    timestamp: &str,
    usage: Option<TokenUsage>,
) {
    let mut db = app.state.orchestrator.db().lock().expect("db lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        let inst = ProviderInstanceId::new(provider_id);
        let ts = IsoDateTime::new(timestamp);
        let completed_at = if matches!(
            status,
            RunStatus::Completed | RunStatus::Failed | RunStatus::Interrupted | RunStatus::Cancelled
        ) {
            Some(ts.clone())
        } else {
            None
        };
        ProjectionStore::upsert_run(
            tx,
            &RunRecord {
                id: RunId::new(run_id),
                thread_id: ThreadId::new(thread_id),
                ordinal,
                status,
                provider_instance_id: inst.clone(),
                model_selection: ModelSelection {
                    instance_id: inst,
                    model: model_id.to_owned(),
                    options: vec![],
                },
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                created_by,
                creation_source,
                parent_run_id: None,
                delegated_task_id: None,
                requested_at: ts.clone(),
                started_at: if status == RunStatus::Queued {
                    None
                } else {
                    Some(ts)
                },
                completed_at,
                error: None,
                attachments: vec![],
                usage,
                queue_order: None,
                follows_thread_selection: false,
                fresh_context: false,
                output_schema: None,
                structured_output: None,
                delegation_grant: None,
            },
        )?;
        Ok(())
    })
    .expect("seed run");
}

fn seed_remote_delegation(
    app: &TestApp,
    task_id: &str,
    parent_thread_id: &str,
    parent_run_id: &str,
    timestamp: &str,
) {
    let db = app.state.orchestrator.db().lock().expect("db lock");
    db.connection()
        .execute(
            "INSERT INTO remote_delegations (
                task_id, parent_thread_id, parent_run_id, target_environment_id,
                remote_thread_id, remote_run_id, status, created_at, updated_at
             ) VALUES (?1, ?2, ?3, 'env-remote', 'rem-thr', 'rem-run', 'completed', ?4, ?4)",
            params![task_id, parent_thread_id, parent_run_id, timestamp],
        )
        .expect("seed remote delegation");
}

async fn get_json(app: &TestApp, uri: &str, token: Option<&str>) -> (StatusCode, Vec<u8>) {
    let router = build_router(app.state.clone());
    let mut builder = Request::builder().method("GET").uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let response = router
        .oneshot(builder.body(Body::empty()).expect("body"))
        .await
        .expect("response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    (status, bytes.to_vec())
}

#[tokio::test]
async fn topic_usage_summary_isolates_topic_splits_origins_and_tracks_unknown_runs() {
    let app = setup_app();
    let today = chrono::Utc::now().date_naive();
    let today_ts = format!("{today}T10:00:00Z");
    let old_ts = format!("{}T10:00:00Z", today - chrono::Duration::days(20));

    // Auth & validation checks.
    let (status, _) = get_json(&app, "/api/topics/topic-a/usage", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = get_json(&app, "/api/topics/topic-a/usage", Some(&app.no_read_token)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = get_json(
        &app,
        "/api/topics/topic-a/usage?days=0",
        Some(&app.read_token),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = get_json(
        &app,
        "/api/topics/missing-topic/usage",
        Some(&app.read_token),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Projects: shared user project + two separate topic_scratch projects.
    seed_project(&app, "proj-shared", "Shared", ProjectKind::User, &today_ts);
    seed_project(
        &app,
        "scratch-a",
        "Topic A Scratch",
        ProjectKind::TopicScratch,
        &today_ts,
    );
    seed_project(
        &app,
        "scratch-b",
        "Topic B Scratch",
        ProjectKind::TopicScratch,
        &today_ts,
    );

    // Topic A: Lead in scratch-a, active Worker, archived Worker, plain fork, nested sub-subagent.
    seed_thread(&app, "lead-a", "scratch-a", None, None, None, &today_ts);
    seed_topic(
        &app,
        "topic-a",
        "topic-a",
        "scratch-a",
        "lead-a",
        "proj-shared",
        &today_ts,
    );
    seed_thread(
        &app,
        "worker-a1",
        "proj-shared",
        Some("lead-a"),
        Some(ThreadRelationship::Subagent),
        None,
        &today_ts,
    );
    seed_thread(
        &app,
        "worker-a-arch",
        "proj-shared",
        Some("lead-a"),
        Some(ThreadRelationship::Subagent),
        Some(&today_ts),
        &today_ts,
    );
    seed_thread(
        &app,
        "fork-a",
        "proj-shared",
        Some("lead-a"),
        Some(ThreadRelationship::Fork),
        None,
        &today_ts,
    );
    seed_thread(
        &app,
        "grandchild-a",
        "proj-shared",
        Some("worker-a1"),
        Some(ThreadRelationship::Subagent),
        None,
        &today_ts,
    );

    // Unrelated thread in the same bound project + Topic B in the same bound project.
    seed_thread(&app, "plain-shared", "proj-shared", None, None, None, &today_ts);
    seed_thread(&app, "lead-b", "scratch-b", None, None, None, &today_ts);
    seed_topic(
        &app,
        "topic-b",
        "topic-b",
        "scratch-b",
        "lead-b",
        "proj-shared",
        &today_ts,
    );
    seed_thread(
        &app,
        "worker-b1",
        "proj-shared",
        Some("lead-b"),
        Some(ThreadRelationship::Subagent),
        None,
        &today_ts,
    );

    // Topic A Lead runs (scratch project): 1 human, 1 auto-wake, 1 terminal unknown (NULL), 1 in-flight queued (ignored).
    seed_run(
        &app,
        "r-lead-human",
        "lead-a",
        1,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 200,
            cache_write_tokens: 0,
            total_tokens: 350,
        }),
    );
    seed_run(
        &app,
        "r-lead-auto",
        "lead-a",
        2,
        RunStatus::Completed,
        Actor::Agent,
        CreationSource::Server,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 200,
            output_tokens: 100,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 300,
        }),
    );
    seed_run(
        &app,
        "r-lead-unknown-null",
        "lead-a",
        3,
        RunStatus::Completed,
        Actor::Agent,
        CreationSource::Server,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        None,
    );
    seed_run(
        &app,
        "r-lead-running-no-usage",
        "lead-a",
        4,
        RunStatus::Running,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        None,
    );
    // Older Lead run (excluded when days=7).
    seed_run(
        &app,
        "r-lead-old",
        "lead-a",
        5,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        &old_ts,
        Some(TokenUsage {
            input_tokens: 500,
            output_tokens: 100,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 600,
        }),
    );

    // Active Worker runs: 1 delegated (agent/mcp) with usage, 1 human follow-up with corrupt usage_json (unknown).
    seed_run(
        &app,
        "r-w1-auto",
        "worker-a1",
        1,
        RunStatus::Completed,
        Actor::Agent,
        CreationSource::Mcp,
        "codex-main",
        "gpt-5.4",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 400,
            output_tokens: 150,
            cache_read_tokens: 450,
            cache_write_tokens: 0,
            total_tokens: 0, // Fallback to component sum = 1000.
        }),
    );
    seed_run(
        &app,
        "r-w1-unknown-corrupt",
        "worker-a1",
        2,
        RunStatus::Failed,
        Actor::User,
        CreationSource::Client,
        "codex-main",
        "gpt-5.4",
        &today_ts,
        None,
    );
    {
        let db = app.state.orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "UPDATE runs SET usage_json = '{bad-json' WHERE id = 'r-w1-unknown-corrupt'",
                [],
            )
            .expect("corrupt usage_json");
    }

    // Runs that MUST be excluded from Topic A:
    // - archived Worker (both known and unknown)
    seed_run(
        &app,
        "r-w-arch",
        "worker-a-arch",
        1,
        RunStatus::Completed,
        Actor::Agent,
        CreationSource::Mcp,
        "claude-main",
        "claude-opus-4",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 9000,
            output_tokens: 1000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 10000,
        }),
    );
    seed_run(
        &app,
        "r-w-arch-unknown",
        "worker-a-arch",
        2,
        RunStatus::Completed,
        Actor::Agent,
        CreationSource::Mcp,
        "claude-main",
        "claude-opus-4",
        &today_ts,
        None,
    );
    // - plain fork
    seed_run(
        &app,
        "r-fork-a",
        "fork-a",
        1,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "codex-main",
        "gpt-5.4",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 5000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 5500,
        }),
    );
    // - nested sub-subagent
    seed_run(
        &app,
        "r-grandchild-a",
        "grandchild-a",
        1,
        RunStatus::Completed,
        Actor::Agent,
        CreationSource::Mcp,
        "codex-main",
        "gpt-5.4",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 2000,
            output_tokens: 200,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 2200,
        }),
    );
    // - unrelated thread in shared bound project
    seed_run(
        &app,
        "r-plain-shared",
        "plain-shared",
        1,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 4000,
            output_tokens: 1000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 5000,
        }),
    );
    // - Topic B Lead & Worker
    seed_run(
        &app,
        "r-lead-b",
        "lead-b",
        1,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 3000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 3500,
        }),
    );
    seed_run(
        &app,
        "r-worker-b1",
        "worker-b1",
        1,
        RunStatus::Completed,
        Actor::Agent,
        CreationSource::Mcp,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        Some(TokenUsage {
            input_tokens: 7000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 7500,
        }),
    );

    // Remote delegations: 1 recent, 1 older (excluded by days=7).
    seed_remote_delegation(&app, "rem-task-recent", "lead-a", "r-lead-human", &today_ts);
    seed_remote_delegation(&app, "rem-task-old", "lead-a", "r-lead-old", &old_ts);

    // Query with days=7.
    let (status, body) = get_json(
        &app,
        "/api/topics/topic-a/usage?days=7",
        Some(&app.read_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let week: TopicUsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(week.topic_id.as_str(), "topic-a");
    assert_eq!(week.days, Some(7));
    assert!(!week.includes_archived_workers);
    assert_eq!(week.worker_count, 1);
    assert_eq!(week.archived_worker_count, 1);
    assert_eq!(week.remote_delegation_count, 1);

    // Totals: lead-human (350) + lead-auto (300) + w1-auto (1000) = 1650 across 3 known runs, 2 threads.
    assert_eq!(week.totals.total_tokens, 1650);
    assert_eq!(week.totals.run_count, 3);
    assert_eq!(week.totals.thread_count, 2);
    // Lead: 350 + 300 = 650 (2 runs, 1 thread).
    assert_eq!(week.lead.total_tokens, 650);
    assert_eq!(week.lead.run_count, 2);
    assert_eq!(week.lead.thread_count, 1);
    // Workers: 1000 (1 run, 1 thread).
    assert_eq!(week.workers.total_tokens, 1000);
    assert_eq!(week.workers.run_count, 1);
    assert_eq!(week.workers.thread_count, 1);
    // Human vs Auto: human = 350 (1 run), auto = 1300 (2 runs), lead_auto = 300 (1 run).
    assert_eq!(week.human.total_tokens, 350);
    assert_eq!(week.human.run_count, 1);
    assert_eq!(week.auto.total_tokens, 1300);
    assert_eq!(week.auto.run_count, 2);
    assert_eq!(week.lead_auto.total_tokens, 300);
    assert_eq!(week.lead_auto.run_count, 1);

    // Unknown runs: r-lead-unknown-null (lead/auto/lead_auto) + r-w1-unknown-corrupt (worker/human).
    // Running run without usage and archived Worker unknown run are NOT counted.
    assert_eq!(week.unknown_runs.total, 2);
    assert_eq!(week.unknown_runs.lead, 1);
    assert_eq!(week.unknown_runs.workers, 1);
    assert_eq!(week.unknown_runs.human, 1);
    assert_eq!(week.unknown_runs.auto, 1);
    assert_eq!(week.unknown_runs.lead_auto, 1);

    // By model sorted desc by total_tokens: gpt-5.4 (1000), claude-sonnet-4-6 (650).
    assert_eq!(week.by_model.len(), 2);
    assert_eq!(week.by_model[0].model_id, "gpt-5.4");
    assert_eq!(week.by_model[0].totals.total_tokens, 1000);
    assert_eq!(week.by_model[1].model_id, "claude-sonnet-4-6");
    assert_eq!(week.by_model[1].totals.total_tokens, 650);

    // Query All time: includes r-lead-old (600) and rem-task-old.
    let (status, body) = get_json(&app, "/api/topics/topic-a/usage", Some(&app.read_token)).await;
    assert_eq!(status, StatusCode::OK);
    let all: TopicUsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(all.days, None);
    assert_eq!(all.totals.total_tokens, 2250);
    assert_eq!(all.totals.run_count, 4);
    assert_eq!(all.lead.total_tokens, 1250);
    assert_eq!(all.human.total_tokens, 950);
    assert_eq!(all.auto.total_tokens, 1300);
    assert_eq!(all.remote_delegation_count, 2);
}

#[tokio::test]
async fn topic_usage_summary_classifies_degenerate_usage_json_and_excludes_invalid_dates_from_bounded_ranges() {
    let app = setup_app();
    let today = chrono::Utc::now().date_naive();
    let today_ts = format!("{today}T10:00:00Z");

    seed_project(&app, "proj-edge", "Edge", ProjectKind::User, &today_ts);
    seed_project(
        &app,
        "scratch-edge",
        "Edge Scratch",
        ProjectKind::TopicScratch,
        &today_ts,
    );
    seed_thread(&app, "lead-edge", "scratch-edge", None, None, None, &today_ts);
    seed_topic(
        &app,
        "topic-edge",
        "topic-edge",
        "scratch-edge",
        "lead-edge",
        "proj-edge",
        &today_ts,
    );

    // Known explicit zero usage must stay known.
    seed_run(
        &app,
        "r-explicit-zero",
        "lead-edge",
        1,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        &today_ts,
        None,
    );
    // Degenerate JSON payloads without recognized token fields must be unknownRuns.
    for (ord, (id, json)) in [
        ("r-empty-obj", "{}"),
        ("r-empty-arr", "[]"),
        ("r-bad-field", r#"{"bad":1}"#),
    ]
    .into_iter()
    .enumerate()
    {
        seed_run(
            &app,
            id,
            "lead-edge",
            (ord as u64) + 2,
            RunStatus::Completed,
            Actor::Agent,
            CreationSource::Server,
            "claude-main",
            "claude-sonnet-4-6",
            &today_ts,
            None,
        );
        let db = app.state.orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "UPDATE runs SET usage_json = ?1 WHERE id = ?2",
                params![json, id],
            )
            .expect("update usage_json");
    }
    // Invalid-timestamp run and remote delegation must be excluded from bounded ranges, included in All.
    seed_run(
        &app,
        "r-invalid-date",
        "lead-edge",
        5,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        "not-a-timestamp",
        Some(TokenUsage {
            input_tokens: 400,
            output_tokens: 100,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 500,
        }),
    );
    // Future-dated run and remote delegation must be excluded from bounded ranges, included in All.
    let tomorrow_ts = format!("{}T10:00:00Z", today + chrono::Duration::days(1));
    seed_run(
        &app,
        "r-future-date",
        "lead-edge",
        6,
        RunStatus::Completed,
        Actor::User,
        CreationSource::Client,
        "claude-main",
        "claude-sonnet-4-6",
        &tomorrow_ts,
        Some(TokenUsage {
            input_tokens: 200,
            output_tokens: 50,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 250,
        }),
    );
    seed_remote_delegation(
        &app,
        "rem-future-date",
        "lead-edge",
        "r-explicit-zero",
        &tomorrow_ts,
    );
    seed_remote_delegation(
        &app,
        "rem-invalid-date",
        "lead-edge",
        "r-explicit-zero",
        "9999-99-99T00:00:00Z",
    );
    {
        let db = app.state.orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "UPDATE runs SET usage_json = ?1 WHERE id = 'r-explicit-zero'",
                params![r#"{"totalTokens": 0}"#],
            )
            .expect("set explicit zero");
    }

    let (status, body) = get_json(
        &app,
        "/api/topics/topic-edge/usage?days=7",
        Some(&app.read_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let week: TopicUsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(week.totals.run_count, 1);
    assert_eq!(week.totals.total_tokens, 0);
    assert_eq!(week.unknown_runs.total, 3);
    assert_eq!(week.unknown_runs.lead, 3);
    assert_eq!(week.unknown_runs.auto, 3);
    assert_eq!(week.unknown_runs.lead_auto, 3);
    assert_eq!(week.remote_delegation_count, 0);

    let (status, body) =
        get_json(&app, "/api/topics/topic-edge/usage", Some(&app.read_token)).await;
    assert_eq!(status, StatusCode::OK);
    let all: TopicUsageSummaryResponse = serde_json::from_slice(&body).expect("json");
    assert_eq!(all.totals.run_count, 3);
    assert_eq!(all.totals.total_tokens, 750);
    assert_eq!(all.unknown_runs.total, 3);
    assert_eq!(all.remote_delegation_count, 2);
}
