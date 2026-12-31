use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, EnvironmentDescriptor, EnvironmentId,
    InteractionMode, LinkOrigin, ModelSelection, OrchestrationCommand, PROTOCOL_VERSION,
    PairingExchangeRequest, PeerLinkId, ProjectId, ProviderInstanceId, RunId, RuntimeMode,
    ThreadId, WorkspaceMode,
};
use cgear_core::projection::ProjectionStore;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use cgear_server::mcp::{DEFERRED_TOOL_NAMES, EAGER_TOOL_NAMES};
use cgear_server::{AppState, McpRunScope, OrchestratorMcpService, PrWatcher, start_server};
use cgear_workspace::GitWorktreeBackend;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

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

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_git_repo(dir: &Path) {
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "user.email", "dev@example.com"]);
    run_git(dir, &["config", "user.name", "Dev"]);
    std::fs::write(dir.join("README.md"), "hello\n").expect("write readme");
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "init"]);
}

fn init_bare_repo_fixture(root: &Path, name: &str) -> (PathBuf, String) {
    let seed = root.join(format!("{name}-seed"));
    let bare = root.join(format!("{name}.git"));
    std::fs::create_dir_all(&seed).expect("create seed");
    init_git_repo(&seed);
    std::fs::write(seed.join("app.txt"), "v1\n").expect("write app");
    run_git(&seed, &["add", "."]);
    run_git(&seed, &["commit", "-m", "add app"]);
    run_git(&seed, &["checkout", "-b", "dev"]);
    std::fs::write(seed.join("app.txt"), "dev\n").expect("write app dev");
    run_git(&seed, &["add", "."]);
    run_git(&seed, &["commit", "-m", "dev branch"]);
    run_git(&seed, &["checkout", "main"]);

    let out = Command::new("git")
        .args([
            "clone",
            "--bare",
            &seed.to_string_lossy(),
            &bare.to_string_lossy(),
        ])
        .output()
        .expect("clone bare");
    assert!(out.status.success(), "bare clone failed");
    let url = format!("file://{}", bare.display());
    (bare, url)
}

fn make_registry() -> ProviderRegistry {
    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    registry
}

fn make_orchestrator(tmp: &TempDir) -> (Orchestrator, ProviderRegistry) {
    let db = Database::open(tmp.path().join("cgear.db")).expect("open db");
    let registry = make_registry();
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let wt_backend = Arc::new(GitWorktreeBackend::new(tmp.path().join("worktrees")));
    orch.set_workspace_backend(wt_backend.clone());
    registry.set_workspace_backend(wt_backend);
    (orch, registry)
}

async fn create_project_and_thread(
    orch: &Orchestrator,
    repo_dir: &Path,
    title: &str,
    workspace_mode: WorkspaceMode,
    link_origin: Option<LinkOrigin>,
) -> (ProjectId, ThreadId) {
    let project_id = ProjectId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: title.to_owned(),
            workspace_root: repo_dir.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .expect("project create");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);

    let thread_id = create_thread_in_project(orch, &project_id, title, workspace_mode, link_origin).await;
    (project_id, thread_id)
}

async fn create_thread_in_project(
    orch: &Orchestrator,
    project_id: &ProjectId,
    title: &str,
    workspace_mode: WorkspaceMode,
    link_origin: Option<LinkOrigin>,
) -> ThreadId {
    let thread_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: title.to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "test-model".to_owned(),
                options: Vec::new(),
            },
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(workspace_mode),
            workspace_backend: None,
            link_origin,
            output_schema: None,
        })
        .await
        .expect("thread create");
    assert_eq!(r.status, CommandReceiptStatus::Accepted, "{:?}", r.error);
    thread_id
}

