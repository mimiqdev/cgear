use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use anyhow::{Result, anyhow};
use cgear_contracts::{
    Actor, CheckpointRecord, CheckpointStatus, CommandId, CreationSource, InteractionMode,
    IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId, ProviderInstanceId, RunId,
    RunRecord, RunStatus, RuntimeMode, ThreadId, WorkspaceMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry};
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::peer_http::PeerHttpClient;
use cgear_server::{AppState, start_server};
use cgear_workspace::{capture_baseline_checkpoint, capture_checkpoint};
use serde_json::{Value, json};
use tokio::net::TcpListener;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn join(&self, relative: &str) -> PathBuf {
        self.0.join(relative)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap_or_else(|error| panic!("failed to run git {:?}: {error}", args));
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("create repo dir");
    git(dir, &["init", "-q"]);
    git(dir, &["config", "user.name", "Test User"]);
    git(dir, &["config", "user.email", "test@example.com"]);
}

fn write_and_commit(dir: &Path, files: &[(&str, &str)], message: &str) {
    for (relative, content) in files {
        let path = dir.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, content).expect("write file");
    }
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", message]);
}

fn write_file(dir: &Path, relative: &str, content: &str) {
    let path = dir.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent");
    }
    fs::write(path, content).expect("write file");
}

