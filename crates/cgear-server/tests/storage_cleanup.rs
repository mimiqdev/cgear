use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use cgear_contracts::{
    Actor, AuthScope, ChatAttachment, CreationSource, EnvironmentDescriptor, EnvironmentId,
    InteractionMode, IsoDateTime, ModelSelection, PROTOCOL_VERSION, PairingExchangeRequest,
    ProjectId, ProjectShell, ProviderInstanceId, RunId, RunRecord, RunStatus, RuntimeMode,
    StorageCleanupAction, StorageCleanupReport, StorageCleanupRequest, StorageSummaryResponse,
    ThreadId, ThreadLineage, ThreadShell, ThreadStatus, WorkspaceBackendKind, WorkspaceBinding,
    WorkspaceMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::{AppState, build_router};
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
    dir: TempDir,
    state: AppState,
    read_token: String,
    operate_token: String,
    no_access_token: String,
}

fn setup_app() -> TestApp {
    let dir = TempDir::new("cgear-storage-cleanup");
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

    let (read_token, operate_token, no_access_token) = {
        let env_desc = EnvironmentDescriptor {
            environment_id: EnvironmentId::new("env-storage-test"),
            name: "storage-test".to_owned(),
            version: state.version.clone(),
            protocol_version: PROTOCOL_VERSION,
            listen_addr: state.listen_addr.clone(),
            requires_pairing: true,
            server_public_key: None,
            providers: vec![],
        };
        let mut db = state.orchestrator.db().lock().expect("db lock");
        let mint = |db: &mut Database, label: &str, scopes: Vec<AuthScope>| -> String {
            let invite = create_invite(db, Some(label.to_owned()), scopes, RuntimeMode::Auto, 300)
                .expect("invite");
            exchange_invite(
                db,
                &PairingExchangeRequest {
                    code: invite.code,
                    device_label: label.to_owned(),
                    device_os: None,
                    device_type: None,
                },
                env_desc.clone(),
            )
            .expect("exchange")
            .access_token
        };
        (
            mint(&mut db, "reader", vec![AuthScope::OrchestrationRead]),
            mint(
                &mut db,
                "operator",
                vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            ),
            mint(&mut db, "other", vec![AuthScope::AccessRead]),
        )
    };

    TestApp {
        dir,
        state,
        read_token,
        operate_token,
        no_access_token,
    }
}

#[cfg(unix)]
fn backdate_mtime_secs(path: &Path, seconds_ago: i64) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::time::{SystemTime, UNIX_EPOCH};

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("unix epoch")
        .as_secs() as i64;
    let target = now_secs.saturating_sub(seconds_ago);
    let times = [
        libc::timeval {
            tv_sec: target,
            tv_usec: 0,
        },
        libc::timeval {
            tv_sec: target,
            tv_usec: 0,
        },
    ];
    let c_path = CString::new(path.as_os_str().as_bytes()).expect("cstring path");
    let rc = unsafe { libc::utimes(c_path.as_ptr(), times.as_ptr()) };
    assert_eq!(rc, 0, "utimes failed for {}", path.display());
}

fn init_git_repo(repo_dir: &Path) {
    std::fs::create_dir_all(repo_dir).expect("mkdir repo");
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(repo_dir)
            .args(args)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@cgear.local"]);
    run(&["config", "user.name", "C-Gear Test"]);
    std::fs::write(repo_dir.join("README.md"), "hello\n").expect("write readme");
    run(&["add", "README.md"]);
    run(&["commit", "-m", "init"]);
}

