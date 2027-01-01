use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentId, InteractionMode,
    LayerfsBindingMeta, LayerfsStoreKind, LinkOrigin, ModelSelection, OrchestrationCommand,
    PeerLinkId, ProjectId, ProviderInstanceId, RuntimeMode, ThreadId, WorkspaceBackendKind,
    WorkspaceBinding, WorkspaceMode,
};
use cgear_core::{
    Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry, SettingsStore,
};
use cgear_server::auth::{PEER_SERVER_DEVICE_TYPE, create_invite, default_scopes};
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let body_text = body.map(|v| v.to_string());
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(token) = bearer {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(ref text) = body_text {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            text.len()
        ));
    }
    req.push_str("\r\n");
    if let Some(ref text) = body_text {
        req.push_str(text);
    }
    stream.write_all(req.as_bytes()).await.expect("write");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read");
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("header separator");
    let head = String::from_utf8_lossy(&buf[..split]);
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .expect("status");
    let json: Value = serde_json::from_slice(&buf[split + 4..]).expect("json");
    (status, json)
}

fn init_git_repo(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "test@cgear.local"],
        &["config", "user.name", "Test"],
    ] {
        assert!(Command::new("git").current_dir(dir).args(args).status().unwrap().success());
    }
    std::fs::write(dir.join("README.md"), "hello\n").unwrap();
    assert!(Command::new("git").current_dir(dir).args(["add", "."]).status().unwrap().success());
    assert!(Command::new("git").current_dir(dir).args(["commit", "-m", "init"]).status().unwrap().success());
}