fn make_mcp_service(
    orch: &Orchestrator,
    registry: &ProviderRegistry,
    thread_id: &ThreadId,
    projects_root: &Path,
) -> OrchestratorMcpService {
    OrchestratorMcpService::new(
        orch.clone(),
        registry.clone(),
        McpRunScope {
            parent_thread_id: thread_id.clone(),
            parent_run_id: RunId::generate(),
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    )
    .with_pr_watcher(PrWatcher::new())
    .with_projects_root(projects_root.to_path_buf())
}

async fn http_get_json(addr: SocketAddr, path: &str, token: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.expect("write req");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).await.expect("read resp");
    let (head, resp_body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let payload: Value = serde_json::from_str(resp_body).unwrap_or_else(|_| json!({ "raw": resp_body }));
    (status, payload)
}

async fn http_post_json(addr: SocketAddr, path: &str, token: &str, body: Value) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let body_str = body.to_string();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
        body_str.len()
    );
    stream.write_all(req.as_bytes()).await.expect("write req");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).await.expect("read resp");
    let (head, resp_body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let payload: Value = serde_json::from_str(resp_body).unwrap_or_else(|_| json!({ "raw": resp_body }));
    (status, payload)
}

#[test]
fn new_tools_are_deferred_and_eager_count_stays_five() {
    assert_eq!(EAGER_TOOL_NAMES.len(), 5, "eager MCP tool count must stay at 5");
    for tool in [
        "cgear_project_clone",
        "cgear_project_create",
        "cgear_project_update",
        "cgear_project_delete",
        "cgear_worktree_handoff",
        "read_pull_request_guide",
        "write_pull_request_guides",
    ] {
        assert!(
            DEFERRED_TOOL_NAMES.contains(&tool),
            "expected `{tool}` in DEFERRED_TOOL_NAMES"
        );
        assert!(
            !EAGER_TOOL_NAMES.contains(&tool),
            "expected `{tool}` NOT in EAGER_TOOL_NAMES"
        );
    }
}

#[tokio::test]
async fn http_project_clone_endpoint_clones_and_validates() {
    let tmp = TempDir::new("cgear-http-clone");
    let (_bare, bare_url) = init_bare_repo_fixture(tmp.path(), "demo-repo");
    let (orch, registry) = make_orchestrator(&tmp);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let bound_addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orch.clone(),
        registry,
        bound_addr,
        tmp.path().join("worktrees"),
    );

    let invite = {
        let mut db = state.orchestrator.db().lock().expect("db");
        create_invite(
            &mut db,
            Some("test".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            300,
        )
        .expect("invite")
    };
    let env_desc = EnvironmentDescriptor {
        environment_id: EnvironmentId::new("env-test"),
        name: "test".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: PROTOCOL_VERSION,
        listen_addr: bound_addr.to_string(),
        requires_pairing: true,
        server_public_key: None,
        providers: Vec::new(),
    };
    let token = {
        let mut db = state.orchestrator.db().lock().expect("db");
        exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: "tester".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange")
        .access_token
    };

    let server_task = tokio::spawn(start_server(listener, state));

    // Option injection rejected
    let (status, _) = http_post_json(
        bound_addr,
        "/api/projects/clone",
        &token,
        json!({ "url": "-u/bin/sh" }),
    )
    .await;
    assert_eq!(status, 400);

    // Unsupported schemes rejected
    for bad in ["ftp://example.com/repo.git", "ext::sh -c id", "/tmp/bare.git"] {
        let (status, _) = http_post_json(
            bound_addr,
            "/api/projects/clone",
            &token,
            json!({ "url": bad }),
        )
        .await;
        assert_eq!(status, 400, "expected 400 for {bad}");
    }

    // Path traversal rejected
    let (status, _) = http_post_json(
        bound_addr,
        "/api/projects/clone",
        &token,
        json!({ "url": bare_url, "destinationDir": "/tmp/a/../escape" }),
    )
    .await;
    assert_eq!(status, 400);

    // Valid clone into explicit destinationDir on branch `dev`
    let dest = tmp.path().join("cloned-http");
    let (status, payload) = http_post_json(
        bound_addr,
        "/api/projects/clone",
        &token,
        json!({
            "url": bare_url,
            "destinationDir": dest.to_string_lossy(),
            "name": "Demo HTTP",
            "branch": "dev"
        }),
    )
    .await;
    assert_eq!(status, 200, "clone response: {payload}");
    assert_eq!(payload["project"]["title"], "Demo HTTP");
    assert_eq!(payload["branch"], "dev");
    assert_eq!(
        std::fs::read_to_string(dest.join("app.txt")).expect("read cloned file"),
        "dev\n"
    );

    // Non-empty destination conflict
    let (status, _) = http_post_json(
        bound_addr,
        "/api/projects/clone",
        &token,
        json!({
            "url": bare_url,
            "destinationDir": dest.to_string_lossy()
        }),
    )
    .await;
    assert_eq!(status, 409);

    server_task.abort();
}

