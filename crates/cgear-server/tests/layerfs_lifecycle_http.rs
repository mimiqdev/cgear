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
elif args[:2] == ["workspace", "status"]:
    print(json.dumps({{"state": "idle", "reason": "daemon exited"}}))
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