#[cfg(unix)]
fn write_fake_layerfs(dir: &Path, state_dir: &Path, mode_file: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt as _;
    let path = dir.join("fake-layerfs");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if args == ["--version"]:
    print("layerfs 2.0.2")
    sys.exit(0)
mode = ""
mode_file = {mode_file:?}
if os.path.exists(mode_file):
    mode = open(mode_file).read().strip()
state_dir = {state_dir:?}
ws_file = os.path.join(state_dir, "workspaces.json")
with open(os.path.join(state_dir, "calls"), "a") as log:
    print(" ".join(args), file=log)
if mode == "capacity" and args[:2] in (["workspace", "mount"], ["project", "get"]):
    print(json.dumps({{"error": "Capacity", "message": "store quota exceeded", "fix": "free disk space"}}))
    sys.exit(125)
if mode == "unavailable" and args[:2] == ["workspace", "mount"]:
    print(json.dumps({{"error": "Unavailable", "message": "daemon unavailable", "fix": "retry"}}))
    sys.exit(125)
if args[:2] == ["home", "init"]:
    print(json.dumps({{"home": state_dir, "unchanged": False}}))
elif args[:2] == ["store", "get"]:
    print(json.dumps({{"engine": "sqlite", "state": "ready"}}))
elif args[:2] == ["project", "get"]:
    print(json.dumps({{"error": "NotFound", "message": "missing"}}))
    sys.exit(125)
elif args[:2] == ["project", "init"]:
    print(json.dumps({{"commit": "lfs-base-commit-1", "outcome": "created"}}))
elif args[:2] == ["workspace", "status"] and mode == "settlement" and os.path.exists(ws_file):
    print(json.dumps({{"state": "ready"}}))
elif args[:2] == ["workspace", "status"]:
    print(json.dumps({{"state": "idle", "reason": "daemon exited"}}))
elif args[:2] == ["workspace", "commit"]:
    print(json.dumps({{"commit": "saved"}}))
elif args[:2] == ["branch", "remove"]:
    print(json.dumps({{"ok": True}}))
elif args[:2] == ["workspace", "unmount"]:
    print(json.dumps({{"ok": True, "outcome": "unmounted"}}))
elif args[:2] == ["workspace", "mount"]:
    mp = args[args.index("--path") + 1]
    name = args[args.index("--name") + 1]
    item = {{
        "workspace": f"host:{{name}}",
        "path": mp,
        "project": args[2],
        "branch": args[3],
        "id": "ws-remounted-id",
        "commit": "lfs-remounted-commit",
    }}
    json.dump([item], open(ws_file, "w"))
    print(json.dumps(item))
elif args[:2] == ["workspace", "list"]:
    items = json.load(open(ws_file)) if os.path.exists(ws_file) else []
    print(json.dumps({{"items": items}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unexpected {{args}}"}}))
    sys.exit(125)
"#,
        mode_file = mode_file.display().to_string(),
        state_dir = state_dir.display().to_string(),
    );
    std::fs::write(&path, script).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

async fn exchange_token(addr: SocketAddr, orchestrator: &Orchestrator, scopes: Vec<AuthScope>, device_type: Option<&str>) -> String {
    let invite = {
        let mut db = orchestrator.db().lock().unwrap();
        create_invite(&mut db, Some("lfs-http-test".to_owned()), scopes, RuntimeMode::FullAccess, 300).unwrap()
    };
    let mut body = json!({ "code": invite.code, "deviceLabel": "test" });
    if let Some(dt) = device_type {
        body["deviceType"] = json!(dt);
    }
    let (status, resp) = http_request(addr, "POST", "/api/pairing/exchange", None, Some(&body)).await;
    assert_eq!(status, 200, "{resp}");
    resp["accessToken"].as_str().unwrap().to_owned()
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test".to_owned(),
        options: Vec::new(),
    }
}

#[cfg(unix)]
#[tokio::test]
async fn idle_unmounted_layerfs_runs_settlement_script_then_releases_mount() {
    use cgear_server::workspace_api::sweep_layerfs_workspaces;
    use std::{fs, time::Duration};

    let temp = TempDir::new("cgear-lfs-settle");
    let mode = temp.path().join("mode");
    fs::write(&mode, "settlement").unwrap();
    let binary = write_fake_layerfs(temp.path(), temp.path(), &mode);
    let db = Database::open(temp.path().join("cgear.db")).unwrap();
    let mut settings = SettingsStore::get_server_settings(db.connection()).unwrap();
    settings.layerfs_bin = Some(binary.to_string_lossy().into_owned());
    SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    let orch = Orchestrator::new(db, Default::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let state = AppState::new_with_worktrees_root(
        orch.clone(), ProviderRegistry::new(), listener.local_addr().unwrap(), temp.path().join("worktrees"),
    );
    let project = ProjectId::generate();
    let tid = ThreadId::generate();
    let repo = temp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(), project_id: project.clone(), title: "Settlement".into(),
        workspace_root: repo.to_string_lossy().into_owned(), default_model_selection: Some(model_selection()),
    }).await.unwrap();
    let receipt = orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(), thread_id: tid.clone(), project_id: Some(project.clone()),
        title: "Worker".into(), model_selection: model_selection(), runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default, created_by: Actor::User, creation_source: CreationSource::Client,
        initial_text: None, worktree_base_ref: None, worktree_branch: None, worktree_pull_request: None,
        worktree_repositories: vec![], workspace_mode: None, workspace_backend: None, link_origin: None, output_schema: None,
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    let root = temp.path().join("layerfs-mounts").join(tid.as_str());
    fs::create_dir_all(&root).unwrap();
    let binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree, backend: WorkspaceBackendKind::Layerfs,
        root_path: root.to_string_lossy().into_owned(), branch: None, base_commit: None, repositories: vec![],
        layerfs: Some(LayerfsBindingMeta {
            store: "cgear".into(), store_kind: None,
            project: format!("cgear/{}", cgear_workspace::derive_project_slug(&repo.canonicalize().unwrap())),
            branch: "worker".into(), parent_branch: Some("main".into()),
            workspace_handle: "host:worker".into(), workspace_id: Some("previous-id".into()),
            caller: None, base_layerfs_commit: None, last_commit_id: None,
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        let tx = db.connection().unchecked_transaction().unwrap();
        ProjectionStore::update_thread_workspace(&tx, &tid, &binding).unwrap();
        tx.execute("UPDATE threads SET last_activity_at = '2020-01-01T00:00:00.000Z' WHERE id=?1", [tid.as_str()]).unwrap();
        let script = r#"echo "$PWD" >> "$T3CODE_PROJECT_ROOT/started"
            for i in 1 2 3 4 5 6 7 8 9 10; do
                test -f "$T3CODE_PROJECT_ROOT/release" && exit 0
                sleep 1
            done
            exit 1"#;
        SettingsStore::save_project_scripts(&tx, &project, serde_json::from_value(json!({
            "expectedRevision": "", "scripts": [{
                "id": "settings:cleanup", "name": "Cleanup", "source": "settings",
                "runOnSettle": true, "command": script
            }]
        })).unwrap()).unwrap().unwrap();
        tx.commit().unwrap();
    }
    assert_eq!(sweep_layerfs_workspaces(&state).await.unwrap(), 1);
    assert!(!root.exists());
    // Settlement must reclaim the mount even when timer expiry is disabled.
    settings.layerfs_idle_unmount_minutes = Some(0);
    SettingsStore::save_server_settings(orch.db().lock().unwrap().connection(), &settings).unwrap();
    let server = tokio::spawn(start_server(listener, state.clone()));
    let receipt = orch.dispatch(OrchestrationCommand::ThreadSettle {
        thread_id: tid.clone(), command_id: CommandId::generate(),
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !repo.join("started").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("the settlement script should start on the remounted branch");
    assert_eq!(fs::read_to_string(repo.join("started")).unwrap().trim(), root.to_string_lossy());
    assert!(state.pty_manager.list_sessions(&tid).iter().any(|s| s.running));
    assert_eq!(sweep_layerfs_workspaces(&state).await.unwrap(), 0);
    assert!(root.is_dir());
    fs::write(repo.join("release"), "").unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while root.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("script exit should wake the sweeper");
    let calls = fs::read_to_string(temp.path().join("calls")).unwrap();
    assert_eq!(calls.matches("workspace mount ").count(), 1, "{calls}");
    assert_eq!(calls.matches("workspace unmount host:worker ").count(), 2, "{calls}");
    assert!(!calls.contains("branch remove"));
    server.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn automatic_lifecycle_reclaims_only_idle_owned_mounts_and_reaps_on_delete() {
    use cgear_server::workspace_api::sweep_layerfs_workspaces;
    use cgear_contracts::TerminalCreateRequest;

    let temp = TempDir::new("cgear-lfs-lifecycle");
    let binary = write_fake_layerfs(temp.path(), temp.path(), &temp.path().join("mode"));
    let db = Database::open(temp.path().join("cgear.db")).unwrap();
    let mut settings = SettingsStore::get_server_settings(db.connection()).unwrap();
    settings.layerfs_bin = Some(binary.to_string_lossy().into_owned());
    settings.layerfs_idle_unmount_minutes = Some(0);
    SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    let orch = Orchestrator::new(db, Default::default());
    let state = AppState::new_with_worktrees_root(
        orch.clone(), ProviderRegistry::new(), "127.0.0.1:0".parse().unwrap(), temp.path().join("worktrees"),
    );
    let project = ProjectId::generate();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(), project_id: project.clone(), title: "Lifecycle".into(),
        workspace_root: temp.path().to_string_lossy().into_owned(),
        default_model_selection: Some(model_selection()),
    }).await.unwrap();
    let mount = |id: &str| temp.path().join("layerfs-mounts").join(id);
    for id in ["recent", "expired", "settled", "archived", "running", "terminal", "pending", "shared", "alias", "handoff"] {
        let tid = ThreadId::new(id);
        let receipt = orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(), thread_id: tid.clone(), project_id: Some(project.clone()),
            title: id.into(), model_selection: model_selection(), runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default, created_by: Actor::User, creation_source: CreationSource::Client,
            initial_text: None, worktree_base_ref: None, worktree_branch: None, worktree_pull_request: None,
            worktree_repositories: vec![], workspace_mode: None, workspace_backend: None, link_origin: None, output_schema: None,
        }).await.unwrap();
        assert_eq!(receipt.error, None);
        let owner = match id {
            "alias" => "shared",
            "handoff" => "other-owner",
            _ => id,
        };
        let ws = WorkspaceBinding {
            mode: WorkspaceMode::Worktree, backend: WorkspaceBackendKind::Layerfs,
            root_path: mount(owner).to_string_lossy().into_owned(),
            branch: None, base_commit: None, repositories: vec![],
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".into(), store_kind: None, project: "cgear/project".into(),
                branch: format!("branch-{owner}"), parent_branch: Some("main".into()),
                workspace_handle: format!("host:{owner}"), workspace_id: None, caller: None,
                base_layerfs_commit: Some("base".into()), last_commit_id: None,
            }),
        };
        ProjectionStore::update_thread_workspace(orch.db().lock().unwrap().connection(), &tid, &ws).unwrap();
    }
    {
        let db = orch.db().lock().unwrap();
        db.connection().execute_batch(
            "UPDATE threads SET last_activity_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-46 minutes') WHERE id = 'expired';
             UPDATE threads SET relationship_to_parent = 'subagent';
             INSERT INTO thread_settlements(thread_id, settled_override, settled_at)
               SELECT id, 'settled', datetime('now') FROM threads WHERE id IN ('settled','running','pending','terminal','shared','handoff');
             UPDATE threads SET status = 'running', active_run_id = 'run-1' WHERE id IN ('running','alias');
             INSERT INTO effect_outbox(effect_id, command_id, thread_id, lane, effect_type, payload_json,
               status, available_at, created_at, updated_at)
               VALUES ('capture','cmd','pending','notification','captureCheckpoint','{}','pending','now','now','now');"
        ).unwrap();
    }
    std::fs::create_dir_all(mount("terminal")).unwrap();
    state.pty_manager.create_session(&ThreadId::new("terminal"), mount("terminal"), TerminalCreateRequest {
        cols: 80, rows: 24, shell: Some("/bin/sh".into()), stop_on_settle: None,
    }).unwrap();
    let receipt = orch.dispatch(OrchestrationCommand::ThreadArchive {
        thread_id: ThreadId::new("archived"), command_id: CommandId::generate(),
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    assert_eq!(sweep_layerfs_workspaces(&state).await.unwrap(), 2);
    assert_eq!(sweep_layerfs_workspaces(&state).await.unwrap(), 0);
    settings.layerfs_idle_unmount_minutes = Some(45);
    SettingsStore::save_server_settings(orch.db().lock().unwrap().connection(), &settings).unwrap();
    assert_eq!(sweep_layerfs_workspaces(&state).await.unwrap(), 1);
    let calls = || std::fs::read_to_string(temp.path().join("calls")).unwrap();
    let log = calls();
    assert!(!log.contains("branch remove") && !log.contains("--discard") && !log.contains("--force"));
    for id in ["settled", "archived", "expired"] {
        assert!(log.contains(&format!("workspace unmount host:{id} --caller ")), "{log}");
        let workspace = orch.get_thread_shell(&ThreadId::new(id)).unwrap().unwrap().workspace.unwrap();
        let meta = workspace.layerfs.unwrap();
        assert_eq!(meta.branch, format!("branch-{id}"));
        assert_eq!(meta.last_commit_id.as_deref(), Some("saved"));
    }
    assert_eq!(log.matches("workspace unmount").count(), 3, "{log}");
    state.pty_manager.drain_thread(&ThreadId::new("terminal")).unwrap();
    orch.db().lock().unwrap().connection().execute("DELETE FROM effect_outbox WHERE effect_id='capture'", []).unwrap();
    assert_eq!(sweep_layerfs_workspaces(&state).await.unwrap(), 2);
    for id in ["handoff", "archived"] {
        let receipt = orch.dispatch(OrchestrationCommand::ThreadDelete {
            thread_id: ThreadId::new(id), command_id: CommandId::generate(), only_if_unused: false,
        }).await.unwrap();
        assert_eq!(receipt.error, None);
    }
    let log = calls();
    assert_eq!(log.matches("branch remove").count(), 1, "{log}");
    assert!(log.contains("branch remove cgear/project branch-archived"));
    assert!(!log.contains("other-owner"));

    // Exercise the background wake and HTTP remount, without waiting for a timer tick.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(start_server(listener, state.clone()));
    let token = exchange_token(addr, &orch, default_scopes(), None).await;
    let receipt = orch.dispatch(OrchestrationCommand::ThreadSettle {
        thread_id: ThreadId::new("recent"), command_id: CommandId::generate(),
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !orch.db().lock().unwrap().connection().query_row(
            "SELECT EXISTS(SELECT 1 FROM layerfs_mount_lifecycle WHERE workspace_handle='host:recent' AND remounted_at IS NULL)",
            [], |row| row.get::<_, bool>(0),
        ).unwrap() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }).await.unwrap();
    let (status, response) = http_request(
        addr, "POST", "/api/threads/recent/workspace/remount", Some(&token), None,
    ).await;
    assert_eq!(status, 200, "{response}");
    assert_eq!(response["workspace"]["layerfs"]["workspaceId"], "ws-remounted-id");
    assert_eq!(sweep_layerfs_workspaces(&state).await.unwrap(), 0);
    server.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn layerfs_remount_and_refresh_base_http_endpoints() {
    let temp = TempDir::new("cgear-lfs-http-it");
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    let state_dir = temp.path().join("lfs-state");
    std::fs::create_dir_all(&state_dir).unwrap();
    let mode_file = temp.path().join("mode.txt");
    let fake_bin = write_fake_layerfs(temp.path(), &state_dir, &mode_file);
    let lfs_root = temp.path().join("layerfs");
    let db_path = temp.path().join("cgear.db");

    let db = Database::open(&db_path).unwrap();
    {
        let mut settings = SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.layerfs_bin = Some(fake_bin.to_string_lossy().into_owned());
        settings.layerfs_root = Some(lfs_root.to_string_lossy().into_owned());
        SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let op_token = exchange_token(addr, &orchestrator, default_scopes(), None).await;
    let read_token = exchange_token(addr, &orchestrator, vec![AuthScope::OrchestrationRead], None).await;
    let peer_token = exchange_token(addr, &orchestrator, default_scopes(), Some(PEER_SERVER_DEVICE_TYPE)).await;

    let project_id = ProjectId::new("proj_lfs_http");
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "LFS HTTP".to_owned(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .unwrap();

    // Create a plain thread and bind a LayerFS workspace onto it.
    let lfs_tid = ThreadId::new("thr_lfs_remount");
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: lfs_tid.clone(),
            project_id: Some(project_id.clone()),
            title: "LFS Thread".to_owned(),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();

    let mount_path = temp.path().join("layerfs-mounts").join("thr_lfs_remount");
    let binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: mount_path.to_string_lossy().into_owned(),
        branch: Some("feat".to_owned()),
        base_commit: Some("abc".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(LayerfsStoreKind::Sqlite),
            project: "cgear/repo-12345678".to_owned(),
            branch: "thread-b1".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:cgear-thr".to_owned(),
            workspace_id: Some("ws-old-id".to_owned()),
            caller: Some("thread:thr_lfs_remount".to_owned()),
            base_layerfs_commit: Some("c0".to_owned()),
            last_commit_id: Some("c0".to_owned()),
        }),
    };
    {
        let db = orchestrator.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lfs_tid, &binding).unwrap();
    }

    // Create a fenced LayerFS thread.
    let fenced_tid = ThreadId::new("thr_lfs_fenced");
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: fenced_tid.clone(),
            project_id: Some(project_id.clone()),
            title: "Fenced LFS".to_owned(),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            workspace_backend: None,
            link_origin: Some(LinkOrigin {
                source_environment_id: EnvironmentId::new("env_peer"),
                link_id: PeerLinkId::new("link_1"),
                fenced: true,
                source_topic_id: None,
            }),
            output_schema: None,
        })
        .await
        .unwrap();
    {
        let db = orchestrator.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &fenced_tid, &binding).unwrap();
    }

    // Create a non-LayerFS thread.
    let git_tid = ThreadId::new("thr_git_only");
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: git_tid.clone(),
            project_id: Some(project_id.clone()),
            title: "Git Thread".to_owned(),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();

    // --- Remount checks ---
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_lfs_remount/workspace/remount", None, None).await.0,
        401
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_lfs_remount/workspace/remount", Some(&read_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_lfs_remount/workspace/remount", Some(&peer_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_lfs_fenced/workspace/remount", Some(&op_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_git_only/workspace/remount", Some(&op_token), None).await.0,
        409
    );

    let (status, remount_resp) = http_request(
        addr,
        "POST",
        "/api/threads/thr_lfs_remount/workspace/remount",
        Some(&op_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{remount_resp}");
    assert_eq!(remount_resp["workspace"]["layerfs"]["workspaceId"], "ws-remounted-id");
    assert_eq!(remount_resp["workspace"]["layerfs"]["lastCommitId"], "lfs-remounted-commit");
    let persisted = orchestrator.get_thread_shell(&lfs_tid).unwrap().unwrap().workspace.unwrap();
    let p_meta = persisted.layerfs.unwrap();
    assert_eq!(p_meta.workspace_id.as_deref(), Some("ws-remounted-id"));
    assert_eq!(p_meta.last_commit_id.as_deref(), Some("lfs-remounted-commit"));

    // Error mapping: Unavailable -> 503, Capacity -> 507.
    std::fs::write(&mode_file, "unavailable").unwrap();
    let (status, err_503) = http_request(
        addr,
        "POST",
        "/api/threads/thr_lfs_remount/workspace/remount",
        Some(&op_token),
        None,
    )
    .await;
    assert_eq!(status, 503, "{err_503}");
    assert_eq!(err_503["code"], "workspace_mount_unavailable");

    std::fs::write(&mode_file, "capacity").unwrap();
    let (status, err_507) = http_request(
        addr,
        "POST",
        "/api/threads/thr_lfs_remount/workspace/remount",
        Some(&op_token),
        None,
    )
    .await;
    assert_eq!(status, 507, "{err_507}");
    assert_eq!(err_507["code"], "workspace_capacity_exceeded");

    // --- Refresh-base checks ---
    std::fs::write(&mode_file, "").unwrap();
    assert_eq!(
        http_request(addr, "POST", "/api/projects/proj_lfs_http/layerfs/refresh-base", None, None).await.0,
        401
    );
    assert_eq!(
        http_request(addr, "POST", "/api/projects/proj_lfs_http/layerfs/refresh-base", Some(&read_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/projects/proj_lfs_http/layerfs/refresh-base", Some(&peer_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/projects/missing/layerfs/refresh-base", Some(&op_token), None).await.0,
        404
    );

    let (status, refresh_resp) = http_request(
        addr,
        "POST",
        "/api/projects/proj_lfs_http/layerfs/refresh-base",
        Some(&op_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{refresh_resp}");
    assert_eq!(refresh_resp["projectId"], "proj_lfs_http");
    assert_eq!(refresh_resp["commit"], "lfs-base-commit-1");

    std::fs::write(&mode_file, "capacity").unwrap();
    let (status, refresh_507) = http_request(
        addr,
        "POST",
        "/api/projects/proj_lfs_http/layerfs/refresh-base",
        Some(&op_token),
        None,
    )
    .await;
    assert_eq!(status, 507, "{refresh_507}");
    assert_eq!(refresh_507["code"], "workspace_capacity_exceeded");

    server.abort();
}

#[tokio::test]
async fn layerfs_refresh_base_returns_409_when_backend_unregistered() {
    let temp = TempDir::new("cgear-lfs-http-missing");
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    let db = Database::open(&temp.path().join("cgear.db")).unwrap();
    {
        let mut settings = SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.layerfs_bin = Some("/nonexistent/layerfs-bin".to_owned());
        SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let token = exchange_token(addr, &orchestrator, default_scopes(), None).await;
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::new("proj_no_lfs"),
            title: "No LFS".to_owned(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .unwrap();

    let (status, resp) = http_request(
        addr,
        "POST",
        "/api/projects/proj_no_lfs/layerfs/refresh-base",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 409, "{resp}");
    assert_eq!(resp["code"], "workspace_backend_unavailable");

    server.abort();
}

#[derive(Clone)]
struct HookedRemountBackend {
    hook: std::sync::Arc<std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>>,
    returned_commit: Option<String>,
}

#[async_trait::async_trait]
impl cgear_contracts::WorkspaceBackend for HookedRemountBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        _thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Err(cgear_contracts::WorkspaceBackendError::Unsupported {
            backend: WorkspaceBackendKind::Layerfs,
            operation: "prepare_worktree".to_owned(),
        })
    }

    async fn remount_workspace(
        &self,
        binding: &WorkspaceBinding,
        _caller: &str,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        if let Some(hook) = self.hook.lock().unwrap().take() {
            hook();
        }
        let mut updated = binding.clone();
        if let Some(ref mut meta) = updated.layerfs {
            meta.workspace_id = Some("ws-remounted-hook".to_owned());
            meta.last_commit_id = self.returned_commit.clone();
        }
        Ok(updated)
    }

    async fn remove_worktree(
        &self,
        _binding: &WorkspaceBinding,
    ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        _path: &str,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Err(cgear_contracts::WorkspaceBackendError::Unsupported {
            backend: WorkspaceBackendKind::Layerfs,
            operation: "inspect_workspace".to_owned(),
        })
    }
}

#[tokio::test]
async fn layerfs_remount_handles_concurrent_handle_change_delete_and_newer_commit() {
    let temp = TempDir::new("cgear-lfs-http-race");
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    let db = Database::open(&temp.path().join("cgear.db")).unwrap();
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hook_slot: std::sync::Arc<std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>> =
        std::sync::Arc::new(std::sync::Mutex::new(None));
    let mut state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );
    let git_backend = std::sync::Arc::new(cgear_workspace::GitWorktreeBackend::new(
        temp.path().join("worktrees"),
    ));
    state.workspace_router = std::sync::Arc::new(
        cgear_workspace::WorkspaceBackendRouter::new(git_backend).with_layerfs(Some(
            std::sync::Arc::new(HookedRemountBackend {
                hook: hook_slot.clone(),
                returned_commit: Some("c-stale".to_owned()),
            }),
        )),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let token = exchange_token(addr, &orchestrator, default_scopes(), None).await;
    let project_id = ProjectId::new("proj_race");
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Race".to_owned(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .unwrap();

    let make_thread = |id: &str, handle: &str| {
        let tid = ThreadId::new(id);
        let binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: temp.path().join("mounts").join(id).to_string_lossy().into_owned(),
            branch: Some("feat".to_owned()),
            base_commit: Some("abc".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: "b1".to_owned(),
                parent_branch: Some("main".to_owned()),
                workspace_handle: handle.to_owned(),
                workspace_id: Some("ws-old".to_owned()),
                caller: Some(format!("thread:{id}")),
                base_layerfs_commit: Some("c0".to_owned()),
                last_commit_id: Some("c0".to_owned()),
            }),
        };
        (tid, binding)
    };

    for (id, handle) in [("t_changed", "host:h1"), ("t_deleted", "host:h2"), ("t_newer", "host:h3"), ("t_cleared", "host:h4")] {
        let (tid, binding) = make_thread(id, handle);
        orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                project_id: Some(project_id.clone()),
                title: id.to_owned(),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            })
            .await
            .unwrap();
        let db = orchestrator.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &tid, &binding).unwrap();
    }

    // 1. Handle changed concurrently -> 409 Conflict.
    {
        let orch = orchestrator.clone();
        let (_, mut other_binding) = make_thread("t_changed", "host:other");
        other_binding.layerfs.as_mut().unwrap().workspace_handle = "host:other".to_owned();
        *hook_slot.lock().unwrap() = Some(Box::new(move || {
            let db = orch.db().lock().unwrap();
            ProjectionStore::update_thread_workspace(db.connection(), &ThreadId::new("t_changed"), &other_binding).unwrap();
        }));
    }
    let (status, body) = http_request(addr, "POST", "/api/threads/t_changed/workspace/remount", Some(&token), None).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["code"], "workspace_changed");

    // 2. Workspace cleared to NULL concurrently -> 409 Conflict.
    {
        let orch = orchestrator.clone();
        *hook_slot.lock().unwrap() = Some(Box::new(move || {
            let db = orch.db().lock().unwrap();
            db.connection().execute("UPDATE threads SET workspace_json = NULL WHERE id = 't_cleared'", []).unwrap();
        }));
    }
    let (status, body) = http_request(addr, "POST", "/api/threads/t_cleared/workspace/remount", Some(&token), None).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["code"], "workspace_changed");

    // 3. Thread deleted concurrently -> 404 Not Found.
    {
        let orch = orchestrator.clone();
        *hook_slot.lock().unwrap() = Some(Box::new(move || {
            let db = orch.db().lock().unwrap();
            db.connection().execute("DELETE FROM threads WHERE id = 't_deleted'", []).unwrap();
        }));
    }
    let (status, body) = http_request(addr, "POST", "/api/threads/t_deleted/workspace/remount", Some(&token), None).await;
    assert_eq!(status, 404, "{body}");

    // 4. last_commit_id advanced concurrently -> newer commit preserved while workspace_id updates.
    {
        let orch = orchestrator.clone();
        let (_, mut newer_binding) = make_thread("t_newer", "host:h3");
        newer_binding.layerfs.as_mut().unwrap().last_commit_id = Some("c-newer".to_owned());
        *hook_slot.lock().unwrap() = Some(Box::new(move || {
            let db = orch.db().lock().unwrap();
            ProjectionStore::update_thread_workspace(db.connection(), &ThreadId::new("t_newer"), &newer_binding).unwrap();
        }));
    }
    let (status, body) = http_request(addr, "POST", "/api/threads/t_newer/workspace/remount", Some(&token), None).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["workspace"]["layerfs"]["workspaceId"], "ws-remounted-hook");
    assert_eq!(body["workspace"]["layerfs"]["lastCommitId"], "c-newer");

    server.abort();
}