#[tokio::test]
async fn http_project_git_remote_and_scripts_endpoints_roundtrip() {
    let tmp = TempDir::new("cgear-http-remote-scripts");
    let (_bare, bare_url) = init_bare_repo_fixture(tmp.path(), "source-repo");
    let plain_dir = tmp.path().join("plain-folder");
    std::fs::create_dir_all(&plain_dir).expect("mkdir plain");

    let (orch, registry) = make_orchestrator(&tmp);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let bound_addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orch.clone(),
        registry,
        bound_addr,
        tmp.path().join("worktrees"),
    );

    let invite = {
        let mut db = state.orchestrator.db().lock().expect("db");
        create_invite(
            &mut db,
            Some("test".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            300,
        )
        .expect("invite")
    };
    let env_desc = EnvironmentDescriptor {
        environment_id: EnvironmentId::new("env-test"),
        name: "test".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: PROTOCOL_VERSION,
        listen_addr: bound_addr.to_string(),
        requires_pairing: true,
        server_public_key: None,
        providers: Vec::new(),
    };
    let token = {
        let mut db = state.orchestrator.db().lock().expect("db");
        exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: "tester".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange")
        .access_token
    };

    let server_task = tokio::spawn(start_server(listener, state));

    // Register a cloned git project (no threads created).
    let dest = tmp.path().join("cloned-source");
    let (status, cloned) = http_post_json(
        bound_addr,
        "/api/projects/clone",
        &token,
        json!({
            "url": bare_url,
            "destinationDir": dest.to_string_lossy(),
            "name": "Source Repo",
            "branch": "dev"
        }),
    )
    .await;
    assert_eq!(status, 200, "clone response: {cloned}");
    let git_project_id = cloned["project"]["id"].as_str().expect("project id").to_owned();

    // Register a non-git plain folder project.
    let plain_id = ProjectId::generate();
    let receipt = orch
        .dispatch_with_ceiling(
            OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: plain_id.clone(),
                title: "Plain Folder".to_owned(),
                workspace_root: plain_dir.to_string_lossy().into_owned(),
                default_model_selection: None,
            },
            RuntimeMode::FullAccess,
        )
        .await
        .expect("create plain project");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // Git project returns origin URL and branch.
    let (status, remote) = http_get_json(
        bound_addr,
        &format!("/api/projects/{git_project_id}/git/remote"),
        &token,
    )
    .await;
    assert_eq!(status, 200, "remote response: {remote}");
    assert_eq!(remote["isGitRepo"], true);
    assert_eq!(remote["remoteName"], "origin");
    assert_eq!(remote["remoteUrl"], bare_url);
    assert_eq!(remote["defaultBranch"], "main");

    // Non-git project returns isGitRepo: false with null remote fields.
    let (status, plain_remote) = http_get_json(
        bound_addr,
        &format!("/api/projects/{}/git/remote", plain_id.as_str()),
        &token,
    )
    .await;
    assert_eq!(status, 200, "plain remote response: {plain_remote}");
    assert_eq!(plain_remote["isGitRepo"], false);
    assert!(plain_remote["remoteUrl"].is_null());

    // Project scripts GET/POST work without any thread.
    let (status, initial_scripts) = http_get_json(
        bound_addr,
        &format!("/api/projects/{git_project_id}/scripts"),
        &token,
    )
    .await;
    assert_eq!(status, 200, "initial scripts: {initial_scripts}");
    assert_eq!(initial_scripts["revision"], "");
    assert_eq!(initial_scripts["scripts"], json!([]));

    let script = json!({
        "id": "settings:dev-server",
        "name": "Dev",
        "command": "npm run dev",
        "icon": "play",
        "runOnWorktreeCreate": false,
        "source": "settings"
    });
    let (status, saved_scripts) = http_post_json(
        bound_addr,
        &format!("/api/projects/{git_project_id}/scripts"),
        &token,
        json!({
            "expectedRevision": "",
            "scripts": [script]
        }),
    )
    .await;
    assert_eq!(status, 200, "saved scripts: {saved_scripts}");
    let rev = saved_scripts["revision"].as_str().expect("revision");
    assert!(!rev.is_empty());
    assert_eq!(saved_scripts["scripts"].as_array().expect("scripts array").len(), 1);

    // Stale expectedRevision returns 409 Conflict.
    let (status, _) = http_post_json(
        bound_addr,
        &format!("/api/projects/{git_project_id}/scripts"),
        &token,
        json!({
            "expectedRevision": "",
            "scripts": []
        }),
    )
    .await;
    assert_eq!(status, 409);

    // Unknown project returns 404.
    let (status, _) = http_get_json(bound_addr, "/api/projects/missing-id/git/remote", &token).await;
    assert_eq!(status, 404);
    let (status, _) = http_get_json(bound_addr, "/api/projects/missing-id/scripts", &token).await;
    assert_eq!(status, 404);

    server_task.abort();
}

