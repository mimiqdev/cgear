use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use cgear_contracts::{
    Actor, CommandId, CreationSource, HandoffTransferPayload, InteractionMode, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderInstanceId, RunId, RuntimeMode, ThreadHandoffMode,
    ThreadHandoffStatus, ThreadId, WorkspaceMode, WsClientFrame, WsServerFrame,
};
use cgear_core::{
    Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::peer_http::PeerHttpClient;
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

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

fn run_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "test")
        .env("GIT_AUTHOR_EMAIL", "test@localhost")
        .env("GIT_COMMITTER_NAME", "test")
        .env("GIT_COMMITTER_EMAIL", "test@localhost")
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_git_repo(dir: &Path) -> String {
    std::fs::create_dir_all(dir).expect("mkdir repo");
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "user.name", "test"]);
    run_git(dir, &["config", "user.email", "test@localhost"]);
    std::fs::write(dir.join("README.md"), "hello world\n").expect("write readme");
    run_git(dir, &["add", "README.md"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
    run_git(dir, &["rev-parse", "HEAD"])
}

fn clone_repo_from(src: &Path, dst: &Path) {
    let output = Command::new("git")
        .args([
            "clone",
            &src.to_string_lossy(),
            &dst.to_string_lossy(),
        ])
        .output()
        .expect("git clone");
    assert!(
        output.status.success(),
        "git clone failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    run_git(dst, &["config", "user.name", "test"]);
    run_git(dst, &["config", "user.email", "test@localhost"]);
}

struct TestServer {
    base_url: String,
    ws_url: String,
    admin_token: String,
    state: AppState,
    env_id: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn spawn_test_server(data_dir: &Path, name: &str) -> Result<TestServer> {
    std::fs::create_dir_all(data_dir)?;
    let db = Database::open(&data_dir.join("cgear.db"))?;
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: name.to_owned(),
            ..Default::default()
        },
    );
    let meta = orchestrator.get_or_init_environment_meta()?;
    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)), "Pi", true);
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        data_dir.join("worktrees"),
    );

    let invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("test-admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )?
    };

    let state_for_srv = state.clone();
    let task = tokio::spawn(async move {
        let _ = start_server(listener, state_for_srv).await;
    });

    let base_url = format!("http://{addr}");
    let ws_url = format!("ws://{addr}/api/ws");
    let client = PeerHttpClient::default();
    let resp = client
        .post(&format!("{base_url}/api/pairing/exchange"))
        .json(&json!({
            "code": invite.code,
            "deviceLabel": "test-client",
        }))
        .send()
        .await?;
    assert!(resp.is_success(), "admin pairing failed");
    let body: Value = resp.json()?;
    let admin_token = body["accessToken"]
        .as_str()
        .ok_or_else(|| anyhow!("missing accessToken"))?
        .to_owned();

    Ok(TestServer {
        base_url,
        ws_url,
        admin_token,
        state,
        env_id: meta.environment_id.to_string(),
        task,
    })
}

async fn create_project(
    client: &PeerHttpClient,
    srv: &TestServer,
    repo_root: &Path,
    title: &str,
) -> Result<String> {
    let project_id = ProjectId::generate().to_string();
    let resp = client
        .post(&format!("{}/api/rpc/dispatch", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::new(project_id.clone()),
            title: title.to_owned(),
            workspace_root: repo_root.to_string_lossy().into_owned(),
            default_model_selection: Some(ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "inherit".to_owned(),
                options: Vec::new(),
            }),
        })
        .send()
        .await?;
    assert!(resp.is_success());
    let receipt: Value = resp.json()?;
    assert_eq!(receipt["status"], "accepted", "projectCreate: {receipt}");
    Ok(project_id)
}

async fn create_worktree_thread(
    client: &PeerHttpClient,
    srv: &TestServer,
    project_id: &str,
    title: &str,
) -> Result<(String, String)> {
    let thread_id = ThreadId::generate().to_string();
    let resp = client
        .post(&format!("{}/api/rpc/dispatch", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: ThreadId::new(thread_id.clone()),
            project_id: Some(ProjectId::new(project_id)),
            title: title.to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "inherit".to_owned(),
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
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .send()
        .await?;
    assert!(resp.is_success());
    let receipt: Value = resp.json()?;
    assert_eq!(receipt["status"], "accepted", "threadCreate: {receipt}");

    let detail: Value = client
        .get(&format!("{}/api/threads/{thread_id}", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    let ws_root = detail["thread"]["workspace"]["rootPath"]
        .as_str()
        .ok_or_else(|| anyhow!("missing workspace.rootPath: {detail}"))?
        .to_owned();
    Ok((thread_id, ws_root))
}

async fn connect_ws(
    ws_url: &str,
    token: &str,
) -> Result<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>>
{
    let mut req = ws_url.into_client_request()?;
    req.headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse()?);
    let (stream, _) = connect_async(req).await?;
    Ok(stream)
}

async fn mcp_call(
    client: &PeerHttpClient,
    base_url: &str,
    mcp_token: &str,
    name: &str,
    arguments: Value,
) -> Result<Value> {
    let resp = client
        .post(&format!("{base_url}/mcp"))
        .bearer_auth(mcp_token)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        }))
        .send()
        .await?;
    assert!(resp.is_success(), "mcp http failed: {}", resp.status());
    let body: Value = resp.json()?;
    Ok(body["result"].clone())
}