struct TestServer {
    base_url: String,
    admin_token: String,
    state: AppState,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn spawn_test_server(data_dir: &Path) -> Result<TestServer> {
    fs::create_dir_all(data_dir)?;
    let db = Database::open(&data_dir.join("cgear.db"))?;
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "checkpoint-diff-test".to_owned(),
            ..Default::default()
        },
    );
    let _ = orchestrator.get_or_init_environment_meta()?;
    let registry = ProviderRegistry::new();
    let pi = PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(Arc::new(PiProviderAdapter::new(pi)), "Pi", true);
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
            Some("checkpoint-diff-admin".to_owned()),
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
    let client = PeerHttpClient::default();
    let resp = client
        .post(&format!("{base_url}/api/pairing/exchange"))
        .json(&json!({
            "code": invite.code,
            "deviceLabel": "checkpoint-diff-client",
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
        admin_token,
        state,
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

async fn create_shared_thread(
    client: &PeerHttpClient,
    srv: &TestServer,
    project_id: &str,
    title: &str,
) -> Result<String> {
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
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .send()
        .await?;
    assert!(resp.is_success());
    let receipt: Value = resp.json()?;
    assert_eq!(receipt["status"], "accepted", "threadCreate: {receipt}");
    Ok(thread_id)
}

struct SeededCheckpoint<'a> {
    git_ref: &'a str,
    status: CheckpointStatus,
    error: Option<&'a str>,
    created_at: &'a str,
}

fn seed_turn(
    srv: &TestServer,
    thread_id: &ThreadId,
    run_id: &RunId,
    ordinal: u64,
    run_status: RunStatus,
    checkpoint: Option<SeededCheckpoint<'_>>,
) -> Result<()> {
    let db = srv.state.orchestrator.db().lock().expect("db lock");
    let conn = db.connection();
    let tx = conn.unchecked_transaction()?;
    let now = IsoDateTime::now();
    ProjectionStore::upsert_run(
        &tx,
        &RunRecord {
            id: run_id.clone(),
            thread_id: thread_id.clone(),
            ordinal,
            status: run_status,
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
            requested_at: now.clone(),
            started_at: None,
            completed_at: Some(now),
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
    if let Some(checkpoint) = checkpoint {
        ProjectionStore::upsert_checkpoint(
            &tx,
            &CheckpointRecord {
                id: format!("cp_{}", run_id.as_str()),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                git_ref: checkpoint.git_ref.to_owned(),
                tree_sha: None,
                layerfs_commit_id: None,
                status: checkpoint.status,
                error: checkpoint.error.map(str::to_owned),
                created_at: IsoDateTime::new(checkpoint.created_at),
            },
        )?;
    }
    tx.commit()?;
    Ok(())
}

async fn get_diff(
    client: &PeerHttpClient,
    srv: &TestServer,
    thread_id: &str,
    query: &str,
) -> Result<(u16, Value)> {
    let url = format!(
        "{}/api/threads/{thread_id}/checkpoints/diff{query}",
        srv.base_url
    );
    let resp = client
        .get(&url)
        .bearer_auth(&srv.admin_token)
        .send()
        .await?;
    let status = resp.status();
    let body: Value = resp.json()?;
    Ok((status, body))
}

fn repository_paths(body: &Value) -> Vec<String> {
    body["repositories"]
        .as_array()
        .map(|repos| {
            repos
                .iter()
                .map(|repo| repo["relativePath"].as_str().unwrap_or_default().to_owned())
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn checkpoint_turn_diff_matches_turn_boundaries_and_repository_sections() -> Result<()> {
    let temp = TempDir::new("cgear-cp-api-boundaries");
    let container = temp.join("workspace");
    let alpha = container.join("alpha");
    let beta = container.join("beta");
    init_repo(&alpha);
    write_and_commit(
        &alpha,
        &[("a.txt", "alpha base\n"), ("white.txt", "a b\n")],
        "alpha base",
    );
    init_repo(&beta);
    write_and_commit(&beta, &[("b.txt", "beta base\n")], "beta base");

    let srv = spawn_test_server(&temp.join("server")).await?;
    let client = PeerHttpClient::default();
    let project_id = create_project(&client, &srv, &container, "Multi repo").await?;
    let thread_id = create_shared_thread(&client, &srv, &project_id, "Checkpoint diff").await?;
    let tid = ThreadId::new(thread_id.clone());
    let run1 = RunId::new("run_1");
    let run2 = RunId::new("run_2");

    capture_baseline_checkpoint(&container, &tid)?;
    write_file(&alpha, "a.txt", "alpha base\nalpha turn1\n");
    let (cp1, _) = capture_checkpoint(&container, &tid, &run1)?;
    write_file(&alpha, "a.txt", "alpha base\nalpha turn1\nalpha turn2\n");
    write_file(&alpha, "white.txt", "a   b\n");
    write_file(&beta, "b.txt", "beta base\nbeta turn2\n");
    let (cp2, _) = capture_checkpoint(&container, &tid, &run2)?;

    seed_turn(
        &srv,
        &tid,
        &run1,
        1,
        RunStatus::Completed,
        Some(SeededCheckpoint {
            git_ref: &cp1,
            status: CheckpointStatus::Captured,
            error: None,
            created_at: "2026-12-23T10:00:00.000Z",
        }),
    )?;
    seed_turn(
        &srv,
        &tid,
        &run2,
        2,
        RunStatus::Completed,
        Some(SeededCheckpoint {
            git_ref: &cp2,
            status: CheckpointStatus::Captured,
            error: None,
            created_at: "2026-12-23T10:01:00.000Z",
        }),
    )?;

    let (status, full) = get_diff(&client, &srv, &thread_id, "?fullThread=true").await?;
    assert_eq!(status, 200, "full thread diff: {full}");
    assert_eq!(full["fromTurnCount"], 0);
    assert_eq!(full["toTurnCount"], 2);
    assert_eq!(full["truncated"], false);
    assert_eq!(repository_paths(&full), vec!["alpha", "beta"]);
    let full_diff = full["diff"].as_str().unwrap();
    assert!(full_diff.contains("alpha turn1") && full_diff.contains("alpha turn2"));
    assert!(full_diff.contains("beta turn2"));
    let alpha_diff = full["repositories"][0]["diff"].as_str().unwrap();
    assert!(alpha_diff.contains("alpha turn2"));
    let beta_diff = full["repositories"][1]["diff"].as_str().unwrap();
    assert!(beta_diff.contains("beta turn2"));

    let (status, first_turn) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=0&toTurnCount=1").await?;
    assert_eq!(status, 200, "turn 0-1 diff: {first_turn}");
    assert_eq!(first_turn["fromTurnCount"], 0);
    assert_eq!(first_turn["toTurnCount"], 1);
    assert_eq!(repository_paths(&first_turn), vec!["alpha"]);
    let first_diff = first_turn["diff"].as_str().unwrap();
    assert!(first_diff.contains("alpha turn1"));
    assert!(!first_diff.contains("beta turn2"));

    let (status, second_turn) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=1&toTurnCount=2").await?;
    assert_eq!(status, 200, "turn 1-2 diff: {second_turn}");
    assert_eq!(second_turn["fromTurnCount"], 1);
    assert_eq!(second_turn["toTurnCount"], 2);
    assert_eq!(repository_paths(&second_turn), vec!["alpha", "beta"]);
    let second_diff = second_turn["diff"].as_str().unwrap();
    assert!(!second_diff.contains("+alpha turn1"));
    assert!(second_diff.contains("alpha turn2"));
    assert!(second_diff.contains("beta turn2"));
    assert!(
        !second_diff.contains("white.txt"),
        "default checkpoint diff should ignore whitespace-only changes like upstream"
    );

    let (status, second_with_ws) = get_diff(
        &client,
        &srv,
        &thread_id,
        "?fromTurnCount=1&toTurnCount=2&ignoreWhitespace=false",
    )
    .await?;
    assert_eq!(status, 200, "turn 1-2 with whitespace: {second_with_ws}");
    let second_with_ws_diff = second_with_ws["diff"].as_str().unwrap();
    assert!(
        second_with_ws_diff.contains("white.txt"),
        "ignoreWhitespace=false should include whitespace-only changes"
    );

    let (status, equal) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=1&toTurnCount=1").await?;
    assert_eq!(status, 200, "equal range: {equal}");
    assert_eq!(equal["fromTurnCount"], 1);
    assert_eq!(equal["toTurnCount"], 1);
    assert_eq!(equal["diff"], "");
    assert_eq!(equal["truncated"], false);
    assert!(
        equal.get("repositories").is_none(),
        "equal ranges must not synthesize a repository entry: {equal}"
    );

    let (status, equal_past_end) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=9&toTurnCount=9").await?;
    assert_eq!(status, 200, "equal range past end: {equal_past_end}");
    assert_eq!(equal_past_end["diff"], "");
    assert!(equal_past_end.get("repositories").is_none());

    let (status, out_of_range) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=0&toTurnCount=3").await?;
    assert_eq!(status, 400, "out-of-range diff: {out_of_range}");
    let message = out_of_range["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("requested 3") && message.contains("current 2"),
        "unexpected out-of-range message: {message}"
    );

    let (status, full_out_of_range) =
        get_diff(&client, &srv, &thread_id, "?fullThread=true&toTurnCount=3").await?;
    assert_eq!(status, 400, "fullThread out of range: {full_out_of_range}");

    let (status, reversed) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=2&toTurnCount=1").await?;
    assert_eq!(status, 400, "reversed range: {reversed}");

    // A missing repository checkpoint ref must not silently drop beta from the result.
    git(&beta, &["update-ref", "-d", &cp2]);
    let (status, missing_ref) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=1&toTurnCount=2").await?;
    assert_eq!(status, 400, "missing ref diff: {missing_ref}");
    let message = missing_ref["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("beta") && message.contains("checkpoint ref") && message.contains("does not exist"),
        "unexpected missing-ref message: {message}"
    );
    Ok(())
}

#[tokio::test]
async fn checkpoint_turn_diff_rejects_missing_or_failed_checkpoints_and_preserves_turn_ordinals()
-> Result<()> {
    let temp = TempDir::new("cgear-cp-api-missing");
    let repo = temp.join("repo");
    init_repo(&repo);
    write_and_commit(&repo, &[("f.txt", "base\n")], "base");

    let srv = spawn_test_server(&temp.join("server")).await?;
    let client = PeerHttpClient::default();
    let project_id = create_project(&client, &srv, &repo, "Ordinal repo").await?;
    let thread_id = create_shared_thread(&client, &srv, &project_id, "Ordinals").await?;
    let tid = ThreadId::new(thread_id.clone());
    let run1 = RunId::new("run_1");
    let run2 = RunId::new("run_2");
    let run3 = RunId::new("run_3");
    let run4 = RunId::new("run_4");
    let run5 = RunId::new("run_5");

    capture_baseline_checkpoint(&repo, &tid)?;
    write_file(&repo, "f.txt", "base\nturn one\n");
    let (cp1, _) = capture_checkpoint(&repo, &tid, &run1)?;
    write_file(&repo, "f.txt", "base\nturn one\nturn three\n");
    let (cp3, _) = capture_checkpoint(&repo, &tid, &run3)?;

    seed_turn(
        &srv,
        &tid,
        &run1,
        1,
        RunStatus::Completed,
        Some(SeededCheckpoint {
            git_ref: &cp1,
            status: CheckpointStatus::Captured,
            error: None,
            created_at: "2026-12-23T11:00:00.000Z",
        }),
    )?;
    // Turn 2 settled without a checkpoint row.
    seed_turn(&srv, &tid, &run2, 2, RunStatus::Failed, None)?;
    seed_turn(
        &srv,
        &tid,
        &run3,
        3,
        RunStatus::Completed,
        Some(SeededCheckpoint {
            // Older creation timestamp than turn 1: turn mapping must use run ordinals.
            git_ref: &cp3,
            status: CheckpointStatus::Captured,
            error: None,
            created_at: "2026-12-23T09:00:00.000Z",
        }),
    )?;

    let (status, missing_turn) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=0&toTurnCount=2").await?;
    assert_eq!(status, 400, "missing turn 2 must not clamp to turn 3: {missing_turn}");
    let message = missing_turn["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("turn 2") && message.contains("unavailable"),
        "unexpected missing-turn message: {message}"
    );

    let (status, missing_from) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=2&toTurnCount=3").await?;
    assert_eq!(status, 400, "missing from turn 2: {missing_from}");
    let message = missing_from["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("turn 2") && message.contains("unavailable"),
        "unexpected missing-from message: {message}"
    );

    let (status, span) =
        get_diff(&client, &srv, &thread_id, "?fromTurnCount=0&toTurnCount=3").await?;
    assert_eq!(status, 200, "span across missing turn 2: {span}");
    assert_eq!(span["toTurnCount"], 3);
    let diff = span["diff"].as_str().unwrap();
    assert!(diff.contains("turn one") && diff.contains("turn three"));

    let (status, full) = get_diff(&client, &srv, &thread_id, "?fullThread=true").await?;
    assert_eq!(status, 200, "full thread to turn 3: {full}");
    assert_eq!(full["toTurnCount"], 3);

    seed_turn(
        &srv,
        &tid,
        &run4,
        4,
        RunStatus::Completed,
        Some(SeededCheckpoint {
            git_ref: "",
            status: CheckpointStatus::Failed,
            error: Some("capture failed hard"),
            created_at: "2026-12-23T11:04:00.000Z",
        }),
    )?;
    let (status, failed) = get_diff(&client, &srv, &thread_id, "?fullThread=true").await?;
    assert_eq!(status, 400, "failed checkpoint must not be skipped: {failed}");
    let message = failed["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("turn 4") && message.contains("capture failed hard"),
        "unexpected failed-checkpoint message: {message}"
    );

    seed_turn(
        &srv,
        &tid,
        &run5,
        5,
        RunStatus::Completed,
        Some(SeededCheckpoint {
            git_ref: "",
            status: CheckpointStatus::Pending,
            error: None,
            created_at: "2026-12-23T11:05:00.000Z",
        }),
    )?;
    let (status, pending) = get_diff(&client, &srv, &thread_id, "?fullThread=true").await?;
    assert_eq!(status, 400, "pending checkpoint must not be skipped: {pending}");
    let message = pending["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("turn 5") && message.contains("pending"),
        "unexpected pending-checkpoint message: {message}"
    );

    // A thread folder that is not a Git repository records a missing workspace checkpoint; its
    // turn diff is an empty patch without a synthetic repository entry.
    let non_git = temp.join("not-git");
    fs::create_dir_all(&non_git)?;
    let non_git_project = create_project(&client, &srv, &non_git, "Non git").await?;
    let non_git_thread =
        create_shared_thread(&client, &srv, &non_git_project, "Missing workspace").await?;
    let non_git_tid = ThreadId::new(non_git_thread.clone());
    let missing_error = format!("{} is not a Git repository", non_git.display());
    seed_turn(
        &srv,
        &non_git_tid,
        &RunId::new("run_missing_workspace"),
        1,
        RunStatus::Completed,
        Some(SeededCheckpoint {
            git_ref: "",
            status: CheckpointStatus::Failed,
            error: Some(&missing_error),
            created_at: "2026-12-23T11:06:00.000Z",
        }),
    )?;
    let (status, missing_workspace) =
        get_diff(&client, &srv, &non_git_thread, "?fullThread=true").await?;
    assert_eq!(status, 200, "missing workspace diff: {missing_workspace}");
    assert_eq!(missing_workspace["fromTurnCount"], 0);
    assert_eq!(missing_workspace["toTurnCount"], 1);
    assert_eq!(missing_workspace["diff"], "");
    assert!(missing_workspace.get("repositories").is_none());

    // With no checkpoint rows at all, default fullThread resolves to the empty 0→0 range, while
    // an explicit out-of-range request fails instead of synthesizing a repository entry.
    let empty_dir = temp.join("empty");
    fs::create_dir_all(&empty_dir)?;
    let empty_project = create_project(&client, &srv, &empty_dir, "Empty").await?;
    let empty_thread = create_shared_thread(&client, &srv, &empty_project, "No checkpoints").await?;
    let (status, default_empty) =
        get_diff(&client, &srv, &empty_thread, "?fullThread=true").await?;
    assert_eq!(status, 200, "default empty diff: {default_empty}");
    assert_eq!(default_empty["fromTurnCount"], 0);
    assert_eq!(default_empty["toTurnCount"], 0);
    assert_eq!(default_empty["diff"], "");
    assert!(default_empty.get("repositories").is_none());
    let (status, out_of_range) =
        get_diff(&client, &srv, &empty_thread, "?fromTurnCount=0&toTurnCount=1").await?;
    assert_eq!(status, 400, "out-of-range on empty thread: {out_of_range}");
    let message = out_of_range["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("requested 1") && message.contains("current 0"),
        "unexpected empty-thread message: {message}"
    );
    Ok(())
}