#[tokio::test]
async fn mcp_project_crud_and_clone_roundtrip() {
    let tmp = TempDir::new("cgear-mcp-project-crud");
    let (_bare, bare_url) = init_bare_repo_fixture(tmp.path(), "mcp-repo");
    let host_repo = tmp.path().join("host-repo");
    std::fs::create_dir_all(&host_repo).expect("mkdir");
    init_git_repo(&host_repo);

    let (orch, registry) = make_orchestrator(&tmp);
    let (_proj_id, thread_id) =
        create_project_and_thread(&orch, &host_repo, "Host", WorkspaceMode::Shared, None).await;
    let projects_root = tmp.path().join("projects");
    let service = make_mcp_service(&orch, &registry, &thread_id, &projects_root);

    // Clone without registering first
    let cloned = service
        .call_tool("cgear_project_clone", &json!({ "url": bare_url }))
        .await
        .expect("cgear_project_clone");
    let cloned_path = cloned["path"].as_str().expect("cloned path").to_owned();
    assert!(Path::new(&cloned_path).join("README.md").exists());
    assert!(cloned.get("project").is_none());

    // Register via cgear_project_create
    let created = service
        .call_tool(
            "cgear_project_create",
            &json!({
                "title": "MCP Repo",
                "workspaceRoot": cloned_path,
            }),
        )
        .await
        .expect("cgear_project_create");
    let new_project_id = created["id"].as_str().expect("id").to_owned();
    assert_eq!(created["title"], "MCP Repo");

    // Duplicate folder rejected
    let dup = service
        .call_tool(
            "cgear_project_create",
            &json!({
                "title": "MCP Repo Dup",
                "workspaceRoot": cloned_path,
            }),
        )
        .await;
    assert!(dup.is_err());

    // Update title and defaultModelSelection, then clear it
    let updated = service
        .call_tool(
            "cgear_project_update",
            &json!({
                "projectId": new_project_id,
                "title": "MCP Repo Renamed",
                "defaultModelSelection": {
                    "instanceId": "pi",
                    "model": "claude-test"
                }
            }),
        )
        .await
        .expect("cgear_project_update");
    assert_eq!(updated["title"], "MCP Repo Renamed");
    assert_eq!(updated["defaultModelSelection"]["model"], "claude-test");

    let cleared = service
        .call_tool(
            "cgear_project_update",
            &json!({
                "projectId": new_project_id,
                "defaultModelSelection": null
            }),
        )
        .await
        .expect("clear defaultModelSelection");
    assert!(cleared.get("defaultModelSelection").is_none() || cleared["defaultModelSelection"].is_null());

    // Attach a thread to verify force guard on delete
    let _child = create_thread_in_project(
        &orch,
        &ProjectId::new(new_project_id.clone()),
        "Child",
        WorkspaceMode::Shared,
        None,
    )
    .await;
    let refused = service
        .call_tool("cgear_project_delete", &json!({ "projectId": new_project_id }))
        .await;
    assert!(refused.is_err(), "expected refusal when project has active thread");

    let deleted = service
        .call_tool(
            "cgear_project_delete",
            &json!({ "projectId": new_project_id, "force": true }),
        )
        .await
        .expect("force delete");
    assert_eq!(deleted["deleted"], true);
    // Folder stays on disk
    assert!(Path::new(&cloned_path).join("README.md").exists());

    // Clone rejects option injection
    let inj = service
        .call_tool("cgear_project_clone", &json!({ "url": "--upload-pack=evil" }))
        .await;
    assert!(inj.is_err());

    // createWorkspaceRootIfMissing works
    let missing_dir = tmp.path().join("auto-created-proj");
    let auto_created = service
        .call_tool(
            "cgear_project_create",
            &json!({
                "title": "Auto Dir",
                "workspaceRoot": missing_dir.to_string_lossy(),
                "createWorkspaceRootIfMissing": true
            }),
        )
        .await
        .expect("create with missing dir");
    assert!(missing_dir.is_dir());
    assert_eq!(auto_created["title"], "Auto Dir");
}