#[tokio::test]
async fn workspace_vcs_checkpoint_fs_and_pty() -> Result<()> {
    let tmp = TempDir::new("cgear-workspace-test");
    let repo_dir = tmp.path().join("repo");
    init_git_repo(&repo_dir);
    let srv = spawn_test_server(&tmp.path().join("server"), "Host-Workspace").await?;
    let client = PeerHttpClient::default();

    let project_id = create_project(&client, &srv, &repo_dir, "Demo").await?;
    let (thread_id, worktree_root) =
        create_worktree_thread(&client, &srv, &project_id, "WT-Thread").await?;
    let wt_path = PathBuf::from(&worktree_root);
    assert!(wt_path.exists());
    assert_ne!(
        std::fs::canonicalize(&wt_path)?,
        std::fs::canonicalize(&repo_dir)?
    );

    // Filesystem: list, write, read, search, and path traversal rejection.
    let entries: Value = client
        .get(&format!("{}/api/threads/{thread_id}/files", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert!(
        entries
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == "README.md")
    );

    let write_resp: Value = client
        .post(&format!("{}/api/threads/{thread_id}/files/write", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "path": "notes.txt", "content": "alpha line\nneedle here\n" }))
        .send()
        .await?
        .json()?;
    assert_eq!(write_resp["conflict"], false);

    let read_resp: Value = client
        .get(&format!(
            "{}/api/threads/{thread_id}/files/read?path=notes.txt",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(read_resp["exists"], true);
    let read_url = format!("{}/api/threads/{thread_id}/files/read", srv.base_url);
    for query in ["path=missing/plan.md", "path=../other.md&allowMissing=true",
                  "path=notes.txt/plan.md&allowMissing=true"] {
        let rejected = client.get(&format!("{read_url}?{query}"))
            .bearer_auth(&srv.admin_token).send().await?;
        assert!(!rejected.is_success(), "{query}");
    }
    let absent: Value = client.get(&format!("{read_url}?path=missing/plan.md&allowMissing=true"))
        .bearer_auth(&srv.admin_token).send().await?.error_for_status()?.json()?;
    assert_eq!(absent, json!({
        "path":"missing/plan.md", "exists":false, "content":"", "sizeBytes":0,
        "sha256":"", "binary":false, "truncated":false
    }));

    assert_eq!(read_resp["content"], "alpha line\nneedle here\n");

    let search_resp: Value = client
        .get(&format!(
            "{}/api/threads/{thread_id}/files/search?q=needle",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert!(
        search_resp["matches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["path"] == "notes.txt" && m["line"] == 2)
    );

    let escape_status = client
        .get(&format!(
            "{}/api/threads/{thread_id}/files/read?path=../escape.txt",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .status();
    assert_eq!(escape_status, 400);

    // VCS: status -> diff -> stage -> unstage -> stage -> commit.
    std::fs::write(wt_path.join("README.md"), "hello world\nupdated line\n")?;
    let status: Value = client
        .get(&format!("{}/api/threads/{thread_id}/vcs/status", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    let entries = status["entries"].as_array().unwrap();
    assert!(entries.iter().any(|e| e["path"] == "README.md"));
    assert!(entries.iter().any(|e| e["path"] == "notes.txt"));

    let metadata_url = format!(
        "{}/api/threads/{thread_id}/vcs/diff?metadataOnly=true&scope=working",
        srv.base_url
    );
    let metadata: Value = client.get(&metadata_url)
        .bearer_auth(&srv.admin_token).send().await?.json()?;
    assert_eq!(metadata["patchesDeferred"], true);
    assert_eq!(metadata["patch"], "");
    assert!(metadata["files"].as_array().unwrap().iter().any(|file|
        file["path"] == "README.md" && file["changeType"] == "change" && file["additions"].as_u64().unwrap() > 0
    ));
    let tracked_url = format!("{metadata_url}&trackedOnly=true");
    let tracked: Value = client.get(&tracked_url).bearer_auth(&srv.admin_token).send().await?.json()?;
    assert_eq!(tracked["incomplete"], true);
    assert!(!tracked["files"].as_array().unwrap().iter().any(|file| file["path"] == "notes.txt"));
    let token = tracked["completionToken"].as_str().unwrap();
    let complete_url = format!("{metadata_url}&completionToken={token}&completionDelta=true");
    let delta: Value = client.get(&complete_url).bearer_auth(&srv.admin_token).send().await?.json()?;
    assert_eq!(delta["completionMode"], "append-files");
    assert!(delta["files"].as_array().unwrap().iter().any(|file| file["path"] == "notes.txt"));
    assert!(!delta["files"].as_array().unwrap().iter().any(|file| file["path"] == "README.md"));
    let replay: Value = client.get(&complete_url).bearer_auth(&srv.admin_token).send().await?.json()?;
    assert!(replay.get("completionMode").is_none());
    assert_eq!(replay["files"], metadata["files"]);
    let tracked: Value = client.get(&tracked_url).bearer_auth(&srv.admin_token).send().await?.json()?;
    let token = tracked["completionToken"].as_str().unwrap();
    std::fs::write(wt_path.join("README.md"), "hello world\nupdated line\nanother line\n")?;
    let drifted: Value = client.get(&format!("{metadata_url}&completionToken={token}&completionDelta=true"))
        .bearer_auth(&srv.admin_token).send().await?.json()?;
    assert!(drifted.get("completionMode").is_none());
    assert!(drifted["files"].as_array().unwrap().iter().any(|file| file["path"] == "README.md"));
    std::fs::write(wt_path.join("README.md"), "hello world\nupdated line\n")?;
    let invalid = client.get(&tracked_url.replace("scope=working", "scope=staged"))
        .bearer_auth(&srv.admin_token).send().await?;
    assert_eq!(invalid.status(), 400);
    let group_url = format!("{}/api/threads/{thread_id}/vcs/diff", srv.base_url);
    let mut group_body = serde_json::json!({
        "scope":"working", "ignoreWhitespace":true, "files":[{"path":"README.md","previousPath":null}]
    });
    let grouped: Value = client.post(&group_url).bearer_auth(&srv.admin_token)
        .json(&group_body).send().await?.json()?;
    assert_eq!(grouped["patches"][0]["path"], "README.md");
    assert!(grouped["patches"][0]["patch"].as_str().unwrap().contains("+updated line"));
    group_body["files"] = serde_json::json!([]);
    assert_eq!(client.post(&group_url).bearer_auth(&srv.admin_token)
        .json(&group_body).send().await?.status(), 400);
    let invalid = client.get(&format!("{metadata_url}&path=README.md"))
        .bearer_auth(&srv.admin_token).send().await?;
    assert_eq!(invalid.status(), 400);

    let diff: Value = client
        .get(&format!(
            "{}/api/threads/{thread_id}/vcs/diff?path=README.md&staged=false",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert!(diff["patch"].as_str().unwrap().contains("+updated line"));

    let staged_status: Value = client
        .post(&format!("{}/api/threads/{thread_id}/vcs/stage", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "path": "README.md" }))
        .send()
        .await?
        .json()?;
    assert!(
        staged_status["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == "README.md" && e["staged"] == true)
    );

    let unstaged_status: Value = client
        .post(&format!("{}/api/threads/{thread_id}/vcs/unstage", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "path": "README.md" }))
        .send()
        .await?
        .json()?;
    assert!(
        unstaged_status["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == "README.md" && e["staged"] == false)
    );

    client
        .post(&format!("{}/api/threads/{thread_id}/vcs/stage", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "path": "README.md" }))
        .send()
        .await?
        .error_for_status()?;
    let commit_res: Value = client
        .post(&format!("{}/api/threads/{thread_id}/vcs/commit", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "message": "update readme" }))
        .send()
        .await?
        .json()?;
    assert!(!commit_res["commitSha"].as_str().unwrap().is_empty());

    // VCS branches, checkout, and discard routes.
    let branches_before: Value = client
        .get(&format!("{}/api/threads/{thread_id}/vcs/branches", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    let original_branch = branches_before["current"]
        .as_str()
        .expect("current branch before checkout")
        .to_owned();
    let created_branch: Value = client
        .post(&format!("{}/api/threads/{thread_id}/vcs/checkout", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "branch": "feature/branch-ops-test", "create": true }))
        .send()
        .await?
        .json()?;
    assert_eq!(created_branch["branch"], "feature/branch-ops-test");
    let branches_after_create: Value = client
        .get(&format!("{}/api/threads/{thread_id}/vcs/branches", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(branches_after_create["current"], "feature/branch-ops-test");
    assert!(
        branches_after_create["branches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|branch| branch["name"] == "feature/branch-ops-test" && branch["current"] == true)
    );
    let switched_back: Value = client
        .post(&format!("{}/api/threads/{thread_id}/vcs/checkout", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "branch": original_branch }))
        .send()
        .await?
        .json()?;
    assert_eq!(switched_back["branch"], original_branch.as_str());

    std::fs::write(wt_path.join("README.md"), "discard me\n")?;
    std::fs::write(wt_path.join("untracked-discard.tmp"), "remove me\n")?;
    let discarded_tracked: Value = client
        .post(&format!("{}/api/threads/{thread_id}/vcs/discard", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "path": "README.md" }))
        .send()
        .await?
        .json()?;
    assert_eq!(
        std::fs::read_to_string(wt_path.join("README.md"))?,
        "hello world\nupdated line\n"
    );
    assert!(
        !discarded_tracked["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["path"] == "README.md")
    );
    let discarded_untracked: Value = client
        .post(&format!("{}/api/threads/{thread_id}/vcs/discard", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "path": "untracked-discard.tmp" }))
        .send()
        .await?
        .json()?;
    assert!(!wt_path.join("untracked-discard.tmp").exists());
    assert!(
        !discarded_untracked["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["path"] == "untracked-discard.tmp")
    );

    // Checkpoint capture & rollback via WorkspaceCheckpointEngine.
    let tid = ThreadId::new(thread_id.clone());
    let run_id = RunId::generate();
    let engine = srv
        .state
        .orchestrator
        .checkpoint_engine()
        .expect("checkpoint engine registered");
    let (git_ref, tree_sha) = engine.capture(&worktree_root, &tid, &run_id).await?;
    {
        let db = srv.state.orchestrator.db().lock().expect("db lock");
        let conn = db.connection();
        let tx = conn.unchecked_transaction()?;
        ProjectionStore::upsert_run(
            &tx,
            &cgear_contracts::RunRecord {
                id: run_id.clone(),
                thread_id: tid.clone(),
                ordinal: 1,
                status: cgear_contracts::RunStatus::Completed,
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("pi"),
                    model: "inherit".to_owned(),
                    options: Vec::new(),
                },
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                parent_run_id: None,
                delegated_task_id: None,
                requested_at: cgear_contracts::IsoDateTime::now(),
                started_at: None,
                completed_at: Some(cgear_contracts::IsoDateTime::now()),
                error: None,
                attachments: Vec::new(),
                usage: None,
                queue_order: None,
                follows_thread_selection: false,
                fresh_context: false,
                output_schema: None,
                structured_output: None,
                delegation_grant: None,
            },
        )?;
        ProjectionStore::upsert_checkpoint(
            &tx,
            &cgear_contracts::CheckpointRecord {
                id: format!("cp_{run_id}"),
                thread_id: tid.clone(),
                run_id: run_id.clone(),
                git_ref,
                tree_sha: Some(tree_sha),
                layerfs_commit_id: None,
                status: cgear_contracts::CheckpointStatus::Captured,
                error: None,
                created_at: cgear_contracts::IsoDateTime::now(),
            },
        )?;
        tx.commit()?;
    }

    let cps: Value = client
        .get(&format!("{}/api/threads/{thread_id}/checkpoints", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(cps.as_array().unwrap().len(), 1);

    // Checkpoint turn diff endpoint: fullThread=true and invalid range (400).
    let turn_diff: Value = client
        .get(&format!(
            "{}/api/threads/{thread_id}/checkpoints/diff?fullThread=true",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(turn_diff["threadId"], thread_id);
    assert_eq!(turn_diff["fromTurnCount"], 0);
    assert_eq!(turn_diff["toTurnCount"], 1);
    assert_eq!(turn_diff["truncated"], false);
    assert!(turn_diff["repositories"].as_array().unwrap().len() == 1);

    let bad_range_status = client
        .get(&format!(
            "{}/api/threads/{thread_id}/checkpoints/diff?fromTurnCount=2&toTurnCount=1",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .status();
    assert_eq!(bad_range_status, 400);

    std::fs::write(wt_path.join("notes.txt"), "mutated after checkpoint\n")?;
    std::fs::write(wt_path.join("extra.tmp"), "should vanish\n")?;

    // Fail a real checkout after preflight, then retry the same HTTP request.
    // Keep the fixture filter outside the files participating in the rollback.
    let attrs = wt_path.join(run_git(&wt_path, &["rev-parse", "--git-path", "info/attributes"]));
    std::fs::create_dir_all(attrs.parent().unwrap())?;
    std::fs::write(&attrs, "notes.txt filter=checkpoint-test\n")?;
    run_git(&wt_path, &["config", "filter.checkpoint-test.required", "true"]);
    run_git(&wt_path, &["config", "filter.checkpoint-test.clean", "cat"]);
    run_git(&wt_path, &["config", "filter.checkpoint-test.smudge",
        r#"input=$(cat); case "$input" in alpha*) exit 1;; esac; printf '%s\n' "$input""#]);
    let index_before = run_git(&wt_path, &["write-tree"]);
    let failure = client
        .post(&format!("{}/api/threads/{thread_id}/checkpoints/{run_id}/rollback", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?;
    let status = failure.status();
    let body = failure.text();
    assert_eq!(status, 409, "{body}");
    assert!(body.contains("pre-rollback state"), "{body}");
    assert_eq!(run_git(&wt_path, &["write-tree"]), index_before);
    assert_eq!(std::fs::read_to_string(wt_path.join("notes.txt"))?, "mutated after checkpoint\n");
    assert_eq!(std::fs::read_to_string(wt_path.join("extra.tmp"))?, "should vanish\n");
    std::fs::remove_file(attrs)?;
    run_git(&wt_path, &["config", "--remove-section", "filter.checkpoint-test"]);

    let rb_res: Value = client
        .post(&format!(
            "{}/api/threads/{thread_id}/checkpoints/{run_id}/rollback",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(rb_res["ok"], true);
    assert_eq!(
        std::fs::read_to_string(wt_path.join("notes.txt"))?,
        "alpha line\nneedle here\n"
    );
    assert!(!wt_path.join("extra.tmp").exists());

    // PTY create, list, WS attach/input/output/resize/detach, delete.
    let term: Value = client
        .post(&format!("{}/api/threads/{thread_id}/terminals", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({ "cols": 80, "rows": 24, "shell": "/bin/sh" }))
        .send()
        .await?
        .json()?;
    let term_id = term["id"].as_str().unwrap().to_owned();

    let terms: Value = client
        .get(&format!("{}/api/threads/{thread_id}/terminals", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert!(terms.as_array().unwrap().iter().any(|t| t["id"] == term_id));

    let observer_invite = {
        let mut db = srv.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("terminal-observer".into()),
            vec![cgear_contracts::AuthScope::TerminalRead],
            RuntimeMode::ApprovalRequired,
            600,
        )?
    };
    let paired: Value = client
        .post(&format!("{}/api/pairing/exchange", srv.base_url))
        .json(&json!({"code": observer_invite.code, "deviceLabel": "observer"}))
        .send().await?.error_for_status()?.json()?;
    let observer_token = paired["accessToken"].as_str().unwrap();
    let terminals_url = format!("{}/api/threads/{thread_id}/terminals", srv.base_url);
    assert_eq!(client.get(&terminals_url).bearer_auth(observer_token).send().await?.status(), 200);
    assert_eq!(client.post(&terminals_url).bearer_auth(observer_token)
        .json(&json!({"cols":80, "rows":24})).send().await?.status(), 403);
    assert_eq!(client.delete(&format!("{terminals_url}/{term_id}?sessionGeneration={term_id}"))
        .bearer_auth(observer_token).send().await?.status(), 403);
    let mut observer = connect_ws(&srv.ws_url, observer_token).await?;
    for (frame, code) in [
        (json!({"type":"terminalAttach","threadId":thread_id,"terminalId":term_id}), "forbidden"),
        (json!({"type":"terminalResize","sessionGeneration":term_id,"terminalId":term_id,"cols":90,"rows":30}), "forbidden"),
        (json!({"type":"terminalInput","sessionGeneration":term_id,"terminalId":term_id,"data":"ignored"}), "forbidden"),
        (json!({"type":"terminalObserve","threadId":"other","terminalId":term_id}), "terminal_not_found"),
    ] {
        observer.send(WsMessage::Text(frame.to_string().into())).await?;
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let Some(Ok(WsMessage::Text(raw))) = observer.next().await else { panic!("observer closed") };
                if let WsServerFrame::Error { error, .. } = serde_json::from_str(&raw).unwrap() {
                    assert_eq!(error.code, code);
                    break;
                }
            }
        }).await?;
    }
    drop(observer);

    let mut ws = connect_ws(&srv.ws_url, &srv.admin_token).await?;
    ws.send(WsMessage::Text(
        serde_json::to_string(&WsClientFrame::TerminalAttach {
            session_generation: None,
            after_sequence: None,
            max_history_bytes: None,
            thread_id: tid.clone(),
            terminal_id: cgear_contracts::TerminalId::new(term_id.clone()),
        })?
        .into(),
    ))
    .await?;
    ws.send(WsMessage::Text(
        serde_json::to_string(&WsClientFrame::TerminalResize {
            session_generation: term_id.clone(),
            terminal_id: cgear_contracts::TerminalId::new(term_id.clone()),
            cols: 100,
            rows: 30,
        })?
        .into(),
    ))
    .await?;
    ws.send(WsMessage::Text(
        serde_json::to_string(&WsClientFrame::TerminalInput {
            session_generation: term_id.clone(),
            terminal_id: cgear_contracts::TerminalId::new(term_id.clone()),
            data: "printf 'CGEAR_PTY_MARKER_%s\\n' OK\n".to_owned(),
        })?
        .into(),
    ))
    .await?;

    let mut collected = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && !collected.contains("CGEAR_PTY_MARKER_OK") {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if let Ok(Some(Ok(WsMessage::Text(text)))) =
            tokio::time::timeout(remaining, ws.next()).await
            && let Ok(WsServerFrame::TerminalOutput { data, .. }) =
                serde_json::from_str::<WsServerFrame>(text.as_str())
        {
            collected.push_str(&data);
        }
    }
    assert!(
        collected.contains("CGEAR_PTY_MARKER_OK"),
        "expected PTY marker in output, got: {collected:?}"
    );

    // Detach does not kill the PTY.
    ws.send(WsMessage::Text(
        serde_json::to_string(&WsClientFrame::TerminalDetach {
            terminal_id: cgear_contracts::TerminalId::new(term_id.clone()),
        })?
        .into(),
    ))
    .await?;
    let terms_after_detach: Value = client
        .get(&format!("{}/api/threads/{thread_id}/terminals", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert!(
        terms_after_detach
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == term_id && t["running"] == true)
    );

    // Complete the shell after detaching. A new socket must receive only
    // missing bytes, then the stored exit status, even if the process exited.
    ws.send(WsMessage::Text(serde_json::to_string(&WsClientFrame::TerminalInput {
        session_generation: term_id.clone(),
        terminal_id: cgear_contracts::TerminalId::new(term_id.clone()),
        data: "printf 'RESULT:%s\\n' 73; exit 7\n".into(),
    })?.into())).await?;
    let mut cursor = collected.len() as u64;
    for fresh in [false, true] {
        let mut reader = connect_ws(&srv.ws_url, observer_token).await?;
        reader.send(WsMessage::Text(serde_json::to_string(&WsClientFrame::TerminalObserve {
            thread_id: tid.clone(),
            terminal_id: cgear_contracts::TerminalId::new(term_id.clone()),
            session_generation: Some(if fresh { "another".into() } else { term_id.clone() }),
            after_sequence: Some(cursor),
            max_history_bytes: Some(if fresh { 8 } else { 4096 }),
        })?.into())).await?;
        let mut output = String::new();
        let mut replaced = false;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let Some(Ok(WsMessage::Text(raw))) = reader.next().await else { panic!("stream ended early") };
                match serde_json::from_str::<WsServerFrame>(&raw).unwrap() {
                    WsServerFrame::TerminalOutput { sequence, session_generation, data, replace, .. } => {
                        assert_eq!(session_generation, term_id);
                        if replace { replaced = true; } else { assert_eq!(cursor + data.len() as u64, sequence); }
                        cursor = sequence;
                        output.push_str(&data);
                    }
                    WsServerFrame::TerminalExit { exit_code, .. } => {
                        assert_eq!(exit_code, Some(7));
                        break;
                    }
                    _ => {}
                }
            }
        }).await?;
        assert_eq!(replaced, fresh);
        if fresh {
            assert!(output.len() <= 8);
        } else {
            assert!(output.contains("RESULT:73"));
            assert!(!output.contains("CGEAR_PTY_MARKER_OK"));
        }
    }

    // An exited session is still observable. Clearing it must replace output
    // for live observers and invalidate even a stale cursor at byte zero.
    let clear_url = format!("{terminals_url}/{term_id}/clear?sessionGeneration={term_id}");
    assert_eq!(client.post(&clear_url).bearer_auth(observer_token).send().await?.status(), 403);
    assert_eq!(client.post(&clear_url.replace(&thread_id, "other"))
        .bearer_auth(&srv.admin_token).send().await?.status(), 404);
    let mut watcher = connect_ws(&srv.ws_url, observer_token).await?;
    let mut cleared_generation = String::new();
    let observe = json!({"type":"terminalObserve","threadId":thread_id,"terminalId":term_id,
        "sessionGeneration":term_id,"afterSequence":0});
    watcher.send(WsMessage::Text(observe.to_string().into())).await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        for phase in 0..3 {
            if phase == 1 {
                assert_eq!(client.post(&clear_url).bearer_auth(&srv.admin_token)
                    .send().await.unwrap().status(), 200);
            } else if phase == 2 {
                watcher.send(WsMessage::Text(observe.to_string().into())).await.unwrap();
            }
            let mut seen = false;
            loop {
                let Some(Ok(WsMessage::Text(raw))) = watcher.next().await else { panic!("observer closed") };
                match serde_json::from_str::<WsServerFrame>(&raw).unwrap() {
                    WsServerFrame::TerminalOutput { session_generation, data, replace, sequence, .. } => {
                        if phase == 0 {
                            assert!(data.contains("RESULT:73"));
                        } else {
                            assert!(replace && data.is_empty());
                            assert_eq!(sequence, 0);
                            assert_ne!(session_generation, term_id);
                            cleared_generation = session_generation;
                        }
                        seen = true;
                    }
                    WsServerFrame::TerminalExit { exit_code, .. } => {
                        assert!(seen);
                        assert_eq!(exit_code, Some(7));
                        break;
                    }
                    _ => {}
                }
            }
        }
    }).await?;

    let restart_url = format!("{terminals_url}/{term_id}/restart?sessionGeneration={cleared_generation}");
    assert_eq!(client.post(&restart_url).bearer_auth(observer_token).send().await?.status(), 403);
    let restart = || client.post(&restart_url).bearer_auth(&srv.admin_token).send();
    let (first, second) = tokio::join!(restart(), restart());
    let (first, second) = (first?, second?);
    assert_ne!(first.is_success(), second.is_success());
    let success = if first.is_success() { first } else { second };
    let info: Value = success.json()?;
    assert_eq!(info["id"], term_id);
    assert_eq!(info["running"], true);
    let generation = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let Some(Ok(WsMessage::Text(raw))) = watcher.next().await else { panic!("observer closed") };
            if let WsServerFrame::TerminalOutput { session_generation, replace, data, .. } =
                serde_json::from_str::<WsServerFrame>(&raw).unwrap() {
                assert!(replace && !data.contains("RESULT:73"));
                assert_ne!(session_generation, cleared_generation);
                break session_generation;
            }
        }
    }).await?;
    assert!(!client.post(&restart_url.replace(&cleared_generation, &generation))
        .bearer_auth(&srv.admin_token).send().await?.is_success());

    let del_res: Value = client
        .delete(&format!(
            "{}/api/threads/{thread_id}/terminals/{term_id}?sessionGeneration={generation}",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(del_res["ok"], true);
    Ok(())
}

#[tokio::test]
async fn peer_link_fencing_relay_delegation_and_handoff() -> Result<()> {
    let tmp = TempDir::new("cgear-peer-test");
    let repo_a = tmp.path().join("repo-a");
    let repo_b = tmp.path().join("repo-b");
    init_git_repo(&repo_a);
    clone_repo_from(&repo_a, &repo_b);

    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("host-b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    let project_a = create_project(&client, &srv_a, &repo_a, "App-A").await?;
    let project_b = create_project(&client, &srv_b, &repo_b, "App-B").await?;

    // 1. Peer pairing: B issues invite, A pairs via POST /api/peer-links/pair.
    let invite_b = {
        let mut db = srv_b.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("host-a-link".to_owned()),
            default_scopes(),
            RuntimeMode::AutoAcceptEdits,
            600,
        )?
    };
    let b_addr: std::net::SocketAddr = srv_b.state.listen_addr.parse()?;
    let pair_resp: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": b_addr.port(),
            "useTls": false,
            "code": invite_b.code,
            "label": "Host-B Link",
            "maxRuntimeMode": "auto-accept-edits"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_id_a_to_b = pair_resp["id"].as_str().unwrap().to_owned();
    assert_eq!(pair_resp["peerEnvironmentId"], srv_b.env_id);
    assert!(pair_resp.get("peerAccessToken").is_none());

    // GET /api/peer-links must never expose raw token.
    let links: Value = client
        .get(&format!("{}/api/peer-links", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(links.as_array().unwrap().len(), 1);
    assert!(links[0].get("peerAccessToken").is_none());

    // 2. Inbound fenced linkOrigin enforcement on Host B.
    let partial_status = client
        .post(&format!("{}/api/rpc/dispatch", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .header("X-CGEAR-Source-Env", &srv_a.env_id)
        .json(&OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::generate(),
            title: "ShouldFail".to_owned(),
            workspace_root: repo_b.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .send()
        .await?
        .status();
    assert_eq!(partial_status, 400);

    let fenced_proj_receipt: Value = client
        .post(&format!("{}/api/rpc/dispatch", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .header("X-CGEAR-Mode-Limit", "auto-accept-edits")
        .header("X-CGEAR-Source-Env", &srv_a.env_id)
        .header("X-CGEAR-Peer-Link-Id", &link_id_a_to_b)
        .json(&OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::generate(),
            title: "Forbidden".to_owned(),
            workspace_root: repo_b.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .send()
        .await?
        .json()?;
    assert_eq!(fenced_proj_receipt["status"], "rejected");

    // 3. Cross-machine /mcp delegate_task (with idempotency, task_status, task_cancel, and no fallback).
    let (parent_thread_id, _) =
        create_worktree_thread(&client, &srv_a, &project_a, "Parent").await?;
    let parent_run_id = RunId::generate();
    let send_parent: Value = client
        .post(&format!("{}/api/rpc/dispatch", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: ThreadId::new(parent_thread_id.clone()),
            run_id: parent_run_id.clone(),
            text: "delegate work".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .send()
        .await?
        .json()?;
    assert_eq!(send_parent["status"], "accepted");

    use cgear_core::McpSessionFactory as _;
    let mcp_env = srv_a
        .state
        .mcp_registry
        .prepare_run(&ThreadId::new(parent_thread_id.clone()), &parent_run_id)
        .await?;
    let mcp_token = mcp_env.env["CGEAR_MCP_BEARER_TOKEN"].clone();

    // Unknown environmentId fails cleanly without falling back to local execution.
    let bad_env_res = mcp_call(
        &client,
        &srv_a.base_url,
        &mcp_token,
        "delegate_task",
        json!({
            "task": "nope",
            "environmentId": "env_does_not_exist"
        }),
    )
    .await?;
    assert_eq!(bad_env_res["isError"], true);

    let delegated = mcp_call(
        &client,
        &srv_a.base_url,
        &mcp_token,
        "delegate_task",
        json!({
            "task": "run on host B",
            "title": "Remote Child",
            "environmentId": srv_b.env_id,
            "projectId": project_b,
            "clientRequestId": "req-remote-1",
            "runtimeMode": "full-access"
        }),
    )
    .await?;
    assert_eq!(delegated["isError"], false, "delegated: {delegated}");
    let sc = &delegated["structuredContent"];
    let remote_task_id = sc["taskId"].as_str().unwrap().to_owned();
    let remote_thread_id = sc["childThreadId"].as_str().unwrap().to_owned();
    assert_eq!(sc["targetEnvironmentId"], srv_b.env_id);
    assert_eq!(sc["remote"], true);

    // Idempotent retry returns the same taskId / childThreadId.
    let delegated_dup = mcp_call(
        &client,
        &srv_a.base_url,
        &mcp_token,
        "delegate_task",
        json!({
            "task": "run on host B",
            "environmentId": srv_b.env_id,
            "clientRequestId": "req-remote-1"
        }),
    )
    .await?;
    assert_eq!(
        delegated_dup["structuredContent"]["taskId"],
        remote_task_id
    );

    // Verify Host B stamped the remote thread with narrowed mode and fenced linkOrigin.
    let b_detail: Value = client
        .get(&format!("{}/api/threads/{remote_thread_id}", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(b_detail["thread"]["runtimeMode"], "auto-accept-edits");
    assert_eq!(b_detail["thread"]["linkOrigin"]["fenced"], true);
    assert_eq!(
        b_detail["thread"]["linkOrigin"]["sourceEnvironmentId"],
        srv_a.env_id
    );

    // 4. PeerThreadRelay: client on A subscribes to B's remote thread through A.
    let mut relay_ws = connect_ws(&srv_a.ws_url, &srv_a.admin_token).await?;
    relay_ws
        .send(WsMessage::Text(
            serde_json::to_string(&WsClientFrame::SubscribePeerThread {
                link_id: cgear_contracts::PeerLinkId::new(link_id_a_to_b.clone()),
                remote_thread_id: ThreadId::new(remote_thread_id.clone()),
                after_seq: None,
            })?
            .into(),
        ))
        .await?;

    let mut saw_peer_event = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if let Ok(Some(Ok(WsMessage::Text(text)))) =
            tokio::time::timeout(remaining, relay_ws.next()).await
            && let Ok(WsServerFrame::PeerThreadEvent {
                link_id,
                remote_thread_id: rt,
                ..
            }) = serde_json::from_str::<WsServerFrame>(text.as_str())
            && link_id.as_str() == link_id_a_to_b
            && rt.as_str() == remote_thread_id
        {
            saw_peer_event = true;
            break;
        }
    }
    assert!(saw_peer_event, "expected PeerThreadEvent relayed from Host B");
    relay_ws
        .send(WsMessage::Text(
            serde_json::to_string(&WsClientFrame::UnsubscribePeerThread {
                link_id: cgear_contracts::PeerLinkId::new(link_id_a_to_b.clone()),
                remote_thread_id: ThreadId::new(remote_thread_id.clone()),
            })?
            .into(),
        ))
        .await?;

    // The remote server reports a missing thread. Its error must stay scoped to
    // the link, with a subsequent host ping still working on this same socket.
    let missing = ThreadId::generate();
    relay_ws.send(WsMessage::Text(serde_json::to_string(
        &WsClientFrame::SubscribePeerThread {
            link_id: cgear_contracts::PeerLinkId::new(link_id_a_to_b.clone()),
            remote_thread_id: missing.clone(),
            after_seq: None,
        },
    )?.into())).await?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let next = tokio::time::timeout_at(deadline, relay_ws.next()).await?;
        let Some(Ok(WsMessage::Text(text))) = next else { panic!("expected relay error") };
        if let WsServerFrame::Error { error, .. } = serde_json::from_str(&text)? {
            assert_eq!(error.code, "peer_relay_error");
            let details = error.details.unwrap();
            assert_eq!(details["linkId"], link_id_a_to_b);
            assert_eq!(details["remoteThreadId"], missing.as_str());
            assert_eq!(details["remoteCode"], "thread_not_found");
            break;
        }
    }
    relay_ws.send(WsMessage::Text(serde_json::to_string(
        &WsClientFrame::Ping { ts: 2101 },
    )?.into())).await?;
    let next = tokio::time::timeout_at(deadline, relay_ws.next()).await?;
    let Some(Ok(WsMessage::Text(text))) = next else { panic!("expected host pong") };
    assert!(matches!(serde_json::from_str(&text)?, WsServerFrame::Pong { ts: 2101 }));

    // Check task_status and task_cancel for remote delegation.
    let status_res = mcp_call(
        &client,
        &srv_a.base_url,
        &mcp_token,
        "task_status",
        json!({ "taskId": remote_task_id }),
    )
    .await?;
    assert_eq!(status_res["isError"], false, "status_res: {status_res}");
    assert_eq!(
        status_res["structuredContent"]["childThreadId"],
        remote_thread_id
    );

    let cancel_res = mcp_call(
        &client,
        &srv_a.base_url,
        &mcp_token,
        "task_cancel",
        json!({ "taskId": remote_task_id, "reason": "done" }),
    )
    .await?;
    assert_eq!(cancel_res["isError"], false, "cancel_res: {cancel_res}");
    assert_eq!(cancel_res["structuredContent"]["cancelled"], true);

    // A plain task folder has no root HEAD, but still supports conversation transfer.
    let container = tmp.path().join("container");
    init_git_repo(&container.join("api"));
    let project = create_project(&client, &srv_a, &container, "Container").await?;
    let task = ThreadId::generate();
    let created: Value = client.post(&format!("{}/api/rpc/dispatch", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "type":"threadCreate", "commandId":CommandId::generate(), "threadId":task,
            "projectId":project, "title":"Task", "workspaceMode":"worktree","worktreeRepositories":["api"],
            "modelSelection":{"instanceId":"pi","model":"inherit","options":[]},
            "runtimeMode":"full-access","interactionMode":"default","createdBy":"user","creationSource":"client"
        })).send().await?.error_for_status()?.json()?;
    assert_eq!(created["status"], "accepted", "{created}");
    let url = format!("{}/api/threads/{task}/handoff", srv_a.base_url);
    let mut request = json!({"linkId":link_id_a_to_b, "targetProjectId":project_b});
    let preview: Value = client
        .post(&format!("{url}/preview"))
        .bearer_auth(&srv_a.admin_token)
        .json(&request)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(preview.get("source"), Some(&Value::Null));
    assert_eq!(preview["targetEnvironmentId"], srv_b.env_id);
    request["mode"] = json!("conversation-only");
    let sent: Value = client
        .post(&format!("{url}/start"))
        .bearer_auth(&srv_a.admin_token)
        .json(&request)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(sent["status"], "released");
    let received: Value = client
        .get(&format!("{}/api/threads/{task}", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(received["thread"]["id"], json!(task));
    assert!(received["thread"]["workspace"].is_null());

    // 5. ThreadHandoff with-workspace: unpushed commit + dirty edit + untracked file A -> B -> A.
    let (handoff_thread_id, wt_a_root) =
        create_worktree_thread(&client, &srv_a, &project_a, "Portable Thread").await?;
    let wt_a_path = PathBuf::from(&wt_a_root);

    std::fs::write(wt_a_path.join("committed.txt"), "unpushed commit body\n")?;
    run_git(&wt_a_path, &["add", "committed.txt"]);
    run_git(&wt_a_path, &["commit", "-m", "unpushed feature"]);
    std::fs::write(wt_a_path.join("README.md"), "hello world\ndirty from A\n")?;
    std::fs::write(wt_a_path.join("scratch.txt"), "untracked from A\n")?;

    let preview: Value = client
        .post(&format!(
            "{}/api/threads/{handoff_thread_id}/handoff/preview",
            srv_a.base_url
        ))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_id_a_to_b,
            "targetProjectId": project_b
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(preview["targetEnvironmentId"], srv_b.env_id);
    assert!(preview["source"]["unpushedCommits"].as_u64().unwrap() >= 1);
    assert!(
        preview["targetProjects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == project_b)
    );

    let start_handoff: Value = client
        .post(&format!(
            "{}/api/threads/{handoff_thread_id}/handoff/start",
            srv_a.base_url
        ))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_id_a_to_b,
            "targetProjectId": project_b,
            "mode": "with-workspace"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(start_handoff["status"], "released");

    // Source A is now read-only (rejects new turns).
    let blocked_send: Value = client
        .post(&format!("{}/api/rpc/dispatch", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: ThreadId::new(handoff_thread_id.clone()),
            run_id: RunId::generate(),
            text: "should be rejected".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .send()
        .await?
        .json()?;
    assert_eq!(blocked_send["status"], "rejected");

    // Target B adopted in approval-required with the commit, dirty edit, and untracked file.
    let b_handoff_detail: Value = client
        .get(&format!("{}/api/threads/{handoff_thread_id}", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(b_handoff_detail["thread"]["runtimeMode"], "approval-required");
    assert_eq!(b_handoff_detail["thread"]["handoff"]["status"], "adopted");
    let wt_b_root = b_handoff_detail["thread"]["workspace"]["rootPath"]
        .as_str()
        .unwrap();
    let wt_b_path = PathBuf::from(wt_b_root);
    assert_eq!(
        std::fs::read_to_string(wt_b_path.join("committed.txt"))?,
        "unpushed commit body\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_b_path.join("README.md"))?,
        "hello world\ndirty from A\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_b_path.join("scratch.txt"))?,
        "untracked from A\n"
    );

    // Duplicate receive is idempotent.
    let dup_payload = HandoffTransferPayload {
        handoff_id: cgear_contracts::HandoffId::new(
            start_handoff["id"].as_str().unwrap().to_owned(),
        ),
        thread: serde_json::from_value(b_handoff_detail["thread"].clone())?,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(ProjectId::new(project_b.clone())),
    };
    let dup_resp: Value = client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .json(&dup_payload)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(dup_resp["id"], start_handoff["id"]);
    assert_eq!(dup_resp["status"], "adopted");

    // Pair B -> A and hand the thread back to A, resuming A's original worktree.
    let invite_a = {
        let mut db = srv_a.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("host-b-link".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )?
    };
    let a_addr: std::net::SocketAddr = srv_a.state.listen_addr.parse()?;
    let link_b_to_a: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": a_addr.port(),
            "useTls": false,
            "code": invite_a.code,
            "label": "Host-A Link"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_id_b_to_a = link_b_to_a["id"].as_str().unwrap().to_owned();

    // A limited link cannot be forwarded without local consent.
    let base = format!("{}/api/threads/{handoff_thread_id}/handoff", srv_b.base_url);
    let refused = client.post(&format!("{base}/start"))
        .bearer_auth(&srv_b.admin_token)
        .json(&json!({
            "linkId": link_id_b_to_a,
            "targetProjectId": project_a,
            "mode": "conversation-only"
        }))
        .send().await?;
    assert_eq!(refused.status(), 403);
    assert_eq!(refused.json::<Value>()?["code"], "handoff_origin_fenced");
    let origin = &b_handoff_detail["thread"]["linkOrigin"];
    assert_eq!(origin["fenced"], true);
    let adopt_url = format!("{base}/adopt");
    let body = json!({"linkId": origin["linkId"]});
    let restricted = client.post(&adopt_url)
        .bearer_auth(&srv_b.admin_token)
        .header("x-cgear-mode-limit", "auto-accept-edits")
        .json(&body).send().await?;
    assert_eq!(restricted.status(), 403);
    let stale = client.post(&adopt_url)
        .bearer_auth(&srv_b.admin_token)
        .json(&json!({"linkId":"stale"})).send().await?;
    assert_eq!(stale.status(), 409);
    let mut previous = None;
    for _ in 0..2 {
        let adopted: Value = client.post(&adopt_url)
            .bearer_auth(&srv_b.admin_token)
            .json(&body).send().await?.error_for_status()?.json()?;
        assert_eq!(adopted["linkOrigin"]["fenced"], false);
        assert_eq!(adopted["linkOrigin"]["linkId"], origin["linkId"]);
        assert_eq!(adopted["runtimeMode"], "approval-required");
        if let Some(first) = previous {
            assert_eq!(first, adopted);
        }
        previous = Some(adopted);
    }

    let handback: Value = client
        .post(&format!(
            "{}/api/threads/{handoff_thread_id}/handoff/start",
            srv_b.base_url
        ))
        .bearer_auth(&srv_b.admin_token)
        .json(&json!({
            "linkId": link_id_b_to_a,
            "targetProjectId": project_a,
            "mode": "conversation-only"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(handback["status"], "released");

    let a_resumed: Value = client
        .get(&format!("{}/api/threads/{handoff_thread_id}", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(a_resumed["thread"]["handoff"]["status"], "adopted");
    assert_eq!(a_resumed["thread"]["workspace"]["rootPath"], wt_a_root);

    // Revoking peer link removes it from active list.
    let revoke_res: Value = client
        .delete(&format!(
            "{}/api/peer-links/{link_id_a_to_b}",
            srv_a.base_url
        ))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(revoke_res["ok"], true);
    let links_after: Value = client
        .get(&format!("{}/api/peer-links", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .json()?;
    assert!(links_after.as_array().unwrap().is_empty());

    // Sanity check: confirm unused helper doesn't warn by checking Handoff enums.
    let _ = (ThreadHandoffMode::WithWorkspace, ThreadHandoffStatus::Adopted);
    if srv_a.env_id.is_empty() || srv_b.env_id.is_empty() {
        bail!("environment ids missing");
    }
    Ok(())
}

#[tokio::test]
async fn worktree_project_base_before_first_thread() -> Result<()> {
    let tmp = TempDir::new("worktree-base");
    let repo = tmp.path().join("repo");
    let base = init_git_repo(&repo);
    run_git(&repo, &["branch", "release/base"]);
    run_git(&repo, &["commit", "--allow-empty", "-m", "advance main"]);
    run_git(&repo, &["tag", "release/base"]);
    let head = run_git(&repo, &["rev-parse", "HEAD"]);
    let srv = spawn_test_server(&tmp.path().join("server"), "Worktree").await?;
    let client = PeerHttpClient::default();
    let id = create_project(&client, &srv, &repo, "Demo").await?;
    let refs: Value = client
        .get(&format!(
            "{}/api/projects/{id}/vcs/branches?query=release&limit=1",
            srv.base_url
        ))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .json()?;
    assert_eq!(refs["branches"][0]["name"], "release/base", "{refs}");
    let release = Some("refs/heads/release/base");
    for (mode, name, new_branch, accepted) in [
        ("shared", Some("refs/heads/main"), None, false),
        ("shared", None, Some("topic/fail"), false),
        ("worktree", Some("refs/heads/main~1"), None, false),
        ("worktree", Some("refs/heads/missing"), None, false),
        ("worktree", release, Some("release/base"), false),
        ("worktree", release, Some("-"), false),
        ("worktree", release, Some("refs/heads/evil"), false),
        ("worktree", release, Some("@{-1}"), false),
        ("worktree", release, Some("bad name"), false),
        ("worktree", release, Some("topic.lock"), false),
        ("worktree", release, Some(""), false),
        ("worktree", release, Some("feature/命名"), true),
        ("worktree", release, None, true),
    ] {
        let tid = ThreadId::generate();
        let receipt: Value = client.post(&format!("{}/api/rpc/dispatch", srv.base_url))
            .bearer_auth(&srv.admin_token)
            .json(&json!({
                "type": "threadCreate", "commandId": CommandId::generate(), "threadId": tid,
                "projectId": id, "title": "Base", "workspaceMode": mode, "worktreeBaseRef": name,
                "worktreeBranch": new_branch.map(|name| json!({"kind":"new","name":name})),
                "modelSelection": {"instanceId":"pi", "model":"inherit", "options":[]},
                "runtimeMode":"full-access","interactionMode":"default","createdBy":"user","creationSource":"client"
            }))
            .send().await?.json()?;
        if !accepted {
            assert_eq!(receipt["status"], "rejected", "{receipt}");
            assert_eq!(run_git(&repo, &["worktree", "list"]).lines().count(), 1);
            continue;
        }
        assert_eq!(receipt["status"], "accepted", "{receipt}");
        let detail: Value = client
            .get(&format!("{}/api/threads/{tid}", srv.base_url))
            .bearer_auth(&srv.admin_token)
            .send()
            .await?
            .json()?;
        let root = Path::new(detail["thread"]["workspace"]["rootPath"].as_str().unwrap());
        if let Some(branch) = new_branch {
            assert_eq!(detail["thread"]["workspace"]["branch"], branch);
            assert_eq!(run_git(root, &["symbolic-ref", "--short", "HEAD"]), branch);
        }
        assert_eq!(run_git(root, &["rev-parse", "HEAD"]), base);
        assert_eq!(run_git(&repo, &["rev-parse", "HEAD"]), head);
    }
    // Never fall back to creating a new branch when an explicit checkout is stale or busy.
    assert_eq!(refs["branches"][0]["headSha"], base);
    run_git(&repo, &["branch", "topic/attach", &base]);
    let before = run_git(&repo, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]);
    let mut count = run_git(&repo, &["worktree", "list"]).lines().count();
    for (mode, sha, base_ref, repositories, accepted) in [
        ("shared", &base, None, vec![], false),
        ("worktree", &head, None, vec![], false),
        ("worktree", &base, release, vec![], false),
        ("worktree", &base, None, vec!["api"], false),
        ("worktree", &base, None, vec![], true),
        ("worktree", &base, None, vec![], false),
    ] {
        let tid = ThreadId::generate();
        let cmd = json!({
            "type": "threadCreate", "commandId": CommandId::generate(), "threadId": tid,
            "projectId": id, "title": "Existing", "workspaceMode": mode,
            "worktreeBaseRef": base_ref, "worktreeRepositories": repositories,
            "worktreeBranch": {"kind":"existing","name":"topic/attach","headSha":sha},
            "modelSelection": {"instanceId":"pi", "model":"inherit", "options":[]},
            "runtimeMode":"full-access","interactionMode":"default","createdBy":"user","creationSource":"client"
        });
        for _ in 0..2 {
            let receipt: Value = client.post(&format!("{}/api/rpc/dispatch", srv.base_url))
                .bearer_auth(&srv.admin_token).json(&cmd).send().await?.json()?;
            assert_eq!(receipt["status"], if accepted { "accepted" } else { "rejected" }, "{receipt}");
        }
        if accepted {
            count += 1;
            let detail: Value = client.get(&format!("{}/api/threads/{tid}", srv.base_url))
                .bearer_auth(&srv.admin_token).send().await?.json()?;
            let workspace = &detail["thread"]["workspace"];
            assert_eq!(workspace["branch"], "topic/attach");
            assert_eq!(workspace["baseCommit"], base);
            let attached = Path::new(workspace["rootPath"].as_str().unwrap());
            assert_eq!(run_git(attached, &["symbolic-ref", "HEAD"]), "refs/heads/topic/attach");
        }
        assert_eq!(run_git(&repo, &["worktree", "list"]).lines().count(), count);
        assert_eq!(run_git(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(run_git(&repo, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]), before);
    }
    Ok(())
}

#[tokio::test]
async fn project_folder_discovery_is_scoped_and_read_only() -> Result<()> {
    let tmp = TempDir::new("project-folders");
    let root = tmp.path().join("project");
    for dir in ["packages/api", "vendor", "z", "node_modules/lib", "nested/deep/ignored", "deps/lib", ".docs"] {
        init_git_repo(&root.join(dir));
    }
    init_git_repo(&tmp.path().join("outside"));
    std::fs::create_dir_all(root.join("docs"))?;
    std::fs::write(root.join(".gitmodules"), "[submodule \"v\"]\n path = vendor\n")?;
    std::fs::write(root.join("mix.exs"), "")?;
    std::fs::write(root.join("a.code-workspace"), "invalid")?;
    std::fs::write(root.join("b.code-workspace"), r#"{
        // explicitly listed folders precede automatic candidates
        "folders":[{"path":"packages/api","name":"API // server"},
        {"path":"docs"}, {"path":"."}, {"path":"../outside"}, {"path":"missing"},
        {"path":"vendor"}, {"path":"packages/api"}, /* end */ ],
    }"#)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(tmp.path().join("outside"), root.join("outside-link"))?;
    let srv = spawn_test_server(&tmp.path().join("server"), "Folder discovery").await?;
    let client = PeerHttpClient::default();
    let id = create_project(&client, &srv, &root, "Demo").await?;
    let url = format!("{}/api/projects/{id}/folders/scan", srv.base_url);
    assert_eq!(client.get(&url).send().await?.status(), 401);
    let result: Value = client.get(&url).bearer_auth(&srv.admin_token).send().await?.json()?;
    assert_eq!(result["isGitRepository"], false, "{result}");
    assert!(result["codeWorkspaceFile"].as_str().unwrap().ends_with("b.code-workspace"));
    let folders = result["folders"].as_array().unwrap();
    assert_eq!(folders.iter().map(|v| v["name"].as_str().unwrap()).collect::<Vec<_>>(),
        ["API // server", "docs", ".docs", "z"]);
    assert_eq!(folders[0]["source"], "code-workspace");
    assert_eq!(folders[0]["isGitRepository"], true);
    assert_eq!(folders[1]["isGitRepository"], false);
    assert_eq!(folders[2]["source"], "child");
    assert!(!root.join(".git").exists());
    Ok(())
}

#[tokio::test]
async fn explicit_task_folder_isolated_replay_and_handoff_boundaries() -> Result<()> {
    let tmp = TempDir::new("task-folder");
    let server = tmp.path().join("server");
    let srv = spawn_test_server(&server, "Task folder").await?;
    let client = PeerHttpClient::default();
    for git_root in [false, true] {
        let project = tmp.path().join(if git_root { "repo" } else { "plain" });
        if git_root {
            init_git_repo(&project);
        }
        let a = project.join("packages/api");
        let b = project.join("web");
        let api_head = init_git_repo(&a);
        let web_head = init_git_repo(&b);
        std::fs::write(a.join("README.md"), "private local edit")?;
        let pid = create_project(&client, &srv, &project, "Demo").await?;
        for (mode, paths, accept) in [
            ("shared", json!(["web"]), false),
            ("worktree", json!(["../other"]), false),
            ("worktree", json!(["web", "web"]), false),
            ("worktree", json!(["packages/api", "web"]), true),
        ] {
            let tid = ThreadId::generate();
            let command = json!({
                "type": "threadCreate", "commandId": CommandId::generate(), "threadId": tid,
                "projectId": pid, "title": "Task", "workspaceMode": mode, "worktreeRepositories":paths,
                "worktreeBranch":{"kind":"new","name":"review/combined"},
                "modelSelection":{"instanceId":"pi", "model":"inherit","options":[]},
                "runtimeMode":"full-access","interactionMode":"default","createdBy":"user","creationSource":"client"
            });
            for _ in 0..2 {
                let receipt: Value = client
                    .post(&format!("{}/api/rpc/dispatch", srv.base_url))
                    .bearer_auth(&srv.admin_token)
                    .json(&command)
                    .send()
                    .await?
                    .json()?;
                assert_eq!(
                    receipt["status"],
                    if accept { "accepted" } else { "rejected" },
                    "{receipt}"
                );
            }
            if !accept {
                for path in [&a, &b] {
                    assert_eq!(run_git(path, &["worktree", "list"]).lines().count(), 1);
                }
                continue;
            }
            let detail: Value = client
                .get(&format!("{}/api/threads/{tid}", srv.base_url))
                .bearer_auth(&srv.admin_token)
                .send()
                .await?
                .json()?;
            let binding = &detail["thread"]["workspace"];
            assert_eq!(binding["repositories"], paths);
            let root = Path::new(binding["rootPath"].as_str().unwrap());
            assert!(root.starts_with(server.join("worktrees")));
            assert_eq!(binding["branch"], "review/combined");
            for repo in ["packages/api", "web"] {
                assert_eq!(run_git(&root.join(repo), &["symbolic-ref", "--short", "HEAD"]), "review/combined");
            }
            let url = format!("{}/api/threads/{tid}/task-folder/inspection", srv.base_url);
            assert_eq!(client.get(&url).send().await?.status(), 401);
            let inspect = || client.get(&url).bearer_auth(&srv.admin_token);
            let clean: Value = inspect().send().await?.json()?;
            assert_eq!(clean["blockers"], json!([]), "{clean}");
            assert_eq!(clean["checkouts"].as_array().unwrap().len(), if git_root { 3 } else { 2 });
            assert_eq!(clean["checkouts"][0], json!({"path":"packages/api","blockers":[]}));
            std::fs::write(root.join("web/private"), "keep")?;
            let dirty: Value = inspect().send().await?.json()?;
            assert_eq!(dirty["checkouts"][1]["blockers"], json!(["Local changes or extra files"]));
            assert_eq!(std::fs::read_to_string(root.join("web/private"))?, "keep");
            std::fs::remove_file(root.join("web/private"))?;
            assert_eq!(run_git(&root.join("web"), &["rev-parse", "HEAD"]), web_head);
            assert_eq!(
                run_git(&root.join("packages/api"), &["rev-parse", "HEAD"]),
                api_head
            );
            assert_eq!(
                std::fs::read_to_string(root.join("packages/api/README.md"))?,
                "hello world\n"
            );
            assert_eq!(
                std::fs::read_to_string(a.join("README.md"))?,
                "private local edit"
            );

            // Exercise checkpoint membership against actual linked worktrees, not
            // stand-alone repositories. The source checkouts must stay untouched.
            use cgear_workspace::checkpoint::{
                capture_checkpoint, check_rollback_safety, diff_thread_repositories,
                rollback_to_checkpoint,
            };
            let (before, _) = capture_checkpoint(root, &tid, &RunId::generate())?;
            let api = format!("{}/api/threads/{tid}", srv.base_url);
            for repo in ["packages/api", "web"] {
                let path = format!("{repo}/README.md");
                let file: Value = client
                    .get(&format!("{api}/files/read?path={path}"))
                    .bearer_auth(&srv.admin_token)
                    .send().await?.error_for_status()?.json()?;
                assert_eq!(file["content"], "hello world\n");
                let saved: Value = client
                    .post(&format!("{api}/files/write"))
                    .bearer_auth(&srv.admin_token)
                    .json(&json!({
                        "path": path, "content": format!("edited {repo}\n"),
                        "ifRevisions": [file["sha256"]]
                    }))
                    .send().await?.error_for_status()?.json()?;
                assert_eq!(saved["conflict"], false, "{saved}");
            }
            // Test both edited files from the task shell, independent of the host cwd.
            let shell: cgear_contracts::TerminalSessionInfo = client
                .post(&format!("{api}/terminals"))
                .bearer_auth(&srv.admin_token)
                .json(&json!({"cols":80,"rows":24,"shell":"/bin/sh"}))
                .send().await?.error_for_status()?.json()?;
            let manager = &srv.state.pty_manager;
            manager.write_input(&shell.id, shell.id.as_str(),
                "grep -Fxq 'edited packages/api' packages/api/README.md && grep -Fxq 'edited web' web/README.md; exit $?\r")?;
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let (session, _) = manager.attach(&shell.id, None, 1024)?;
                    if !session.running {
                        assert_eq!(session.exit_code, Some(0), "{}", session.data);
                        return Ok::<_, anyhow::Error>(());
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }).await??;
            manager.close_session(&shell.id, shell.id.as_str())?;
            let (after, _) = capture_checkpoint(root, &tid, &RunId::generate())?;
            let (_, truncated, diffs) =
                diff_thread_repositories(root, &tid, Some(&before), &after, &before, false)?;
            assert!(!truncated);
            assert_eq!(diffs.len(), 2);
            for repo in ["packages/api", "web"] {
                assert!(diffs.iter().any(
                    |d| d.relative_path == repo && d.diff.contains(&format!("+edited {repo}"))
                ));
            }
            // Removing the last member's ref must prevent even the first write.
            let web = root.join("web");
            let original = run_git(&web, &["rev-parse", &before]);
            run_git(&web, &["update-ref", "-d", &before, &original]);
            let blocked = check_rollback_safety(root, &before)?;
            assert!(!blocked.safe, "{blocked:?}");
            assert!(blocked.reason.as_deref().unwrap_or_default().contains("web"), "{blocked:?}");
            assert!(rollback_to_checkpoint(root, &before).is_err());
            for repo in ["packages/api", "web"] {
                assert_eq!(std::fs::read_to_string(root.join(repo).join("README.md"))?,
                    format!("edited {repo}\n"));
            }
            run_git(&web, &["update-ref", &before, &original]);
            let safety = check_rollback_safety(root, &before)?;
            assert!(safety.safe, "{safety:?}");
            rollback_to_checkpoint(root, &before)?;
            for repo in ["packages/api", "web"] {
                assert_eq!(
                    std::fs::read_to_string(root.join(repo).join("README.md"))?,
                    "hello world\n"
                );
            }
            assert_eq!(
                std::fs::read_to_string(a.join("README.md"))?,
                "private local edit"
            );
            assert_eq!(std::fs::read_to_string(b.join("README.md"))?, "hello world\n");
            for (source, head) in [(&a, &api_head), (&b, &web_head)] {
                assert_eq!(&run_git(source, &["rev-parse", "HEAD"]), head);
                assert_eq!(run_git(source, &["symbolic-ref", "--short", "HEAD"]), "main");
            }
            create_project(&client, &srv, &root.join("web"), "Nested owner").await?;
            let term: cgear_contracts::TerminalSessionInfo = client
                .post(&format!("{}/api/threads/{tid}/terminals", srv.base_url))
                .bearer_auth(&srv.admin_token)
                .json(&json!({"cols":80,"rows":24,"shell":"/bin/sh"}))
                .send().await?.json()?;
            let held: Value = inspect().send().await?.json()?;
            assert_eq!(held["blockers"], json!([
                "Another project or thread uses this folder", "Running terminal"
            ]));
            srv.state.pty_manager.close_session(&term.id, term.id.as_str())?;
            let error = srv
                .state
                .orchestrator
                .offer_handoff(
                    &tid,
                    ThreadHandoffMode::WithWorkspace,
                    cgear_contracts::EnvironmentId::new("remote"),
                    None,
                    None,
                )
                .await
                .unwrap_err();
            assert!(
                error.to_string().contains("multiple repositories"),
                "{error}"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn clean_peer_close_notifies_only_the_affected_subscription_once() -> Result<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let peer = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        let frame = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let sub: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(sub["afterSeq"], 43);
        assert_eq!(sub["threadId"], "remote");
        ws.close(None).await.unwrap();
    });
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let relay = cgear_server::peer::spawn_peer_thread_relay(
        format!("http://{addr}"),
        "test".into(),
        cgear_contracts::PeerLinkId::new("link"),
        ThreadId::new("remote"),
        Some(43),
        tx,
    );
    tokio::time::timeout(Duration::from_secs(5), relay).await??;
    peer.await?;
    let Some(cgear_server::http_ws::WsOutItem::Frame(frame)) = rx.recv().await else {
        bail!("client did not receive relay closure");
    };
    let WsServerFrame::Error { error, .. } = *frame else {
        bail!("expected scoped disconnect");
    };
    assert_eq!(error.code, "peer_disconnected");
    assert!(error.retryable);
    let details = error.details.unwrap();
    assert_eq!(details["linkId"], "link");
    assert_eq!(details["remoteThreadId"], "remote");
    assert!(rx.recv().await.is_none());
    Ok(())
}

#[tokio::test]
async fn peer_handshake_retry_distinguishes_denial_from_outage() -> Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    for (status, retryable) in [(401, false), (403, false), (429, true), (503, true)] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let peer = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0; 2048];
            let mut n = 0;
            while !buf[..n].ends_with(b"\r\n\r\n") {
                let read = stream.read(&mut buf[n..]).await.unwrap();
                assert_ne!(read, 0);
                n += read;
            }
            let reply = format!("HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            stream.write_all(reply.as_bytes()).await.unwrap();
        });
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let relay = cgear_server::peer::spawn_peer_thread_relay(
            format!("http://{addr}"),
            "fixture".into(),
            cgear_contracts::PeerLinkId::new("link"),
            ThreadId::new("remote"),
            None,
            tx,
        );
        tokio::time::timeout(Duration::from_secs(5), relay).await??;
        peer.await?;
        let Some(cgear_server::http_ws::WsOutItem::Frame(frame)) = rx.recv().await else {
            bail!("missing relay error");
        };
        let WsServerFrame::Error { error, .. } = *frame else {
            bail!("expected handshake error");
        };
        assert_eq!(error.code, "peer_unreachable");
        assert_eq!(error.retryable, retryable, "{status}");
        assert!(rx.recv().await.is_none());
    }
    Ok(())
}

#[tokio::test]
async fn concurrent_workspace_import_reuses_checkout_and_rejects_changed_target() -> Result<()> {
    let tmp = TempDir::new("handoff-replay");
    let client = PeerHttpClient::default();
    let source = spawn_test_server(&tmp.path().join("source"), "source").await?;
    let target = spawn_test_server(&tmp.path().join("target"), "target").await?;
    let repo = tmp.path().join("repo");
    let destination = tmp.path().join("dest");
    init_git_repo(&repo);
    clone_repo_from(&repo, &destination);
    let from = create_project(&client, &source, &repo, "source").await?;
    let to = create_project(&client, &target, &destination, "target").await?;
    let (tid, checkout) = create_worktree_thread(&client, &source, &from, "task").await?;
    let id = ThreadId::new(tid);
    let thread = source.state.orchestrator.get_thread_shell(&id)?.unwrap();
    std::fs::write(Path::new(&checkout).join("README.md"), "transported\n")?;
    let payload = HandoffTransferPayload {
        handoff_id: cgear_contracts::HandoffId::generate(),
        thread,
        transcript_items: vec![],
        portable_context: String::new(),
        workspace_bundle: Some(cgear_workspace::vcs::export_handoff_bundle(&checkout)?),
        target_project_id: Some(ProjectId::new(to)),
    };
    let post = |body: &HandoffTransferPayload| {
        client.post(&format!("{}/api/peer/handoff/receive", target.base_url))
            .bearer_auth(&target.admin_token).json(body).send()
    };
    let (a, b) = tokio::join!(post(&payload), post(&payload));
    let first: Value = a?.error_for_status()?.json()?;
    let second: Value = b?.error_for_status()?.json()?;
    assert_eq!(first, second);
    assert_eq!(first["status"], "adopted");
    let landed = target.state.orchestrator.get_thread_shell(&id)?.unwrap();
    let readme = Path::new(&landed.workspace.unwrap().root_path).join("README.md");
    assert_eq!(std::fs::read_to_string(&readme)?, "transported\n");
    std::fs::write(&readme, "edited after adoption\n")?;
    let mut wrong_project = payload.clone();
    wrong_project.target_project_id = Some(ProjectId::generate());
    assert_eq!(post(&wrong_project).await?.status(), 409);
    let mut wrong_thread = payload.clone();
    wrong_thread.thread.id = ThreadId::generate();
    assert_eq!(post(&wrong_thread).await?.status(), 409);
    assert_eq!(post(&payload).await?.status(), 200);
    assert_eq!(std::fs::read_to_string(readme)?, "edited after adoption\n");
    assert_eq!(run_git(&destination, &["worktree", "list"]).lines().count(), 2);
    assert_eq!(std::fs::read_to_string(destination.join("README.md"))?, "hello world\n");
    Ok(())
}

#[tokio::test]
async fn dual_loopback_workspace_handoff_and_failure_boundaries() -> Result<()> {
    let tmp = TempDir::new("dual-loopback-handoff");
    let origin = tmp.path().join("origin.git");
    run_git(
        tmp.path(),
        &["init", "--bare", "-q", "-b", "main", &origin.to_string_lossy()],
    );
    let repo_a = tmp.path().join("repo-a");
    let base_sha = init_git_repo(&repo_a);
    run_git(
        &repo_a,
        &["remote", "add", "origin", &origin.to_string_lossy()],
    );
    run_git(&repo_a, &["push", "-q", "-u", "origin", "main"]);
    let repo_b = tmp.path().join("repo-b");
    clone_repo_from(&origin, &repo_b);

    let invalid_target = tmp.path().join("not-a-git-repository");
    std::fs::create_dir_all(&invalid_target)?;
    std::fs::write(invalid_target.join("marker.txt"), "keep target marker\n")?;

    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let mut srv_b = spawn_test_server(&tmp.path().join("host-b"), "Host-B").await?;
    let client = PeerHttpClient::default();
    let project_a = create_project(&client, &srv_a, &repo_a, "App-A").await?;
    let project_b = create_project(&client, &srv_b, &repo_b, "App-B").await?;
    let invalid_project = create_project(&client, &srv_b, &invalid_target, "Invalid-B").await?;

    let invite_b = {
        let mut db = srv_b.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("host-a-link".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )?
    };
    let b_addr: std::net::SocketAddr = srv_b.state.listen_addr.parse()?;
    let pair: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": b_addr.port(),
            "useTls": false,
            "code": invite_b.code,
            "label": "Host-B Link",
            "maxRuntimeMode": "full-access"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_id = pair["id"].as_str().unwrap().to_owned();

    let (thread_id, wt_a_root) =
        create_worktree_thread(&client, &srv_a, &project_a, "Portable Workspace").await?;
    let wt_a = PathBuf::from(&wt_a_root);

    std::fs::write(wt_a.join("committed.txt"), "unpushed commit from A\n")?;
    run_git(&wt_a, &["add", "committed.txt"]);
    run_git(&wt_a, &["commit", "-q", "-m", "unpushed feature"]);
    let unpushed_sha = run_git(&wt_a, &["rev-parse", "HEAD"]);
    assert_ne!(unpushed_sha, base_sha);
    std::fs::write(
        wt_a.join("README.md"),
        "hello world\ntracked edit from A\n",
    )?;
    std::fs::write(wt_a.join("scratch.txt"), "untracked from A\n")?;
    let a_status = run_git(&wt_a, &["status", "--porcelain"]);
    assert!(
        a_status.lines().any(|line| line.trim() == "M README.md"),
        "{a_status}"
    );
    assert!(
        a_status.lines().any(|line| line.trim() == "?? scratch.txt"),
        "{a_status}"
    );

    let worktree_count = |repo: &Path| -> usize {
        run_git(repo, &["worktree", "list", "--porcelain"])
            .lines()
            .filter(|line| line.starts_with("worktree "))
            .count()
    };
    assert_eq!(worktree_count(&repo_a), 2);
    assert_eq!(worktree_count(&repo_b), 1);

    let preview: Value = client
        .post(&format!(
            "{}/api/threads/{thread_id}/handoff/preview",
            srv_a.base_url
        ))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_id,
            "targetProjectId": project_b
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(preview["source"]["unpushedCommits"], 1);
    let dirty_files = preview["source"]["dirtyFiles"].as_array().unwrap();
    assert!(dirty_files.iter().any(|path| path == "README.md"));
    assert!(dirty_files.iter().any(|path| path == "scratch.txt"));

    let start_url = format!(
        "{}/api/threads/{thread_id}/handoff/start",
        srv_a.base_url
    );

    // A deterministic target apply rejection (non-Git project) fails the move
    // on the source, unlocks it, and leaves no checkout or thread on the target.
    let failed = client
        .post(&start_url)
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_id,
            "targetProjectId": invalid_project,
            "mode": "with-workspace"
        }))
        .send()
        .await?;
    assert_eq!(failed.status(), 502);
    let failed_body: Value = failed.json()?;
    assert_eq!(failed_body["code"], "handoff_rejected_by_peer");
    assert_eq!(failed_body["retryable"], false);
    let a_after_failure: Value = client
        .get(&format!("{}/api/threads/{thread_id}", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(a_after_failure["thread"]["handoff"]["status"], "failed");
    let failed_handoff_id = a_after_failure["thread"]["handoff"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        a_after_failure["thread"]["handoff"]["error"]
            .as_str()
            .is_some_and(|message| message.contains("not a Git repository")),
        "{}",
        a_after_failure["thread"]["handoff"]
    );
    assert_eq!(
        std::fs::read_to_string(invalid_target.join("marker.txt"))?,
        "keep target marker\n"
    );
    assert_eq!(std::fs::read_dir(&invalid_target)?.count(), 1);
    let b_worktrees = tmp.path().join("host-b/worktrees");
    assert!(
        !b_worktrees.exists() || std::fs::read_dir(&b_worktrees)?.next().is_none(),
        "failed apply left a target worktree behind"
    );
    let missing_b_thread = client
        .get(&format!("{}/api/threads/{thread_id}", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?;
    assert_eq!(missing_b_thread.status(), 404);
    assert_eq!(
        std::fs::read_to_string(wt_a.join("committed.txt"))?,
        "unpushed commit from A\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_a.join("README.md"))?,
        "hello world\ntracked edit from A\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_a.join("scratch.txt"))?,
        "untracked from A\n"
    );
    assert_eq!(run_git(&wt_a, &["rev-parse", "HEAD"]), unpushed_sha);

    let source = format!("{}/api/threads/{thread_id}", srv_a.base_url);
    let attempt = |mode: &str| {
        client.post(&start_url).bearer_auth(&srv_a.admin_token)
            .json(&json!({"linkId": link_id, "targetProjectId": project_b, "mode": mode}))
            .send()
    };
    let terminals = format!("{source}/terminals");
    let term: Value = client.post(&terminals).bearer_auth(&srv_a.admin_token)
        .json(&json!({"cols":80,"rows":24,"shell":"/bin/sh"}))
        .send().await?.error_for_status()?.json()?;
    let busy = attempt("with-workspace").await?;
    assert_eq!(busy.status(), 409);
    assert_eq!(busy.json::<Value>()?["code"], "terminal_busy");
    client.delete(&format!("{terminals}/{0}?sessionGeneration={0}", term["id"].as_str().unwrap()))
        .bearer_auth(&srv_a.admin_token).send().await?.error_for_status()?;

    // Lose the connection, then receive a rejection. Neither proves the first delivery failed.
    let addr = srv_b.base_url.trim_start_matches("http://");
    srv_b.task.abort();
    let _ = (&mut srv_b.task).await;
    let mut pending_id = Value::Null;
    for offline in [true, false] {
        if !offline {
            let listener = TcpListener::bind(addr).await?;
            srv_b.task = tokio::spawn(async move {
                let reject = axum::Router::new().fallback(|| async { axum::http::StatusCode::FORBIDDEN });
                let _ = axum::serve(listener, reject).await;
            });
        }
        let interrupted = attempt("with-workspace").await?;
        assert_eq!(interrupted.status(), 502);
        let body: Value = interrupted.json()?;
        assert_eq!(body["code"], "handoff_transfer_failed");
        assert_eq!(body["retryable"], true);
        let detail: Value = client.get(&source).bearer_auth(&srv_a.admin_token)
            .send().await?.error_for_status()?.json()?;
        let record = &detail["thread"]["handoff"];
        assert_eq!(record["status"], "released");
        assert!(record["error"].is_string());
        if offline {
            pending_id = record["id"].clone();
        } else {
            assert_eq!(record["id"], pending_id);
            srv_b.task.abort();
            let _ = (&mut srv_b.task).await;
        }
        assert_eq!(attempt("conversation-only").await?.status(), 409);
        for (route, payload) in [
            ("files/write", json!({"path":"scratch.txt","content":"blocked"})),
            ("vcs/stage", json!({"path":"scratch.txt"})),
            ("terminals", json!({"cols":80,"rows":24,"shell":"/bin/sh"})),
        ] {
            let res = client.post(&format!("{source}/{route}")).bearer_auth(&srv_a.admin_token)
                .json(&payload).send().await?;
            assert_eq!(res.status(), 409, "{route}");
            assert_eq!(res.json::<Value>()?["code"], "handoff_locked");
        }
        assert_eq!(std::fs::read_to_string(wt_a.join("scratch.txt"))?, "untracked from A\n");
        assert!(run_git(&wt_a, &["diff", "--cached", "--name-only"]).is_empty());
    }
    // The original checkout is no longer reachable after restarting the source.
    drop(srv_a);
    let moved = tmp.path().join("moved-source");
    std::fs::rename(&wt_a, &moved)?;
    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let source = format!("{}/api/threads/{thread_id}", srv_a.base_url);
    let start_url = format!("{source}/handoff/start");
    let exports = || {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        db.connection().query_row("SELECT count(*) FROM pending_handoff_exports", [],
            |row| row.get::<_, i64>(0)).unwrap()
    };
    assert_eq!(exports(), 1);
    // Import on B but drop the successful acknowledgement before A receives it.
    let listener = TcpListener::bind(addr).await?;
    let router = cgear_server::build_router(srv_b.state.clone()).layer(
        axum::middleware::map_response(|reply: axum::response::Response| async move {
            assert!(reply.status().is_success());
            axum::http::StatusCode::BAD_GATEWAY
        }),
    );
    srv_b.task = tokio::spawn(async move { let _ = axum::serve(listener, router).await; });
    let lost = client.post(&start_url).bearer_auth(&srv_a.admin_token)
        .json(&json!({"linkId":link_id,"targetProjectId":project_b,"mode":"with-workspace"}))
        .send().await?;
    assert_eq!(exports(), 1);
    assert_eq!(lost.status(), 502);
    assert_eq!(lost.json::<Value>()?["code"], "handoff_transfer_failed");
    let adopted_root = std::fs::read_dir(&b_worktrees)?.next().unwrap()?.path();
    std::fs::write(adopted_root.join("after-import.txt"), "keep B changes")?;
    srv_b.task.abort();
    let _ = (&mut srv_b.task).await;
    let listener = TcpListener::bind(addr).await?;
    let state = srv_b.state.clone();
    srv_b.task = tokio::spawn(async move { let _ = start_server(listener, state).await; });

    let started = client
        .post(&start_url)
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_id,
            "targetProjectId": project_b,
            "mode": "with-workspace"
        }))
        .send()
        .await?;
    assert!(started.is_success());
    let started: Value = started.json()?;
    assert_eq!(started["status"], "released");
    let handoff_id = started["id"].as_str().unwrap().to_owned();
    assert_ne!(handoff_id, failed_handoff_id);
    assert_eq!(pending_id, handoff_id);
    assert_eq!(exports(), 0);
    std::fs::rename(&moved, &wt_a)?;
    assert_eq!(std::fs::read_to_string(adopted_root.join("after-import.txt"))?, "keep B changes");
    assert!(started["error"].is_null());
    let locked = client.post(&format!("{source}/files/write")).bearer_auth(&srv_a.admin_token)
        .json(&json!({"path":"scratch.txt","content":"blocked"})).send().await?;
    assert_eq!(locked.status(), 409);
    assert_eq!(locked.json::<Value>()?["code"], "handoff_locked");

    let b_detail: Value = client
        .get(&format!("{}/api/threads/{thread_id}", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(b_detail["thread"]["handoff"]["status"], "adopted");
    assert_eq!(b_detail["thread"]["handoff"]["id"], handoff_id);
    assert_eq!(b_detail["thread"]["runtimeMode"], "approval-required");
    let wt_b = PathBuf::from(b_detail["thread"]["workspace"]["rootPath"].as_str().unwrap());
    assert!(wt_b.exists());
    assert_ne!(
        std::fs::canonicalize(&wt_b)?,
        std::fs::canonicalize(&repo_b)?
    );
    assert_eq!(
        std::fs::read_to_string(wt_b.join("committed.txt"))?,
        "unpushed commit from A\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_b.join("README.md"))?,
        "hello world\ntracked edit from A\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_b.join("scratch.txt"))?,
        "untracked from A\n"
    );
    assert_eq!(run_git(&wt_b, &["rev-parse", "HEAD"]), unpushed_sha);
    assert_eq!(
        run_git(&wt_b, &["log", "-1", "--format=%s"]),
        "unpushed feature"
    );
    let b_status = run_git(&wt_b, &["status", "--porcelain"]);
    assert!(
        b_status.lines().any(|line| line.trim() == "M README.md"),
        "{b_status}"
    );
    assert!(
        b_status.lines().any(|line| line.trim() == "?? scratch.txt"),
        "{b_status}"
    );

    // Both parent repositories keep their original main checkouts.
    for repo in [&repo_a, &repo_b] {
        assert_eq!(run_git(repo, &["rev-parse", "HEAD"]), base_sha);
        assert_eq!(run_git(repo, &["branch", "--show-current"]), "main");
        assert_eq!(run_git(repo, &["status", "--porcelain"]), "");
        assert_eq!(
            std::fs::read_to_string(repo.join("README.md"))?,
            "hello world\n"
        );
        assert!(!repo.join("committed.txt").exists());
        assert!(!repo.join("scratch.txt").exists());
    }
    assert_eq!(worktree_count(&repo_a), 2);
    assert_eq!(worktree_count(&repo_b), 2);

    // After handoff only the target accepts a new turn; the source is read-only.
    let blocked_a: Value = client
        .post(&format!("{}/api/rpc/dispatch", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: ThreadId::new(thread_id.clone()),
            run_id: RunId::generate(),
            text: "should stay read-only".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .send()
        .await?
        .json()?;
    assert_eq!(blocked_a["status"], "rejected");
    assert!(
        blocked_a["error"]
            .as_str()
            .is_some_and(|message| message.contains("read-only")),
        "{blocked_a}"
    );

    let b_write: Value = client
        .post(&format!(
            "{}/api/threads/{thread_id}/files/write",
            srv_b.base_url
        ))
        .bearer_auth(&srv_b.admin_token)
        .json(&json!({
            "path": "target-note.txt",
            "content": "written on B\n"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(b_write["conflict"], false);
    assert_eq!(
        std::fs::read_to_string(wt_b.join("target-note.txt"))?,
        "written on B\n"
    );
    assert!(!wt_a.join("target-note.txt").exists());

    let allowed_b: Value = client
        .post(&format!("{}/api/rpc/dispatch", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .json(&OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: ThreadId::new(thread_id.clone()),
            run_id: RunId::generate(),
            text: "continue on target".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .send()
        .await?
        .json()?;
    assert_eq!(allowed_b["status"], "accepted", "{allowed_b}");

    // The source checkout and its files stay as they were after export.
    assert_eq!(
        std::fs::read_to_string(wt_a.join("committed.txt"))?,
        "unpushed commit from A\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_a.join("README.md"))?,
        "hello world\ntracked edit from A\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_a.join("scratch.txt"))?,
        "untracked from A\n"
    );
    assert_eq!(run_git(&wt_a, &["status", "--porcelain"]), a_status);

    // Repeating the completed start request is rejected without touching B.
    let duplicate = client
        .post(&start_url)
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_id,
            "targetProjectId": project_b,
            "mode": "with-workspace"
        }))
        .send()
        .await?;
    assert_eq!(duplicate.status(), 409);
    let duplicate_body: Value = duplicate.json()?;
    assert_eq!(duplicate_body["code"], "handoff_offer_failed");
    let a_final: Value = client
        .get(&format!("{}/api/threads/{thread_id}", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(a_final["thread"]["handoff"]["id"], handoff_id);
    assert_eq!(a_final["thread"]["handoff"]["status"], "released");
    let b_after_duplicate: Value = client
        .get(&format!("{}/api/threads/{thread_id}", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(b_after_duplicate["thread"]["handoff"]["id"], handoff_id);
    assert_eq!(b_after_duplicate["thread"]["handoff"]["status"], "adopted");
    assert_eq!(
        std::fs::read_to_string(wt_b.join("target-note.txt"))?,
        "written on B\n"
    );
    assert_eq!(worktree_count(&repo_a), 2);
    assert_eq!(worktree_count(&repo_b), 2);
    assert_eq!(run_git(&repo_a, &["status", "--porcelain"]), "");
    assert_eq!(run_git(&repo_b, &["status", "--porcelain"]), "");
    assert_eq!(run_git(&repo_a, &["rev-parse", "HEAD"]), base_sha);
    assert_eq!(run_git(&repo_b, &["rev-parse", "HEAD"]), base_sha);
    Ok(())
}

#[tokio::test]
async fn terminal_cleanup_follows_committed_owner_lifecycle() -> Result<()> {
    use cgear_contracts::TerminalSessionInfo;
    use cgear_workspace::PtyEvent;

    let tmp = TempDir::new("cgear-pty-lifecycle");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "Terminal cleanup").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Shells").await?;
    let (first, _) = create_worktree_thread(&client, &srv, &project, "First").await?;
    let (second, _) = create_worktree_thread(&client, &srv, &project, "Sibling").await?;
    let first = ThreadId::new(first);
    let second = ThreadId::new(second);
    let create = |id: &ThreadId| {
        client.post(&format!("{}/api/threads/{id}/terminals", srv.base_url))
            .bearer_auth(&srv.admin_token)
            .json(&json!({"cols":80,"rows":24,"shell":"/bin/sh"}))
    };
    let a: TerminalSessionInfo = create(&first).send().await?.json()?;
    let b: TerminalSessionInfo = create(&first).send().await?.json()?;
    let sibling: TerminalSessionInfo = create(&second).send().await?.json()?;
    let pty = &srv.state.pty_manager;
    let (_, mut events) = pty.attach(&a.id, None, 0)?;
    let core = &srv.state.orchestrator;
    let archive = OrchestrationCommand::ThreadArchive {
        command_id: CommandId::generate(),
        thread_id: first.clone(),
    };
    core.dispatch(archive.clone()).await?;
    assert!(pty.list_sessions(&first).is_empty());
    for id in [&a.id, &b.id] {
        assert!(pty.attach(id, None, 0).is_err());
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        while !matches!(events.recv().await.unwrap(), PtyEvent::Detached) {}
        while !matches!(events.recv().await.unwrap(), PtyEvent::Exit(_)) {}
    }).await?;
    assert_eq!(create(&first).send().await?.status(), 409);
    assert!(pty.attach(&sibling.id, None, 0)?.0.running);

    core.dispatch(OrchestrationCommand::ThreadUnarchive {
        command_id: CommandId::generate(),
        thread_id: first.clone(),
    }).await?;
    let new: TerminalSessionInfo = create(&first).send().await?.json()?;
    assert!(core.dispatch(OrchestrationCommand::ThreadDelete {
        command_id: archive.command_id().clone(),
        thread_id: first.clone(),
        only_if_unused: false,
    }).await.is_err());
    core.dispatch(archive).await?;
    assert!(pty.attach(&new.id, None, 0)?.0.running);
    core.dispatch(OrchestrationCommand::ThreadDelete {
        command_id: CommandId::generate(),
        thread_id: first.clone(),
        only_if_unused: false,
    }).await?;
    assert!(pty.list_sessions(&first).is_empty());
    assert!(pty.attach(&sibling.id, None, 0)?.0.running);

    core.dispatch(OrchestrationCommand::ProjectDelete {
        command_id: CommandId::generate(),
        project_id: ProjectId::new(project),
    }).await?;
    assert!(pty.list_sessions(&second).is_empty());
    assert!(pty.attach(&sibling.id, None, 0).is_err());
    Ok(())
}

#[tokio::test]
async fn terminal_project_paths_follow_checkout_on_create_and_restart() -> Result<()> {
    let tmp = TempDir::new("cgear-script-env");
    let repo = tmp.path().join("project $x 中文");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "Script paths").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Shells").await?;
    let (linked, root) = create_worktree_thread(&client, &srv, &project, "Linked").await?;
    let shared = ThreadId::generate();
    let receipt: Value = client.post(&format!("{}/api/rpc/dispatch", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({
            "type":"threadCreate", "commandId":CommandId::generate(), "threadId":shared,
            "projectId":project, "title":"Shared", "workspaceMode":"shared",
            "modelSelection":{"instanceId":"pi","model":"inherit","options":[]},
            "runtimeMode":"full-access","interactionMode":"default","createdBy":"user","creationSource":"client"
        })).send().await?.json()?;
    assert_eq!(receipt["status"], "accepted", "{receipt}");
    for (thread, expected) in [(linked, root), (shared.to_string(), "unset".to_owned())] {
        let url = format!("{}/api/threads/{thread}/terminals", srv.base_url);
        let info: cgear_contracts::TerminalSessionInfo = client.post(&url)
            .bearer_auth(&srv.admin_token)
            .json(&json!({"cols":240,"rows":24,"shell":"/bin/sh"}))
            .send().await?.error_for_status()?.json()?;
        let pty = &srv.state.pty_manager;
        let mut generation = info.id.to_string();
        for attempt in 0..2 {
            if attempt == 1 {
                client.post(&format!("{url}/{}/restart?sessionGeneration={generation}", info.id))
                    .bearer_auth(&srv.admin_token).send().await?.error_for_status()?;
                let previous = generation;
                generation = pty.attach(&info.id, None, 0)?.0.generation;
                assert_ne!(previous, generation);
            }
            let (_, mut events) = pty.attach(&info.id, None, 0)?;
            pty.write_input(&info.id, &generation,
                "printf 'ROOT=<%s> TREE=<%s>\\n' \"$T3CODE_PROJECT_ROOT\" \"${T3CODE_WORKTREE_PATH-unset}\"; exit 0\r")?;
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let cgear_workspace::PtyEvent::Exit(code) = events.recv().await.unwrap() {
                        assert_eq!(code, Some(0));
                        break;
                    }
                }
            }).await?;
            let output = pty.attach(&info.id, None, 4096)?.0.data;
            assert!(output.contains(&format!("ROOT=<{}> TREE=<{expected}>", repo.display())), "{output:?}");
        }
    }
    srv.task.abort();
    Ok(())
}

#[tokio::test]
async fn explicit_settlement_closes_marked_terminal_once_and_reopens() -> Result<()> {
    let tmp = TempDir::new("cgear-settlement");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "Settlement").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Shells").await?;
    let (tid, _) = create_worktree_thread(&client, &srv, &project, "Done").await?;
    let base = format!("{}/api/threads/{tid}", srv.base_url);
    let terminal = || client.post(&format!("{base}/terminals"))
        .bearer_auth(&srv.admin_token)
        .json(&json!({"cols":80,"rows":24,"shell":"/bin/sh","stopOnSettle":true}));
    let first: cgear_contracts::TerminalSessionInfo = terminal().send().await?.json()?;
    let manager = &srv.state.pty_manager;
    let (_, mut events) = manager.attach(&first.id, None, 0)?;
    manager.write_input(&first.id, &first.id.to_string(), "exec /bin/sleep 10\r")?;
    let post = |cmd: &Value| client.post(&format!("{}/api/rpc/dispatch", srv.base_url))
        .bearer_auth(&srv.admin_token).json(cmd);
    let settle = json!({"type":"threadSettle","commandId":CommandId::generate(),"threadId":tid});
    let receipt: Value = post(&settle).send().await?.json()?;
    assert_eq!(receipt["status"], "accepted", "{receipt}");
    tokio::time::timeout(Duration::from_secs(4), async {
        while !matches!(events.recv().await.unwrap(), cgear_workspace::PtyEvent::Detached) {}
    }).await?;
    let read = || client.get(&base).bearer_auth(&srv.admin_token);
    let snapshot: Value = read().send().await?.json()?;
    assert_eq!(snapshot["thread"]["settledOverride"], "settled");
    assert!(snapshot["thread"]["settledAt"].is_string());
    let next: cgear_contracts::TerminalSessionInfo = terminal().send().await?.json()?;
    assert_eq!(post(&settle).send().await?.json::<Value>()?, receipt);
    let reopen = json!({"type":"threadUnsettle","commandId":CommandId::generate(),"threadId":tid});
    assert_eq!(post(&reopen).send().await?.json::<Value>()?["status"], "accepted");
    let active: Value = read().send().await?.json()?;
    assert_eq!(active["thread"]["settledOverride"], "active");
    assert!(active["thread"]["settledAt"].is_null());
    assert!(active["thread"]["unsettledAt"].is_string());
    assert!(manager.attach(&next.id, None, 0)?.0.running);
    manager.close_session(&next.id, &next.id.to_string())?;
    srv.task.abort();
    Ok(())
}

#[tokio::test]
async fn terminal_create_fails_closed_for_unmounted_layerfs_workspace() -> Result<()> {
    let tmp = TempDir::new("cgear-lfs-terminal");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "LfsTerm").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "LfsProj").await?;
    let (tid, _) = create_worktree_thread(&client, &srv, &project, "LfsThread").await?;

    // Rewrite the thread's workspace JSON directly to simulate a persisted LayerFS binding
    // on a host where the LayerFS mount is unavailable / backend is unregistered.
    let empty_mount = tmp.path().join("empty-mount");
    std::fs::create_dir_all(&empty_mount)?;
    let layerfs_binding = cgear_contracts::WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: cgear_contracts::WorkspaceBackendKind::Layerfs,
        root_path: empty_mount.to_string_lossy().into_owned(),
        branch: Some("feat".to_owned()),
        base_commit: None,
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj".to_owned(),
            branch: "thread-lfs".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:cgear-lfs".to_owned(),
            workspace_id: Some("ws-lfs-1".to_owned()),
            caller: Some(format!("thread:{tid}")),
            base_layerfs_commit: None,
            last_commit_id: None,
        }),
    };
    {
        let db = srv.state.orchestrator.db().lock().expect("db lock");
        let ws_json = serde_json::to_string(&layerfs_binding)?;
        db.connection().execute(
            "UPDATE threads SET workspace_json = ?1 WHERE id = ?2",
            rusqlite::params![ws_json, tid.as_str()],
        )?;
    }

    let resp = client
        .post(&format!("{}/api/threads/{tid}/terminals", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({"cols":80,"rows":24,"shell":"/bin/sh"}))
        .send()
        .await?;
    let status = resp.status();
    let body: Value = resp.json()?;
    assert!(
        status == axum::http::StatusCode::SERVICE_UNAVAILABLE
            || status == axum::http::StatusCode::CONFLICT,
        "expected 503/409 failing closed on unmounted/unavailable LayerFS terminal, got {status}: {body}"
    );
    let code = body["code"].as_str().unwrap_or("");
    assert!(
        code == "workspace_mount_unavailable"
            || code == "workspace_mount_broken"
            || code == "workspace_backend_unavailable",
        "unexpected error code: {body}"
    );
    assert!(
        srv.state.pty_manager.list_sessions(&ThreadId::new(tid)).is_empty(),
        "no PTY session should be spawned for an unmounted LayerFS workspace"
    );
    srv.task.abort();
    Ok(())
}

#[path = "support/settlement_scripts.rs"]
mod settlement_scripts;
#[path = "support/worktree_setup.rs"]
mod worktree_setup;