#[derive(Clone)]
struct ExportAndProvenanceBackend {
    ready: std::sync::Arc<std::sync::atomic::AtomicBool>,
    recorded_provenance: std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>>,
}

#[async_trait::async_trait]
impl cgear_contracts::WorkspaceBackend for ExportAndProvenanceBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    fn ensure_ready(&self, binding: &WorkspaceBinding) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        if !self.ready.load(Ordering::SeqCst) {
            return Err(cgear_contracts::WorkspaceBackendError::MountUnavailable {
                path: binding.root_path.clone(),
                reason: "unmounted for test".to_owned(),
                remediation: Some("remount".to_owned()),
            });
        }
        Ok(())
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        _thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Err(cgear_contracts::WorkspaceBackendError::Unsupported {
            backend: WorkspaceBackendKind::Layerfs,
            operation: "prepare_worktree".to_owned(),
        })
    }

    async fn file_history_provenance(
        &self,
        _binding: &WorkspaceBinding,
        rel_path: &str,
        caller: &str,
    ) -> Result<cgear_contracts::LayerfsFileHistoryPage, cgear_contracts::WorkspaceBackendError> {
        self.recorded_provenance
            .lock()
            .unwrap()
            .push((rel_path.to_owned(), caller.to_owned()));
        Ok(cgear_contracts::LayerfsFileHistoryPage {
            entries: vec![
                cgear_contracts::LayerfsFileHistoryEntry {
                    commit: "c2".to_owned(),
                    change: Some("modified".to_owned()),
                    message: Some("worker edit".to_owned()),
                    parent: Some("c1".to_owned()),
                    created_at: Some("2027-01-01T00:00:00Z".to_owned()),
                },
                cgear_contracts::LayerfsFileHistoryEntry {
                    commit: "c1".to_owned(),
                    change: Some("created".to_owned()),
                    message: Some("lead init".to_owned()),
                    parent: Some("c0".to_owned()),
                    created_at: Some("2026-12-31T23:59:00Z".to_owned()),
                },
            ],
            truncated: false,
        })
    }

    async fn remove_worktree(
        &self,
        _binding: &WorkspaceBinding,
    ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        _path: &str,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Err(cgear_contracts::WorkspaceBackendError::Unsupported {
            backend: WorkspaceBackendKind::Layerfs,
            operation: "inspect_workspace".to_owned(),
        })
    }
}