#[tokio::test]
async fn mcp_worktree_handoff_transfers_between_threads() {
    let tmp = TempDir::new("cgear-mcp-wt-handoff");
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir");
    init_git_repo(&repo_dir);

    let (orch, registry) = make_orchestrator(&tmp);
    let (project_id, source_thread_id) =
        create_project_and_thread(&orch, &repo_dir, "Source WT", WorkspaceMode::Worktree, None)
            .await;
    let target_thread_id = create_thread_in_project(
        &orch,
        &project_id,
        "Target Shared",
        WorkspaceMode::Shared,
        None,
    )
    .await;

    let source_shell = orch
        .get_thread_shell(&source_thread_id)
        .expect("get source")
        .expect("source exists");
    let wt_path = source_shell
        .workspace
        .as_ref()
        .expect("source has worktree")
        .root_path
        .clone();
    // Make worktree dirty so dirty summary is populated
    std::fs::write(Path::new(&wt_path).join("README.md"), "modified\n").expect("modify file");

    let caller_thread_id = create_thread_in_project(
        &orch,
        &project_id,
        "Coordinator",
        WorkspaceMode::Shared,
        None,
    )
    .await;
    let service = make_mcp_service(&orch, &registry, &caller_thread_id, &tmp.path().join("projects"));

    let res = service
        .call_tool(
            "cgear_worktree_handoff",
            &json!({
                "sourceThreadId": source_thread_id,
                "targetThreadId": target_thread_id,
            }),
        )
        .await
        .expect("cgear_worktree_handoff");

    assert_eq!(res["worktreePath"], wt_path);
    assert_eq!(res["dirty"], true);
    assert!(
        res["changedFiles"]
            .as_array()
            .expect("changedFiles")
            .iter()
            .any(|v| v == "README.md")
    );
    assert!(
        res["diffSummary"]
            .as_str()
            .expect("diffSummary")
            .contains("modified")
    );

    let after_source = orch
        .get_thread_shell(&source_thread_id)
        .expect("db")
        .expect("source");
    let after_target = orch
        .get_thread_shell(&target_thread_id)
        .expect("db")
        .expect("target");
    assert!(after_source.workspace.is_none(), "source should be detached");
    assert_eq!(
        after_target.workspace.as_ref().map(|w| w.root_path.as_str()),
        Some(wt_path.as_str())
    );

    // Handing off without targetThreadId creates a new target thread
    let auto_res = service
        .call_tool(
            "cgear_worktree_handoff",
            &json!({
                "sourceThreadId": target_thread_id,
                "title": "Received WT"
            }),
        )
        .await
        .expect("auto target handoff");
    let new_tid = ThreadId::new(auto_res["targetThreadId"].as_str().expect("new tid"));
    let new_thread = orch.get_thread_shell(&new_tid).expect("db").expect("new thread");
    assert_eq!(new_thread.title, "Received WT");
    assert_eq!(
        new_thread.workspace.as_ref().map(|w| w.root_path.as_str()),
        Some(wt_path.as_str())
    );

    // Reject handoff when source has an active run
    {
        let db = orch.db().lock().expect("db");
        let conn = db.connection();
        conn.execute(
            "UPDATE threads SET active_run_id = 'run-busy' WHERE id = ?1",
            [new_tid.as_str()],
        )
        .expect("set active_run_id");
    }
    let busy_res = service
        .call_tool(
            "cgear_worktree_handoff",
            &json!({
                "sourceThreadId": new_tid,
                "targetThreadId": source_thread_id,
            }),
        )
        .await;
    assert!(busy_res.is_err(), "expected active run guard to reject handoff");
}