fn add_git_worktree(repo_dir: &Path, worktree_dir: &Path, branch: &str) {
    if let Some(parent) = worktree_dir.parent() {
        std::fs::create_dir_all(parent).expect("mkdir parent");
    }
    let out = Command::new("git")
        .current_dir(repo_dir)
        .args(["worktree", "add", "-b", branch])
        .arg(worktree_dir)
        .arg("main")
        .output()
        .expect("git worktree add");
    assert!(
        out.status.success(),
        "git worktree add failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[allow(clippy::too_many_arguments)]
fn seed_thread_and_run(
    app: &TestApp,
    project_id: &str,
    project_root: &Path,
    thread_id: &str,
    worktree_path: Option<&Path>,
    archived: bool,
    run_status: Option<RunStatus>,
    attachments: Vec<ChatAttachment>,
) {
    let mut db = app.state.orchestrator.db().lock().expect("db lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        let pid = ProjectId::new(project_id);
        let tid = ThreadId::new(thread_id);
        let inst = ProviderInstanceId::new("pi");
        let model = ModelSelection {
            instance_id: inst.clone(),
            model: "test-model".to_owned(),
            options: vec![],
        };
        let ts = IsoDateTime::new("2026-12-25T09:00:00Z");
        if ProjectionStore::get_project_shell(tx, &pid)?.is_none() {
            ProjectionStore::upsert_project(
                tx,
                &ProjectShell {
                    id: pid.clone(),
                    title: "Storage Test".to_owned(),
                    workspace_root: project_root.to_string_lossy().into_owned(),
                    default_model_selection: None,
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                    archived_at: None,
                },
            )?;
        }
        let workspace = worktree_path.map(|wt| WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: wt.to_string_lossy().into_owned(),
            branch: Some(format!("mmq/{thread_id}")),
            base_commit: None,
            repositories: vec![],
            layerfs: None,
        });
        let run_id = run_status.map(|_| RunId::new(format!("run-{thread_id}")));
        let active_run_id = match run_status {
            Some(RunStatus::Queued | RunStatus::Running) => run_id.clone(),
            _ => None,
        };
        ProjectionStore::upsert_thread(
            tx,
            &ThreadShell {
                id: tid.clone(),
                project_id: Some(pid),
                title: format!("Thread {thread_id}"),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                provider_instance_id: inst.clone(),
                model_selection: model.clone(),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                lineage: ThreadLineage {
                    parent_thread_id: None,
                    relationship_to_parent: None,
                    root_thread_id: tid.clone(),
                    side_chat_context_thread_id: None,
                },
                forked_from_thread_id: None,
                forked_from_run_id: None,
                status: match run_status {
                    Some(RunStatus::Running) => ThreadStatus::Running,
                    _ => ThreadStatus::Idle,
                },
                active_activity: None,
                active_run_id,
                latest_run_id: run_id.clone(),
                active_provider_thread_id: None,
                pending_request_count: 0,
                item_count: 0,
                last_error: None,
                latest_message_preview: None,
                created_at: ts.clone(),
                updated_at: ts.clone(),
                archived_at: if archived { Some(ts.clone()) } else { None },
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
                workspace,
                link_origin: None,
                handoff: None,
                goal: None,
                queue_held: false,
                limit_recovery: None,
                side_chat: false,
                issues: vec![],
                pull_requests: vec![],
                session_epoch: 1,
                attached_topic_id: None,
                context_policy: cgear_contracts::ThreadContextPolicy::Normal,
            },
        )?;
        if let (Some(rid), Some(status)) = (run_id, run_status) {
            ProjectionStore::upsert_run(
                tx,
                &RunRecord {
                    id: rid,
                    thread_id: tid,
                    ordinal: 1,
                    status,
                    provider_instance_id: inst,
                    model_selection: model,
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: ts.clone(),
                    started_at: Some(ts.clone()),
                    completed_at: matches!(status, RunStatus::Completed).then(|| ts.clone()),
                    error: None,
                    attachments,
                    usage: None,
                    queue_order: None,
                    follows_thread_selection: false,
                    output_schema: None,
                    structured_output: None,
                    fresh_context: false,
                    delegation_grant: None,
                },
            )?;
        }
        Ok(())
    })
    .expect("seed db");
}

async fn get_summary(state: &AppState, token: &str) -> (StatusCode, Vec<u8>) {
    let app = build_router(state.clone());
    let req = Request::builder()
        .method("GET")
        .uri("/api/storage/summary")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .expect("request");
    let resp = app.oneshot(req).await.expect("response");
    let status = resp.status();
    let body = to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("bytes");
    (status, body.to_vec())
}

async fn post_cleanup(
    state: &AppState,
    token: &str,
    payload: &StorageCleanupRequest,
) -> (StatusCode, Vec<u8>) {
    let app = build_router(state.clone());
    let req = Request::builder()
        .method("POST")
        .uri("/api/storage/cleanup")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(payload).expect("json")))
        .expect("request");
    let resp = app.oneshot(req).await.expect("response");
    let status = resp.status();
    let body = to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("bytes");
    (status, body.to_vec())
}