#[tokio::test]
async fn layerfs_export_git_branch_and_provenance_http_endpoints() {
    let temp = TempDir::new("cgear-lfs-export-prov");
    let host_repo = temp.path().join("host-repo");
    init_git_repo(&host_repo);

    // Create a second git repo acting as a mounted LayerFS workspace on branch `worker-feat`.
    let mount_repo = temp.path().join("layerfs-mount");
    assert!(
        Command::new("git")
            .args(["clone", host_repo.to_str().unwrap(), mount_repo.to_str().unwrap()])
            .status()
            .unwrap()
            .success()
    );
    for args in [
        &["config", "user.email", "worker@cgear.local"][..],
        &["config", "user.name", "Worker"],
        &["checkout", "-b", "worker-feat"],
    ] {
        assert!(Command::new("git").current_dir(&mount_repo).args(args).status().unwrap().success());
    }
    std::fs::write(mount_repo.join("worker.txt"), "from layerfs worker\n").unwrap();
    assert!(Command::new("git").current_dir(&mount_repo).args(["add", "worker.txt"]).status().unwrap().success());
    assert!(Command::new("git").current_dir(&mount_repo).args(["commit", "-m", "worker change"]).status().unwrap().success());
    let worker_sha = String::from_utf8(
        Command::new("git").current_dir(&mount_repo).args(["rev-parse", "HEAD"]).output().unwrap().stdout
    )
    .unwrap()
    .trim()
    .to_owned();

    let db = Database::open(&temp.path().join("cgear.db")).unwrap();
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let ready_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let recorded_prov = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        ProviderRegistry::new(),
        addr,
        temp.path().join("worktrees"),
    );
    let git_backend = std::sync::Arc::new(cgear_workspace::GitWorktreeBackend::new(
        temp.path().join("worktrees"),
    ));
    state.workspace_router = std::sync::Arc::new(
        cgear_workspace::WorkspaceBackendRouter::new(git_backend).with_layerfs(Some(
            std::sync::Arc::new(ExportAndProvenanceBackend {
                ready: ready_flag.clone(),
                recorded_provenance: recorded_prov.clone(),
            }),
        )),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let op_token = exchange_token(addr, &orchestrator, default_scopes(), None).await;
    let read_token = exchange_token(addr, &orchestrator, vec![AuthScope::OrchestrationRead], None).await;
    let peer_token = exchange_token(addr, &orchestrator, default_scopes(), Some(PEER_SERVER_DEVICE_TYPE)).await;

    let project_id = ProjectId::new("proj_export");
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Export Repo".to_owned(),
            workspace_root: host_repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .unwrap();

    let lfs_tid = ThreadId::new("thr_export_lfs");
    let git_tid = ThreadId::new("thr_export_git");
    let fenced_tid = ThreadId::new("thr_export_fenced");
    for (tid, link_origin) in [
        (&lfs_tid, None),
        (&git_tid, None),
        (
            &fenced_tid,
            Some(LinkOrigin {
                source_environment_id: EnvironmentId::new("env_peer"),
                link_id: PeerLinkId::new("link_fenced"),
                fenced: true,
                source_topic_id: None,
            }),
        ),
    ] {
        orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                project_id: Some(project_id.clone()),
                title: tid.to_string(),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin,
                output_schema: None,
            })
            .await
            .unwrap();
    }
    let binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: mount_repo.to_string_lossy().into_owned(),
        branch: Some("worker-feat".to_owned()),
        base_commit: Some(worker_sha.clone()),
        repositories: Vec::new(),
        layerfs: Some(LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(LayerfsStoreKind::Sqlite),
            project: "cgear/p1".to_owned(),
            branch: "worker-lfs-b1".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:cgear-exp".to_owned(),
            workspace_id: Some("ws-exp".to_owned()),
            caller: Some("thread:thr_export_lfs".to_owned()),
            base_layerfs_commit: Some("c0".to_owned()),
            last_commit_id: Some("c2".to_owned()),
        }),
    };
    {
        let db = orchestrator.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lfs_tid, &binding).unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &fenced_tid, &binding).unwrap();
    }

    // --- Export Git branch auth, fencing, non-LayerFS checks ---
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_export_lfs/workspace/export-git-branch", None, None).await.0,
        401
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_export_lfs/workspace/export-git-branch", Some(&read_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_export_lfs/workspace/export-git-branch", Some(&peer_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_export_fenced/workspace/export-git-branch", Some(&op_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/threads/thr_export_git/workspace/export-git-branch", Some(&op_token), None).await.0,
        409
    );

    // Invalid target branch name -> 400.
    let (status, bad_name) = http_request(
        addr,
        "POST",
        "/api/threads/thr_export_lfs/workspace/export-git-branch",
        Some(&op_token),
        Some(&json!({ "targetBranch": "bad..branch" })),
    )
    .await;
    assert_eq!(status, 400, "{bad_name}");

    // Host checked-out branch (`main`) rejected even with force: true -> 409.
    let (status, checked_out) = http_request(
        addr,
        "POST",
        "/api/threads/thr_export_lfs/workspace/export-git-branch",
        Some(&op_token),
        Some(&json!({ "targetBranch": "main", "force": true })),
    )
    .await;
    assert_eq!(status, 409, "{checked_out}");
    assert_eq!(checked_out["code"], "branch_checked_out");

    // Unmounted workspace fails closed -> 503.
    ready_flag.store(false, Ordering::SeqCst);
    let (status, unmounted) = http_request(
        addr,
        "POST",
        "/api/threads/thr_export_lfs/workspace/export-git-branch",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, 503, "{unmounted}");
    assert_eq!(unmounted["code"], "workspace_mount_unavailable");
    ready_flag.store(true, Ordering::SeqCst);

    // Default export succeeds using source branch `worker-feat`.
    let (status, exported) = http_request(
        addr,
        "POST",
        "/api/threads/thr_export_lfs/workspace/export-git-branch",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, 200, "{exported}");
    assert_eq!(exported["branch"], "worker-feat");
    assert_eq!(exported["headSha"], worker_sha);
    assert_eq!(exported["sourceMount"], mount_repo.to_string_lossy().as_ref());

    let host_exported_sha = String::from_utf8(
        Command::new("git")
            .current_dir(&host_repo)
            .args(["rev-parse", "refs/heads/worker-feat"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_owned();
    assert_eq!(host_exported_sha, worker_sha);

    // Existing host branch without force -> 409 branch_already_exists.
    let (status, collision) = http_request(
        addr,
        "POST",
        "/api/threads/thr_export_lfs/workspace/export-git-branch",
        Some(&op_token),
        Some(&json!({ "targetBranch": "worker-feat" })),
    )
    .await;
    assert_eq!(status, 409, "{collision}");
    assert_eq!(collision["code"], "branch_already_exists");

    // Existing host branch with force: true succeeds after advancing mount commit.
    std::fs::write(mount_repo.join("worker.txt"), "second commit\n").unwrap();
    assert!(Command::new("git").current_dir(&mount_repo).args(["add", "worker.txt"]).status().unwrap().success());
    assert!(Command::new("git").current_dir(&mount_repo).args(["commit", "-m", "worker v2"]).status().unwrap().success());
    let worker_sha_v2 = String::from_utf8(
        Command::new("git").current_dir(&mount_repo).args(["rev-parse", "HEAD"]).output().unwrap().stdout
    )
    .unwrap()
    .trim()
    .to_owned();
    let (status, forced) = http_request(
        addr,
        "POST",
        "/api/threads/thr_export_lfs/workspace/export-git-branch",
        Some(&op_token),
        Some(&json!({ "targetBranch": "worker-feat", "force": true })),
    )
    .await;
    assert_eq!(status, 200, "{forced}");
    assert_eq!(forced["headSha"], worker_sha_v2);

    // --- Provenance endpoint checks ---
    assert_eq!(
        http_request(addr, "GET", "/api/threads/thr_export_lfs/workspace/provenance?path=worker.txt", None, None).await.0,
        401
    );
    assert_eq!(
        http_request(addr, "GET", "/api/threads/thr_export_fenced/workspace/provenance?path=worker.txt", Some(&read_token), None).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "GET", "/api/threads/thr_export_git/workspace/provenance?path=worker.txt", Some(&read_token), None).await.0,
        409
    );
    for bad_path in ["", "..", "a/../b", "/etc/passwd", "a%00b"] {
        let uri = format!("/api/threads/thr_export_lfs/workspace/provenance?path={bad_path}");
        let (status, resp) = http_request(addr, "GET", &uri, Some(&read_token), None).await;
        assert_eq!(status, 400, "path={bad_path} resp={resp}");
    }

    let (status, prov) = http_request(
        addr,
        "GET",
        "/api/threads/thr_export_lfs/workspace/provenance?path=./src/worker.txt",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{prov}");
    assert_eq!(prov["path"], "src/worker.txt");
    assert_eq!(prov["truncated"], false);
    assert_eq!(prov["entries"].as_array().unwrap().len(), 2);
    assert_eq!(prov["entries"][0]["commit"], "c2");
    assert_eq!(prov["entries"][0]["createdAt"], "2027-01-01T00:00:00Z");
    assert_eq!(
        recorded_prov.lock().unwrap().as_slice(),
        &[("src/worker.txt".to_owned(), "thread:thr_export_lfs".to_owned())]
    );

    server.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn layerfs_async_prewarm_compact_and_unmount_http_endpoints() {
    use std::sync::{Arc, Mutex};

    struct OpsStubBackend {
        prewarm_started: Arc<tokio::sync::Notify>,
        prewarm_release: Arc<tokio::sync::Notify>,
        prewarm_calls: Arc<Mutex<u32>>,
        prewarm_should_fail: Arc<Mutex<bool>>,
        project_ready: Arc<Mutex<Option<String>>>,
        committed: Arc<Mutex<Vec<(String, String)>>>,
        unmounted: Arc<Mutex<Vec<String>>>,
        fail_commit_unavailable: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl cgear_contracts::WorkspaceBackend for OpsStubBackend {
        fn kind(&self) -> WorkspaceBackendKind {
            WorkspaceBackendKind::Layerfs
        }

        async fn prewarm_project(&self, _repo_root: &str) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            *self.prewarm_calls.lock().unwrap() += 1;
            self.prewarm_started.notify_one();
            self.prewarm_release.notified().await;
            if *self.prewarm_should_fail.lock().unwrap() {
                return Err(cgear_contracts::WorkspaceBackendError::CommandFailed(
                    "dirty working tree".to_owned(),
                ));
            }
            *self.project_ready.lock().unwrap() = Some("base-commit-999".to_owned());
            Ok(())
        }

        async fn get_project_base_status(
            &self,
            _repo_root: &str,
            _caller: &str,
        ) -> Result<Option<String>, cgear_contracts::WorkspaceBackendError> {
            Ok(self.project_ready.lock().unwrap().clone())
        }

        async fn compact_store(
            &self,
            _caller: &str,
        ) -> Result<cgear_contracts::LayerfsCompactResult, cgear_contracts::WorkspaceBackendError> {
            Ok(cgear_contracts::LayerfsCompactResult {
                store: "cgear".to_owned(),
                outcome: Some("compacted".to_owned()),
                freed_bytes: 1_048_576,
                dead_bytes: Some(1_048_576),
                discarded_bytes: Some(0),
                reusable_bytes: Some(0),
                generation_before: Some(1),
                generation_after: Some(2),
                peak_temp_bytes: Some(512_000),
                residue_bytes: Some(0),
                store_bytes_before: Some(10_485_760),
                store_bytes_after: Some(9_437_184),
                estimate: Some(true),
            })
        }

        async fn commit_workspace_state(
            &self,
            binding: &WorkspaceBinding,
            _message: &str,
            caller: &str,
        ) -> Result<Option<String>, cgear_contracts::WorkspaceBackendError> {
            let handle = binding.layerfs.as_ref().unwrap().workspace_handle.clone();
            if self.fail_commit_unavailable.lock().unwrap().contains(&handle) {
                return Err(cgear_contracts::WorkspaceBackendError::MountUnavailable {
                    path: binding.root_path.clone(),
                    reason: "already unmounted".to_owned(),
                    remediation: None,
                });
            }
            self.committed.lock().unwrap().push((handle.clone(), caller.to_owned()));
            Ok(Some(format!("commit-before-unmount-{handle}")))
        }

        async fn unmount_workspace(
            &self,
            binding: &WorkspaceBinding,
            _caller: &str,
        ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            let handle = binding.layerfs.as_ref().unwrap().workspace_handle.clone();
            self.unmounted.lock().unwrap().push(handle);
            Ok(())
        }

        async fn prepare_worktree(
            &self,
            _repo_root: &str,
            _thread_id: &ThreadId,
            _base_ref: Option<&str>,
            _new_branch: Option<&str>,
        ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
            unreachable!()
        }

        async fn remove_worktree(
            &self,
            _binding: &WorkspaceBinding,
        ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            Ok(())
        }

        async fn inspect_workspace(
            &self,
            _path: &str,
        ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
            unreachable!()
        }
    }

    let temp = TempDir::new("cgear-lfs-ops-http");
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    let db = Database::open(&temp.path().join("cgear.db")).unwrap();
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );

    let prewarm_started = Arc::new(tokio::sync::Notify::new());
    let prewarm_release = Arc::new(tokio::sync::Notify::new());
    let prewarm_calls = Arc::new(Mutex::new(0u32));
    let prewarm_should_fail = Arc::new(Mutex::new(true));
    let project_ready = Arc::new(Mutex::new(None));
    let committed = Arc::new(Mutex::new(Vec::new()));
    let unmounted = Arc::new(Mutex::new(Vec::new()));
    let fail_commit_unavailable = Arc::new(Mutex::new(vec!["host:cgear-worker-already".to_owned()]));

    let stub = Arc::new(OpsStubBackend {
        prewarm_started: prewarm_started.clone(),
        prewarm_release: prewarm_release.clone(),
        prewarm_calls: prewarm_calls.clone(),
        prewarm_should_fail: prewarm_should_fail.clone(),
        project_ready: project_ready.clone(),
        committed: committed.clone(),
        unmounted: unmounted.clone(),
        fail_commit_unavailable,
    });
    let git_backend = Arc::new(cgear_workspace::GitWorktreeBackend::new(temp.path().join("worktrees")));
    state.workspace_router = Arc::new(
        cgear_workspace::WorkspaceBackendRouter::new(git_backend).with_layerfs(Some(stub)),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let op_token = exchange_token(addr, &orchestrator, default_scopes(), None).await;
    let read_token = exchange_token(addr, &orchestrator, vec![AuthScope::OrchestrationRead], None).await;
    let peer_token = exchange_token(addr, &orchestrator, default_scopes(), Some(PEER_SERVER_DEVICE_TYPE)).await;

    let project_id = ProjectId::new("proj_ops_http");
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Ops HTTP".to_owned(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .unwrap();

    // --- 1. Async prewarm status & init ---
    assert_eq!(
        http_request(addr, "GET", "/api/projects/proj_ops_http/layerfs/status", None, None).await.0,
        401
    );
    assert_eq!(
        http_request(addr, "POST", "/api/projects/proj_ops_http/layerfs/init", Some(&read_token), Some(&json!({}))).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/projects/proj_ops_http/layerfs/init", Some(&peer_token), Some(&json!({}))).await.0,
        403
    );

    let (status, initial) = http_request(
        addr,
        "GET",
        "/api/projects/proj_ops_http/layerfs/status",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{initial}");
    assert_eq!(initial["state"], "idle");

    let (code1, init1) = http_request(
        addr,
        "POST",
        "/api/projects/proj_ops_http/layerfs/init",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(code1, 202, "{init1}");
    assert_eq!(init1["state"], "initializing");
    prewarm_started.notified().await;

    // Concurrent second POST deduplicates and returns 202 initializing.
    let (code2, init2) = http_request(
        addr,
        "POST",
        "/api/projects/proj_ops_http/layerfs/init",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(code2, 202, "{init2}");
    assert_eq!(init2["state"], "initializing");
    assert_eq!(*prewarm_calls.lock().unwrap(), 1);

    // First attempt fails -> status reports failed with error, retry is allowed.
    prewarm_release.notify_one();
    for _ in 0..40 {
        let (_, st) = http_request(addr, "GET", "/api/projects/proj_ops_http/layerfs/status", Some(&read_token), None).await;
        if st["state"] == "failed" {
            assert!(st["error"].as_str().unwrap().contains("dirty working tree"));
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }

    *prewarm_should_fail.lock().unwrap() = false;
    let (code3, init3) = http_request(
        addr,
        "POST",
        "/api/projects/proj_ops_http/layerfs/init",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(code3, 202, "{init3}");
    prewarm_started.notified().await;
    prewarm_release.notify_one();

    let mut became_ready = false;
    for _ in 0..40 {
        let (st_code, st) = http_request(addr, "GET", "/api/projects/proj_ops_http/layerfs/status", Some(&read_token), None).await;
        assert_eq!(st_code, 200);
        if st["state"] == "ready" {
            assert_eq!(st["commit"], "base-commit-999");
            became_ready = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }
    assert!(became_ready, "expected prewarm to reach ready state");

    // Once ready, POST /init returns 200 OK with state: ready without re-running prewarm.
    let (code4, init4) = http_request(
        addr,
        "POST",
        "/api/projects/proj_ops_http/layerfs/init",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(code4, 200, "{init4}");
    assert_eq!(init4["state"], "ready");
    assert_eq!(init4["commit"], "base-commit-999");
    assert_eq!(*prewarm_calls.lock().unwrap(), 2);

    // --- 2. Store compact ---
    assert_eq!(
        http_request(addr, "POST", "/api/workspace/layerfs/compact", Some(&read_token), Some(&json!({}))).await.0,
        403
    );
    assert_eq!(
        http_request(addr, "POST", "/api/workspace/layerfs/compact", Some(&peer_token), Some(&json!({}))).await.0,
        403
    );
    let (c_code, c_body) = http_request(
        addr,
        "POST",
        "/api/workspace/layerfs/compact",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(c_code, 200, "{c_body}");
    assert_eq!(c_body["store"], "cgear");
    assert_eq!(c_body["freedBytes"], 1_048_576);
    assert_eq!(c_body["storeBytesBefore"], 10_485_760);
    assert_eq!(c_body["storeBytesAfter"], 9_437_184);

    // --- 3. Thread unmount (commit first vs discard) + idle worker unmount ---
    let make_lfs_thread = |id: &str, handle: &str| WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: temp.path().join("mnt").join(id).to_string_lossy().into_owned(),
        branch: Some(format!("feat/{id}")),
        base_commit: None,
        repositories: Vec::new(),
        layerfs: Some(LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(LayerfsStoreKind::Sqlite),
            project: "cgear/ops".to_owned(),
            branch: format!("branch-{id}"),
            parent_branch: Some("main".to_owned()),
            workspace_handle: handle.to_owned(),
            workspace_id: Some(format!("id-{id}")),
            caller: Some(format!("thread:{id}")),
            base_layerfs_commit: None,
            last_commit_id: None,
        }),
    };

    for id in ["thr_u1", "thr_u_discard", "thr_u_active", "thr_w_settled", "thr_w_archived", "thr_w_already", "thr_lead_settled"] {
        orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: ThreadId::new(id),
                project_id: Some(project_id.clone()),
                title: id.to_owned(),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            })
            .await
            .unwrap();
    }

    {
        let db = orchestrator.db().lock().unwrap();
        let tx = db.connection().unchecked_transaction().unwrap();
        for (id, handle) in [
            ("thr_u1", "host:cgear-u1"),
            ("thr_u_discard", "host:cgear-u-discard"),
            ("thr_u_active", "host:cgear-u-active"),
            ("thr_w_settled", "host:cgear-worker-settled"),
            ("thr_w_archived", "host:cgear-worker-archived"),
            ("thr_w_already", "host:cgear-worker-already"),
            ("thr_lead_settled", "host:cgear-lead-settled"),
        ] {
            let tid = ThreadId::new(id);
            let ws = make_lfs_thread(id, handle);
            ProjectionStore::update_thread_workspace(&tx, &tid, &ws).unwrap();
        }
        // Mark thr_u_active as running.
        tx.execute("UPDATE threads SET status = 'running', active_run_id = 'run_1' WHERE id = 'thr_u_active'", []).unwrap();
        // Attach settled/archived workers to a topic/subagent lineage.
        tx.execute("UPDATE threads SET relationship_to_parent = 'subagent' WHERE id = 'thr_w_settled'", []).unwrap();
        tx.execute("INSERT INTO thread_settlements(thread_id, settled_override, settled_at) VALUES ('thr_w_settled', 'settled', '2027-01-01T00:00:00Z')", []).unwrap();
        tx.execute("UPDATE threads SET archived_at = '2027-01-01T00:00:00Z', relationship_to_parent = 'subagent' WHERE id = 'thr_w_archived'", []).unwrap();
        tx.execute("UPDATE threads SET relationship_to_parent = 'subagent' WHERE id = 'thr_w_already'", []).unwrap();
        tx.execute("INSERT INTO thread_settlements(thread_id, settled_override, settled_at) VALUES ('thr_w_already', 'settled', '2027-01-01T00:00:00Z')", []).unwrap();
        // Non-worker settled thread must be ignored by unmount-idle.
        tx.execute("INSERT INTO thread_settlements(thread_id, settled_override, settled_at) VALUES ('thr_lead_settled', 'settled', '2027-01-01T00:00:00Z')", []).unwrap();
        tx.commit().unwrap();
    }

    // Active run refuses unmount with 409 workspace_busy.
    let (busy_code, busy_body) = http_request(
        addr,
        "POST",
        "/api/threads/thr_u_active/workspace/unmount",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(busy_code, 409, "{busy_body}");
    assert_eq!(busy_body["code"], "workspace_busy");

    // Default unmount commits dirty state, persists lastCommitId, keeps binding intact.
    let (u1_code, u1_body) = http_request(
        addr,
        "POST",
        "/api/threads/thr_u1/workspace/unmount",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(u1_code, 200, "{u1_body}");
    assert_eq!(u1_body["unmounted"], true);
    assert_eq!(u1_body["discarded"], false);
    assert_eq!(u1_body["commitId"], "commit-before-unmount-host:cgear-u1");
    assert_eq!(
        u1_body["workspace"]["layerfs"]["lastCommitId"],
        "commit-before-unmount-host:cgear-u1"
    );
    let saved_ws = orchestrator
        .get_thread_shell(&ThreadId::new("thr_u1"))
        .unwrap()
        .unwrap()
        .workspace
        .expect("binding must remain intact for remount");
    assert_eq!(
        saved_ws.layerfs.unwrap().last_commit_id.as_deref(),
        Some("commit-before-unmount-host:cgear-u1")
    );

    // discard: true skips commit and unmounts directly.
    committed.lock().unwrap().clear();
    let (ud_code, ud_body) = http_request(
        addr,
        "POST",
        "/api/threads/thr_u_discard/workspace/unmount",
        Some(&op_token),
        Some(&json!({ "discard": true })),
    )
    .await;
    assert_eq!(ud_code, 200, "{ud_body}");
    assert_eq!(ud_body["discarded"], true);
    assert!(committed.lock().unwrap().is_empty(), "discard must skip commit");

    // Single-thread unmount with discard == false must NOT unmount when commit fails with MountUnavailable.
    unmounted.lock().unwrap().clear();
    let (fail_u_code, fail_u_body) = http_request(
        addr,
        "POST",
        "/api/threads/thr_w_already/workspace/unmount",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(fail_u_code, 503, "{fail_u_body}");
    assert_eq!(fail_u_body["code"], "workspace_mount_unavailable");
    assert!(
        unmounted.lock().unwrap().is_empty(),
        "unmount_workspace must NOT be called after commit_workspace_state fails with MountUnavailable"
    );

    // unmount-idle unmounts settled & archived workers, skips non-worker threads,
    // and records commit failures without calling unmount_workspace.
    assert_eq!(
        http_request(addr, "POST", "/api/workspace/layerfs/unmount-idle", Some(&read_token), Some(&json!({}))).await.0,
        403
    );
    let (idle_code, idle_body) = http_request(
        addr,
        "POST",
        "/api/workspace/layerfs/unmount-idle",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(idle_code, 200, "{idle_body}");
    let unmounted_ids: Vec<&str> = idle_body["unmounted"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(idle_body["unmountedCount"], 2, "{idle_body}");
    assert!(unmounted_ids.contains(&"thr_w_settled"));
    assert!(unmounted_ids.contains(&"thr_w_archived"));
    assert!(!unmounted_ids.contains(&"thr_w_already"));
    assert!(!unmounted_ids.contains(&"thr_lead_settled"));
    assert!(
        idle_body["errors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["threadId"] == "thr_w_already"),
        "expected commit failure on thr_w_already to be reported in errors: {idle_body}"
    );
    assert!(
        orchestrator
            .get_thread_shell(&ThreadId::new("thr_w_settled"))
            .unwrap()
            .unwrap()
            .workspace
            .is_some(),
        "idle unmount must keep binding for on-demand remount"
    );

    server.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn layerfs_unmount_concurrency_race_and_stale_status_probe() {
    use std::sync::{Arc, Mutex};

    struct RaceStubBackend {
        commit_started: Arc<tokio::sync::Notify>,
        commit_release: Arc<tokio::sync::Notify>,
        unmounted: Arc<Mutex<Vec<String>>>,
        probe_started: Arc<tokio::sync::Notify>,
        probe_release: Arc<tokio::sync::Notify>,
        probe_should_return_stale: Arc<Mutex<bool>>,
    }

    #[async_trait::async_trait]
    impl cgear_contracts::WorkspaceBackend for RaceStubBackend {
        fn kind(&self) -> WorkspaceBackendKind {
            WorkspaceBackendKind::Layerfs
        }

        async fn prewarm_project(
            &self,
            _repo_root: &str,
        ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            // Keep prewarm pending briefly via tokio::time::sleep so status stays `initializing`.
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            Ok(())
        }

        async fn get_project_base_status(
            &self,
            _repo_root: &str,
            _caller: &str,
        ) -> Result<Option<String>, cgear_contracts::WorkspaceBackendError> {
            self.probe_started.notify_one();
            self.probe_release.notified().await;
            if *self.probe_should_return_stale.lock().unwrap() {
                return Ok(Some("old-stale-commit".to_owned()));
            }
            Ok(None)
        }

        async fn commit_workspace_state(
            &self,
            binding: &WorkspaceBinding,
            _message: &str,
            _caller: &str,
        ) -> Result<Option<String>, cgear_contracts::WorkspaceBackendError> {
            self.commit_started.notify_one();
            self.commit_release.notified().await;
            let handle = binding.layerfs.as_ref().unwrap().workspace_handle.clone();
            Ok(Some(format!("committed-{handle}")))
        }

        async fn unmount_workspace(
            &self,
            binding: &WorkspaceBinding,
            _caller: &str,
        ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            let handle = binding.layerfs.as_ref().unwrap().workspace_handle.clone();
            self.unmounted.lock().unwrap().push(handle);
            Ok(())
        }

        async fn prepare_worktree(
            &self,
            _repo_root: &str,
            _thread_id: &ThreadId,
            _base_ref: Option<&str>,
            _new_branch: Option<&str>,
        ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
            unreachable!()
        }

        async fn remove_worktree(
            &self,
            _binding: &WorkspaceBinding,
        ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            Ok(())
        }

        async fn inspect_workspace(
            &self,
            _path: &str,
        ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
            unreachable!()
        }
    }

    let temp = TempDir::new("cgear-lfs-race-http");
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    let db = Database::open(&temp.path().join("cgear.db")).unwrap();
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );

    let commit_started = Arc::new(tokio::sync::Notify::new());
    let commit_release = Arc::new(tokio::sync::Notify::new());
    let unmounted = Arc::new(Mutex::new(Vec::new()));
    let probe_started = Arc::new(tokio::sync::Notify::new());
    let probe_release = Arc::new(tokio::sync::Notify::new());
    let probe_should_return_stale = Arc::new(Mutex::new(true));

    let stub = Arc::new(RaceStubBackend {
        commit_started: commit_started.clone(),
        commit_release: commit_release.clone(),
        unmounted: unmounted.clone(),
        probe_started: probe_started.clone(),
        probe_release: probe_release.clone(),
        probe_should_return_stale,
    });
    let git_backend = Arc::new(cgear_workspace::GitWorktreeBackend::new(temp.path().join("worktrees")));
    state.workspace_router = Arc::new(
        cgear_workspace::WorkspaceBackendRouter::new(git_backend).with_layerfs(Some(stub)),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let op_token = exchange_token(addr, &orchestrator, default_scopes(), None).await;
    let read_token = exchange_token(addr, &orchestrator, vec![AuthScope::OrchestrationRead], None).await;

    let project_id = ProjectId::new("proj_race_http");
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Race HTTP".to_owned(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .unwrap();

    // --- 1. Uncached stale status probe must not overwrite concurrent POST /init ---
    let read_tok_probe = read_token.clone();
    let probe_task = tokio::spawn(async move {
        http_request(
            addr,
            "GET",
            "/api/projects/proj_race_http/layerfs/status",
            Some(&read_tok_probe),
            None,
        )
        .await
    });
    probe_started.notified().await;

    // While uncached status probe is in flight, kick off POST /init.
    let (init_code, init_body) = http_request(
        addr,
        "POST",
        "/api/projects/proj_race_http/layerfs/init",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(init_code, 202, "{init_body}");
    assert_eq!(init_body["state"], "initializing");

    // Release the stale probe returning Ok(Some("old-stale-commit")).
    probe_release.notify_one();
    let (probe_code, probe_body) = probe_task.await.unwrap();
    assert_eq!(probe_code, 200, "{probe_body}");
    assert_eq!(
        probe_body["state"], "initializing",
        "stale uncached probe must not overwrite concurrent init: {probe_body}"
    );
    let (_, cached_after) = http_request(
        addr,
        "GET",
        "/api/projects/proj_race_http/layerfs/status",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(cached_after["state"], "initializing");

    // --- 2. Single-thread unmount holds exclusive lock (blocks terminal create) and aborts on post-commit activity ---
    let tid = ThreadId::new("thr_race_unmount");
    let worker_tid = ThreadId::new("thr_race_idle_worker");
    for t in [&tid, &worker_tid] {
        orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: t.clone(),
                project_id: Some(project_id.clone()),
                title: t.as_str().to_owned(),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            })
            .await
            .unwrap();
    }

    {
        let db = orchestrator.db().lock().unwrap();
        let tx = db.connection().unchecked_transaction().unwrap();
        for (t, handle) in [
            (&tid, "host:cgear-race-u1"),
            (&worker_tid, "host:cgear-race-idle-w"),
        ] {
            let ws = WorkspaceBinding {
                mode: WorkspaceMode::Worktree,
                backend: WorkspaceBackendKind::Layerfs,
                root_path: temp.path().join("mnt").join(t.as_str()).to_string_lossy().into_owned(),
                branch: Some(format!("feat/{t}")),
                base_commit: None,
                repositories: Vec::new(),
                layerfs: Some(LayerfsBindingMeta {
                    store: "cgear".to_owned(),
                    store_kind: Some(LayerfsStoreKind::Sqlite),
                    project: "cgear/race".to_owned(),
                    branch: format!("branch-{t}"),
                    parent_branch: Some("main".to_owned()),
                    workspace_handle: handle.to_owned(),
                    workspace_id: Some(format!("id-{t}")),
                    caller: Some(format!("thread:{t}")),
                    base_layerfs_commit: None,
                    last_commit_id: None,
                }),
            };
            ProjectionStore::update_thread_workspace(&tx, t, &ws).unwrap();
        }
        tx.execute("UPDATE threads SET relationship_to_parent = 'subagent' WHERE id = 'thr_race_idle_worker'", []).unwrap();
        tx.execute("INSERT INTO thread_settlements(thread_id, settled_override, settled_at) VALUES ('thr_race_idle_worker', 'settled', '2027-01-01T00:00:00Z')", []).unwrap();
        tx.commit().unwrap();
    }

    let op_tok_unmount = op_token.clone();
    let unmount_task = tokio::spawn(async move {
        http_request(
            addr,
            "POST",
            "/api/threads/thr_race_unmount/workspace/unmount",
            Some(&op_tok_unmount),
            Some(&json!({})),
        )
        .await
    });
    commit_started.notified().await;

    // While unmount is paused inside commit_workspace_state, terminal creation must be blocked by exclusive lock.
    let (term_code, term_body) = http_request(
        addr,
        "POST",
        "/api/threads/thr_race_unmount/terminals",
        Some(&op_token),
        Some(&json!({ "cols": 80, "rows": 24 })),
    )
    .await;
    assert_eq!(term_code, 409, "terminal creation must be blocked during unmount: {term_body}");

    // Simulate a run becoming active while commit was in flight.
    {
        let db = orchestrator.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE threads SET status = 'running', active_run_id = 'run_race_1' WHERE id = 'thr_race_unmount'",
                [],
            )
            .unwrap();
    }
    commit_release.notify_one();

    let (u_code, u_body) = unmount_task.await.unwrap();
    assert_eq!(u_code, 409, "{u_body}");
    assert_eq!(u_body["code"], "workspace_busy");
    assert!(
        unmounted.lock().unwrap().is_empty(),
        "unmount_workspace must NOT be called when activity appeared during commit"
    );

    // --- 3. unmount-idle also aborts cleanly with skipped_busy if activity starts during commit ---
    let op_tok_idle = op_token.clone();
    let idle_task = tokio::spawn(async move {
        http_request(
            addr,
            "POST",
            "/api/workspace/layerfs/unmount-idle",
            Some(&op_tok_idle),
            Some(&json!({})),
        )
        .await
    });
    commit_started.notified().await;
    {
        let db = orchestrator.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE threads SET status = 'running', active_run_id = 'run_race_2' WHERE id = 'thr_race_idle_worker'",
                [],
            )
            .unwrap();
    }
    commit_release.notify_one();

    let (idle_code, idle_body) = idle_task.await.unwrap();
    assert_eq!(idle_code, 200, "{idle_body}");
    assert_eq!(idle_body["unmountedCount"], 0, "{idle_body}");
    assert!(
        idle_body["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["threadId"] == "thr_race_idle_worker" && v["reason"] == "skipped_busy"),
        "expected skipped_busy for thr_race_idle_worker: {idle_body}"
    );
    assert!(
        unmounted.lock().unwrap().is_empty(),
        "unmount_workspace must NOT be called for idle worker that became busy during commit"
    );

    server.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn layerfs_unmount_protects_all_threads_sharing_workspace_handle() {
    use std::sync::{Arc, Mutex};

    struct SharedHandleStub {
        commit_started: Arc<tokio::sync::Notify>,
        commit_release: Arc<tokio::sync::Notify>,
        pause_commit: Arc<Mutex<bool>>,
        unmounted: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl cgear_contracts::WorkspaceBackend for SharedHandleStub {
        fn kind(&self) -> WorkspaceBackendKind {
            WorkspaceBackendKind::Layerfs
        }

        async fn commit_workspace_state(
            &self,
            binding: &WorkspaceBinding,
            _message: &str,
            _caller: &str,
        ) -> Result<Option<String>, cgear_contracts::WorkspaceBackendError> {
            if *self.pause_commit.lock().unwrap() {
                self.commit_started.notify_one();
                self.commit_release.notified().await;
            }
            let handle = binding.layerfs.as_ref().unwrap().workspace_handle.clone();
            Ok(Some(format!("committed-{handle}")))
        }

        async fn unmount_workspace(
            &self,
            binding: &WorkspaceBinding,
            _caller: &str,
        ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            let handle = binding.layerfs.as_ref().unwrap().workspace_handle.clone();
            self.unmounted.lock().unwrap().push(handle);
            Ok(())
        }

        async fn prepare_worktree(
            &self,
            _repo_root: &str,
            _thread_id: &ThreadId,
            _base_ref: Option<&str>,
            _new_branch: Option<&str>,
        ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
            unreachable!()
        }

        async fn remove_worktree(
            &self,
            _binding: &WorkspaceBinding,
        ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
            Ok(())
        }

        async fn inspect_workspace(
            &self,
            _path: &str,
        ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
            unreachable!()
        }
    }

    let temp = TempDir::new("cgear-lfs-shared-handle");
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    let db = Database::open(&temp.path().join("cgear.db")).unwrap();
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );

    let commit_started = Arc::new(tokio::sync::Notify::new());
    let commit_release = Arc::new(tokio::sync::Notify::new());
    let pause_commit = Arc::new(Mutex::new(false));
    let unmounted = Arc::new(Mutex::new(Vec::new()));
    let stub = Arc::new(SharedHandleStub {
        commit_started: commit_started.clone(),
        commit_release: commit_release.clone(),
        pause_commit: pause_commit.clone(),
        unmounted: unmounted.clone(),
    });
    let git_backend = Arc::new(cgear_workspace::GitWorktreeBackend::new(temp.path().join("worktrees")));
    state.workspace_router = Arc::new(
        cgear_workspace::WorkspaceBackendRouter::new(git_backend).with_layerfs(Some(stub)),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let op_token = exchange_token(addr, &orchestrator, default_scopes(), None).await;
    let project_id = ProjectId::new("proj_shared_handle");
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Shared Handle".to_owned(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .unwrap();

    let parent_tid = ThreadId::new("thr_shared_parent");
    let side_tid = ThreadId::new("thr_shared_side");
    for t in [&parent_tid, &side_tid] {
        orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: t.clone(),
                project_id: Some(project_id.clone()),
                title: t.as_str().to_owned(),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            })
            .await
            .unwrap();
    }

    // Both parent and settled side-chat share the exact same LayerFS workspace_handle.
    let shared_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: temp.path().join("mnt").join("shared").to_string_lossy().into_owned(),
        branch: Some("feat/shared".to_owned()),
        base_commit: None,
        repositories: Vec::new(),
        layerfs: Some(LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(LayerfsStoreKind::Sqlite),
            project: "cgear/shared".to_owned(),
            branch: "branch-shared".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:cgear-shared-1".to_owned(),
            workspace_id: Some("id-shared".to_owned()),
            caller: Some("thread:thr_shared_parent".to_owned()),
            base_layerfs_commit: None,
            last_commit_id: None,
        }),
    };
    {
        let db = orchestrator.db().lock().unwrap();
        let tx = db.connection().unchecked_transaction().unwrap();
        ProjectionStore::update_thread_workspace(&tx, &parent_tid, &shared_ws).unwrap();
        ProjectionStore::update_thread_workspace(&tx, &side_tid, &shared_ws).unwrap();
        // Parent is actively running.
        tx.execute("UPDATE threads SET status = 'running', active_run_id = 'run_parent_1' WHERE id = 'thr_shared_parent'", []).unwrap();
        // Side-chat is settled subagent worker.
        tx.execute("UPDATE threads SET relationship_to_parent = 'subagent' WHERE id = 'thr_shared_side'", []).unwrap();
        tx.execute("INSERT INTO thread_settlements(thread_id, settled_override, settled_at) VALUES ('thr_shared_side', 'settled', '2027-01-01T00:00:00Z')", []).unwrap();
        tx.commit().unwrap();
    }

    // 1. Single-thread unmount on idle side-chat must fail 409 because parent is running.
    let (u_code, u_body) = http_request(
        addr,
        "POST",
        "/api/threads/thr_shared_side/workspace/unmount",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(u_code, 409, "{u_body}");
    assert_eq!(u_body["code"], "workspace_busy");
    assert!(unmounted.lock().unwrap().is_empty());

    // 2. unmount-idle must skip the settled side-chat because parent sharing handle is running.
    let (i_code, i_body) = http_request(
        addr,
        "POST",
        "/api/workspace/layerfs/unmount-idle",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(i_code, 200, "{i_body}");
    assert_eq!(i_body["unmountedCount"], 0, "{i_body}");
    assert!(
        i_body["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["threadId"] == "thr_shared_side" && v["reason"] == "skipped_busy"),
        "expected skipped_busy when sharing parent is active: {i_body}"
    );
    assert!(unmounted.lock().unwrap().is_empty());

    // 3. Even when parent becomes idle (still active, non-settled, non-worker), unmount-idle must keep skipping.
    {
        let db = orchestrator.db().lock().unwrap();
        db.connection()
            .execute("UPDATE threads SET status = 'idle', active_run_id = NULL WHERE id = 'thr_shared_parent'", [])
            .unwrap();
    }
    let (i2_code, i2_body) = http_request(
        addr,
        "POST",
        "/api/workspace/layerfs/unmount-idle",
        Some(&op_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(i2_code, 200, "{i2_body}");
    assert_eq!(i2_body["unmountedCount"], 0, "{i2_body}");
    assert!(unmounted.lock().unwrap().is_empty());

    // 4. While side-chat unmount is paused in commit, terminal creation on the SHARING parent is blocked (409).
    *pause_commit.lock().unwrap() = true;
    let op_tok = op_token.clone();
    let unmount_task = tokio::spawn(async move {
        http_request(
            addr,
            "POST",
            "/api/threads/thr_shared_side/workspace/unmount",
            Some(&op_tok),
            Some(&json!({})),
        )
        .await
    });
    commit_started.notified().await;

    let (term_code, term_body) = http_request(
        addr,
        "POST",
        "/api/threads/thr_shared_parent/terminals",
        Some(&op_token),
        Some(&json!({ "cols": 80, "rows": 24 })),
    )
    .await;
    assert_eq!(
        term_code, 409,
        "terminal creation on sharing parent must be blocked while sibling unmounts: {term_body}"
    );

    commit_release.notify_one();
    let (done_code, done_body) = unmount_task.await.unwrap();
    assert_eq!(done_code, 200, "{done_body}");
    assert_eq!(unmounted.lock().unwrap().as_slice(), &["host:cgear-shared-1".to_owned()]);

    server.abort();
}

#[cfg(target_os = "linux")]
// LayerFS SQLite stores cannot live on tmpfs. Use a private home and
// unmount every workspace (even after a failed assertion) before deleting it.
struct Mounts(PathBuf);
#[cfg(target_os = "linux")]
impl Drop for Mounts {
    fn drop(&mut self) {
        let layerfs = |args: &[&str]| Command::new("layerfs")
            .env("LAYERFS_ROOT", &self.0)
            .args(args)
            .args(["--caller", "system:cgear", "--json"])
            .output().unwrap();
        let list = layerfs(&["workspace", "list"]);
        if let Ok(value) = serde_json::from_slice::<Value>(&list.stdout)
            && let Some(items) = value["items"].as_array()
        {
            for handle in items.iter().filter_map(|item| item["workspace"].as_str()) {
                layerfs(&["workspace", "unmount", handle]);
            }
        }
    }
}

#[cfg(target_os = "linux")]
#[path = "layerfs_lifecycle_http/arena.rs"]
mod arena;

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "requires LayerFS 2.0.2, FUSE and a supported SQLite filesystem under ~/.cache"]
async fn real_layerfs_same_thread_rollback() {
    use cgear_contracts::{IsoDateTime, ProviderEvent, TerminalCreateRequest};
    use cgear_core::EffectWorker;
    use std::fs;
    use std::time::Duration;

    let temp = TempDir(PathBuf::from(std::env::var_os("HOME").unwrap())
        .join(".cache").join(format!("cgear-rollback-{}", uuid::Uuid::new_v4())));
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    fs::write(repo.join(".gitignore"), "node_modules/\n").unwrap();
    for args in [vec!["add", ".gitignore"], vec!["commit", "-m", "ignore dependencies"]] {
        assert!(Command::new("git").current_dir(&repo).args(args).status().unwrap().success());
    }

    let _mounts = Mounts(temp.path().join("layerfs"));
    let orch = Orchestrator::new(Database::open(temp.path().join("cgear.db")).unwrap(), Default::default());
    let registry = ProviderRegistry::new();
    let state = AppState::new_with_worktrees_root(
        orch.clone(), registry.clone(), "127.0.0.1:0".parse().unwrap(), temp.path().join("worktrees"),
    );
    let project = ProjectId::generate();
    let tid = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project.clone(),
        title: "Rollback".into(),
        workspace_root: repo.to_string_lossy().into_owned(),
        default_model_selection: Some(model_selection()),
    }).await.unwrap();
    let receipt = orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: tid.clone(),
        project_id: Some(project),
        title: "Rollback".into(),
        model_selection: model_selection(),
        runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: Some("write source and install dependencies".into()),
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Worktree),
        workspace_backend: Some(WorkspaceBackendKind::Layerfs),
        link_origin: None,
        output_schema: None,
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    let detail = orch.get_thread_detail(&tid).unwrap().unwrap();
    let run = detail.runs[0].id.clone();
    let original = detail.thread.workspace.unwrap();
    let root = Path::new(&original.root_path);
    fs::create_dir(root.join("node_modules")).unwrap();
    fs::write(root.join("node_modules/dep"), "installed").unwrap();
    fs::write(root.join("README.md"), "turn one").unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: tid.clone(), run_id: run.clone(), native_turn_id: None,
        summary: None, usage: None, completed_at: IsoDateTime::now(),
    }).await.unwrap();
    let worker = EffectWorker::start(orch.clone(), registry);
    tokio::time::timeout(Duration::from_secs(30), async {
        while ProjectionStore::is_run_layerfs_capture_pending(orch.db().lock().unwrap().connection(), &tid, &run).unwrap() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }).await.unwrap();
    let mut before = orch.get_thread_shell(&tid).unwrap().unwrap().workspace.unwrap().layerfs.unwrap();
    for _ in 0..2 {
        fs::remove_file(root.join("node_modules/dep")).unwrap();
        fs::write(root.join("README.md"), "tampered").unwrap();
        state.pty_manager.create_session(&tid, root, TerminalCreateRequest {
            cols: 80, rows: 24, shell: Some("/bin/sh".into()), stop_on_settle: None,
        }).unwrap();
        let receipt = orch.dispatch(OrchestrationCommand::CheckpointRollback {
            command_id: CommandId::generate(), thread_id: tid.clone(), run_id: run.clone(),
        }).await.unwrap();
        assert_eq!(receipt.error, None);
        assert!(state.pty_manager.list_sessions(&tid).is_empty());
        let detail = orch.get_thread_detail(&tid).unwrap().unwrap();
        let restored = detail.thread.workspace.unwrap();
        assert_eq!(restored.root_path, original.root_path);
        let after = restored.layerfs.unwrap();
        assert_ne!(after.workspace_handle, before.workspace_handle);
        assert_ne!(after.branch, before.branch);
        assert_eq!(after.parent_branch.as_ref(), Some(&before.branch));
        assert_eq!(after.base_layerfs_commit, before.last_commit_id);
        assert_eq!(after.last_commit_id, detail.checkpoints[0].layerfs_commit_id);
        assert!(after.last_commit_id.is_some());
        assert_eq!(fs::read_to_string(root.join("README.md")).unwrap(), "turn one");
        assert_eq!(fs::read_to_string(root.join("node_modules/dep")).unwrap(), "installed");
        eprintln!("Restored tracked README.md and ignored node_modules/dep on {} at {:?}", after.branch, after.last_commit_id);
        before = after;
    }
    // A historical fork reads the preserved branch even after settlement released the mount.
    let receipt = orch.dispatch(OrchestrationCommand::ThreadSettle {
        command_id: CommandId::generate(), thread_id: tid.clone(),
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    assert_eq!(cgear_server::workspace_api::sweep_layerfs_workspaces(&state).await.unwrap(), 1);
    assert!(!root.join("README.md").exists());
    let child = ThreadId::generate();
    let receipt = orch.dispatch(OrchestrationCommand::ThreadFork {
        command_id: CommandId::generate(), source_thread_id: tid, new_thread_id: child.clone(),
        up_to_run_id: Some(run), title: None, workspace_mode: None, workspace_backend: None, side_chat: false,
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    let fork = orch.get_thread_shell(&child).unwrap().unwrap().workspace.unwrap();
    assert_eq!(fork.layerfs.unwrap().base_layerfs_commit, before.last_commit_id);
    assert_eq!(fs::read_to_string(Path::new(&fork.root_path).join("node_modules/dep")).unwrap(), "installed");
    assert_eq!(fs::read_to_string(repo.join("README.md")).unwrap(), "hello\n");
    worker.shutdown().await;
}