#[tokio::test]
async fn mcp_pr_review_guides_roundtrip_and_jail() {
    let tmp = TempDir::new("cgear-mcp-pr-guides");
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir");
    init_git_repo(&repo_dir);

    let (orch, registry) = make_orchestrator(&tmp);
    let (project_id, thread_id) =
        create_project_and_thread(&orch, &repo_dir, "Guide Thread", WorkspaceMode::Shared, None)
            .await;
    let service = make_mcp_service(&orch, &registry, &thread_id, &tmp.path().join("projects"));

    // Initially none exist
    let empty = service
        .call_tool("read_pull_request_guide", &json!({}))
        .await
        .expect("read empty");
    assert!(empty["guide"].is_null());

    // Write default guide and CONTRIBUTING.md
    let written = service
        .call_tool(
            "write_pull_request_guides",
            &json!({
                "guides": [
                    { "content": "# Review Guide\nCheck tests.\n" },
                    { "path": "CONTRIBUTING.md", "content": "# Contributing\nBe concise.\n" }
                ]
            }),
        )
        .await
        .expect("write_pull_request_guides");
    assert_eq!(written["written"].as_array().expect("written").len(), 2);

    let primary = service
        .call_tool("read_pull_request_guide", &json!({}))
        .await
        .expect("read primary");
    assert_eq!(primary["guide"]["path"], ".cgear/pr-review-guide.md");
    assert!(primary["guide"]["content"].as_str().unwrap().contains("Check tests."));

    let all = service
        .call_tool("read_pull_request_guide", &json!({ "includeAll": true }))
        .await
        .expect("read all");
    assert_eq!(all["guides"].as_array().expect("guides").len(), 2);

    // Jail enforcement: traversal, absolute path, and .git internal path rejected
    for bad in ["../escape.md", "/etc/passwd", ".git/config"] {
        let err = service
            .call_tool(
                "write_pull_request_guides",
                &json!({ "guides": [{ "path": bad, "content": "x" }] }),
            )
            .await;
        assert!(err.is_err(), "expected write rejection for {bad}");

        let read_err = service
            .call_tool("read_pull_request_guide", &json!({ "path": bad }))
            .await;
        assert!(read_err.is_err(), "expected read rejection for {bad}");
    }

    // Fenced peer link cannot write PR guides
    let fenced_thread = create_thread_in_project(
        &orch,
        &project_id,
        "Fenced",
        WorkspaceMode::Shared,
        Some(LinkOrigin {
            source_environment_id: EnvironmentId::new("peer-env"),
            link_id: PeerLinkId::new("link-1"),
            fenced: true,
            source_topic_id: None,
        }),
    )
    .await;
    let fenced_service = make_mcp_service(&orch, &registry, &fenced_thread, &tmp.path().join("projects"));
    let fenced_err = fenced_service
        .call_tool(
            "write_pull_request_guides",
            &json!({ "guides": [{ "content": "nope" }] }),
        )
        .await;
    assert!(fenced_err.is_err(), "fenced peer link must not write PR guides");

    // Verify DB projection still knows about project
    let db = orch.db().lock().expect("db");
    assert!(ProjectionStore::get_project_shell(db.connection(), &project_id).unwrap().is_some());
}