#[tokio::test]
async fn storage_routes_enforce_auth_scopes() {
    let app = setup_app();

    let (status, _) = get_summary(&app.state, &app.no_access_token).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = get_summary(&app.state, &app.read_token).await;
    assert_eq!(status, StatusCode::OK);

    let req = StorageCleanupRequest::default();
    let (status, _) = post_cleanup(&app.state, &app.read_token, &req).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn storage_summary_and_cleanup_handle_attachments_worktrees_and_dry_run() {
    let app = setup_app();
    let repo_dir = app.dir.path.join("repo");
    init_git_repo(&repo_dir);

    // Prepare attachments: 1 referenced, 1 expired orphan, 1 fresh orphan, 1 pending reservation.
    let referenced = app
        .state
        .attachment_store
        .save_bytes("kept.png", "image/png", b"referenced-attachment-bytes")
        .expect("save referenced");
    let ref_path = app
        .state
        .attachment_store
        .root_dir()
        .join(format!("{}.png", referenced.id));
    let old_orphan = app
        .state
        .attachment_store
        .save_bytes("old.png", "image/png", &[7u8; 4096])
        .expect("save old orphan");
    let old_orphan_path = app
        .state
        .attachment_store
        .root_dir()
        .join(format!("{}.png", old_orphan.id));
    #[cfg(unix)]
    backdate_mtime_secs(&old_orphan_path, 3600);

    let fresh_orphan = app
        .state
        .attachment_store
        .save_bytes("fresh.png", "image/png", &[3u8; 1024])
        .expect("save fresh orphan");
    let fresh_orphan_path = app
        .state
        .attachment_store
        .root_dir()
        .join(format!("{}.png", fresh_orphan.id));

    let pending = app
        .state
        .attachment_store
        .reserve_upload("uploading.png", "image/png", 512, None)
        .expect("reserve upload");
    let pending_part_path = app
        .state
        .attachment_store
        .root_dir()
        .join(format!("{}.part", pending.id));
    std::fs::write(&pending_part_path, [9u8; 512]).expect("write part");
    #[cfg(unix)]
    backdate_mtime_secs(&pending_part_path, 3600);

    // Prepare temp files: 1 expired, 1 fresh.
    let tmp_dir = app.dir.path.join("tmp");
    std::fs::create_dir_all(&tmp_dir).expect("mkdir tmp");
    let old_tmp = tmp_dir.join("expired.tmp");
    std::fs::write(&old_tmp, [1u8; 2048]).expect("write old tmp");
    #[cfg(unix)]
    backdate_mtime_secs(&old_tmp, 7200);
    let fresh_tmp = tmp_dir.join("fresh.tmp");
    std::fs::write(&fresh_tmp, [2u8; 512]).expect("write fresh tmp");

    // Prepare worktrees:
    // 1. idle worktree with target/
    let wt_idle = app.state.worktrees_root.join("thread-idle");
    add_git_worktree(&repo_dir, &wt_idle, "mmq/idle");
    std::fs::create_dir_all(wt_idle.join("target/debug")).expect("mkdir idle target");
    std::fs::write(wt_idle.join("target/debug/bin"), [5u8; 8192]).expect("write idle target");

    // 2. active/running worktree with target/
    let wt_active = app.state.worktrees_root.join("thread-active");
    add_git_worktree(&repo_dir, &wt_active, "mmq/active");
    std::fs::create_dir_all(wt_active.join("target/debug")).expect("mkdir active target");
    std::fs::write(wt_active.join("target/debug/bin"), [6u8; 4096]).expect("write active target");

    // 3. archived clean worktree
    let wt_archived_clean = app.state.worktrees_root.join("thread-arch-clean");
    add_git_worktree(&repo_dir, &wt_archived_clean, "mmq/arch-clean");

    // 4. archived dirty worktree
    let wt_archived_dirty = app.state.worktrees_root.join("thread-arch-dirty");
    add_git_worktree(&repo_dir, &wt_archived_dirty, "mmq/arch-dirty");
    std::fs::write(wt_archived_dirty.join("uncommitted.txt"), "dirty").expect("write dirty");

    // Seed DB threads & runs.
    seed_thread_and_run(
        &app,
        "proj-1",
        &repo_dir,
        "thread-idle",
        Some(&wt_idle),
        false,
        Some(RunStatus::Completed),
        vec![referenced],
    );
    seed_thread_and_run(
        &app,
        "proj-1",
        &repo_dir,
        "thread-active",
        Some(&wt_active),
        false,
        Some(RunStatus::Running),
        vec![],
    );
    seed_thread_and_run(
        &app,
        "proj-1",
        &repo_dir,
        "thread-arch-clean",
        Some(&wt_archived_clean),
        true,
        Some(RunStatus::Completed),
        vec![],
    );
    seed_thread_and_run(
        &app,
        "proj-1",
        &repo_dir,
        "thread-arch-dirty",
        Some(&wt_archived_dirty),
        true,
        Some(RunStatus::Completed),
        vec![],
    );

    // 1. Summary check
    let (status, body) = get_summary(&app.state, &app.read_token).await;
    assert_eq!(status, StatusCode::OK);
    let summary: StorageSummaryResponse = serde_json::from_slice(&body).expect("parse summary");
    assert!(summary.database_bytes > 0);
    assert!(summary.disk_total_bytes > 0);
    assert_eq!(summary.attachment_count, 4);
    assert_eq!(summary.orphan_attachment_count, 1);
    assert_eq!(summary.orphan_attachment_bytes, 4096);
    assert_eq!(summary.worktree_count, 4);
    assert_eq!(summary.worktree_target_count, 2);
    assert_eq!(summary.worktree_target_bytes, 8192 + 4096);
    assert_eq!(summary.archived_clean_worktree_count, 1);
    assert_eq!(summary.temp_bytes, 2048 + 512);
    assert!(summary.last_cleanup_at.is_none());

    // 2. Dry run check — deletes nothing, reports accurate would_delete bytes.
    let dry_req = StorageCleanupRequest {
        dry_run: true,
        orphan_attachments: true,
        wal_checkpoint: true,
        vacuum: false,
        stale_worktree_targets: true,
        archived_clean_worktrees: true,
        temp_files: true,
    };
    let (status, body) = post_cleanup(&app.state, &app.operate_token, &dry_req).await;
    assert_eq!(status, StatusCode::OK);
    let dry_report: StorageCleanupReport = serde_json::from_slice(&body).expect("parse dry report");
    assert!(dry_report.dry_run);
    assert_eq!(dry_report.deleted_count, 0);
    assert!(
        dry_report
            .entries
            .iter()
            .any(|e| e.category == "orphan_attachment"
                && e.action == StorageCleanupAction::WouldDelete
                && e.bytes == 4096)
    );
    assert!(
        dry_report
            .entries
            .iter()
            .any(|e| e.category == "worktree_target"
                && e.action == StorageCleanupAction::WouldDelete
                && e.bytes == 8192)
    );
    assert!(
        dry_report
            .entries
            .iter()
            .any(|e| e.category == "archived_worktree"
                && e.action == StorageCleanupAction::WouldDelete)
    );
    assert!(old_orphan_path.exists());
    assert!(wt_idle.join("target").exists());
    assert!(wt_archived_clean.exists());
    assert!(old_tmp.exists());

    // 3. Real cleanup run.
    let live_req = StorageCleanupRequest {
        dry_run: false,
        ..dry_req
    };
    let (status, body) = post_cleanup(&app.state, &app.operate_token, &live_req).await;
    assert_eq!(status, StatusCode::OK);
    let live_report: StorageCleanupReport =
        serde_json::from_slice(&body).expect("parse live report");
    assert!(!live_report.dry_run);
    assert!(live_report.deleted_count >= 4);
    assert!(live_report.reclaimed_bytes >= 4096 + 8192 + 2048);

    // Expired orphan deleted; referenced, fresh, and pending preserved.
    assert!(!old_orphan_path.exists());
    assert!(ref_path.exists());
    assert!(fresh_orphan_path.exists());
    assert!(pending_part_path.exists());

    // Expired temp deleted; fresh temp preserved.
    assert!(!old_tmp.exists());
    assert!(fresh_tmp.exists());

    // Idle target/ deleted; active target/ preserved & skipped.
    assert!(!wt_idle.join("target").exists());
    assert!(wt_active.join("target").exists());
    assert!(live_report.entries.iter().any(|e| {
        e.category == "worktree_target"
            && e.action == StorageCleanupAction::Skipped
            && e.path.contains("thread-active")
    }));

    // Clean archived worktree removed; dirty archived worktree skipped & preserved.
    assert!(!wt_archived_clean.exists());
    assert!(wt_archived_dirty.exists());
    assert!(live_report.entries.iter().any(|e| {
        e.category == "archived_worktree"
            && e.action == StorageCleanupAction::Skipped
            && e.path.contains("thread-arch-dirty")
    }));

    // WAL checkpoint recorded & metadata persisted.
    assert!(live_report.entries.iter().any(|e| {
        e.category == "wal_checkpoint" && e.action == StorageCleanupAction::Checkpointed
    }));
    assert!(live_report.summary_after.last_cleanup_at.is_some());
    assert_eq!(
        live_report.summary_after.last_reclaimed_bytes,
        Some(live_report.reclaimed_bytes)
    );
    assert_eq!(live_report.summary_after.orphan_attachment_count, 0);
    assert_eq!(live_report.summary_after.worktree_target_count, 1);
    assert_eq!(live_report.summary_after.archived_clean_worktree_count, 0);
}

#[tokio::test]
async fn storage_cleanup_never_deletes_layerfs_workspace_or_target() {
    let app = setup_app();
    let repo_dir = app.dir.path.join("repo-lfs");
    init_git_repo(&repo_dir);

    let lfs_dir = app.state.worktrees_root.join("thread-layerfs");
    std::fs::create_dir_all(lfs_dir.join(".git")).expect("mkdir fake standalone .git");
    std::fs::create_dir_all(lfs_dir.join("target/debug")).expect("mkdir lfs target");
    std::fs::write(lfs_dir.join("target/debug/bin"), [7u8; 4096]).expect("write lfs target");
    std::fs::write(lfs_dir.join("keep.txt"), "keep").expect("write keep");

    seed_thread_and_run(
        &app,
        "proj-lfs",
        &repo_dir,
        "thread-layerfs",
        Some(&lfs_dir),
        true,
        Some(RunStatus::Completed),
        vec![],
    );
    {
        let binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: lfs_dir.to_string_lossy().into_owned(),
            branch: Some("thread-layerfs".to_owned()),
            base_commit: None,
            repositories: vec![],
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/proj-lfs".to_owned(),
                branch: "thread-layerfs".to_owned(),
                parent_branch: None,
                workspace_handle: "host:thread-layerfs".to_owned(),
                workspace_id: None,
                caller: None,
                base_layerfs_commit: None,
                last_commit_id: None,
            }),
        };
        let json = serde_json::to_string(&binding).expect("serialize layerfs binding");
        let db = app.state.orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "UPDATE threads SET workspace_json = ?1 WHERE id = 'thread-layerfs'",
                [json],
            )
            .expect("update workspace_json");
    }

    let req = StorageCleanupRequest {
        dry_run: false,
        orphan_attachments: false,
        stale_worktree_targets: true,
        archived_clean_worktrees: true,
        temp_files: false,
        wal_checkpoint: false,
        vacuum: false,
    };
    let (status, body) = post_cleanup(&app.state, &app.operate_token, &req).await;
    assert_eq!(status, StatusCode::OK);
    let report: StorageCleanupReport = serde_json::from_slice(&body).expect("parse report");
    assert!(lfs_dir.exists(), "LayerFS directory must never be deleted");
    assert!(
        lfs_dir.join("target/debug/bin").exists(),
        "LayerFS target/ must never be deleted"
    );
    assert!(report.entries.iter().any(|e| {
        e.category == "archived_worktree"
            && e.action == StorageCleanupAction::Skipped
            && e.bytes == 0
            && e.reason.contains("LayerFS")
    }));
    assert!(report.entries.iter().any(|e| {
        e.category == "worktree_target"
            && e.action == StorageCleanupAction::Skipped
            && e.bytes == 0
            && e.reason.contains("LayerFS")
    }));
}
