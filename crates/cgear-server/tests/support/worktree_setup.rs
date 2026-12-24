use super::*;
use cgear_core::EffectWorker;

async fn configure(
    srv: &TestServer,
    tid: &str,
    rev: &str,
    command: &str,
    wait: bool,
) -> Result<String> {
    let result:Value=PeerHttpClient::default().post(&format!("{}/api/threads/{tid}/scripts",srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({"expectedRevision":rev,"scripts":[
            {"source":"settings","id":"settings:init","name":"Init","command":command,"runOnWorktreeCreate":true,"async":!wait}
        ]})).send().await?.error_for_status()?.json()?;
    Ok(result["revision"].as_str().unwrap().into())
}

async fn scripts(srv: &TestServer, tid: &str) -> Result<Value> {
    PeerHttpClient::default()
        .get(&format!("{}/api/threads/{tid}/scripts", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()
}
async fn until(mut done: impl FnMut() -> bool) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(6), async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    Ok(())
}
fn status(srv: &TestServer, tid: &str) -> String {
    srv.state
        .orchestrator
        .db()
        .lock()
        .unwrap()
        .connection()
        .query_row(
            "SELECT coalesce((SELECT status FROM worktree_setup WHERE thread_id=?1),'done')",
            [tid],
            |r| r.get(0),
        )
        .unwrap()
}

#[tokio::test]
async fn blocking_setup_gates_provider_reports_failure_and_accepts_one_reviewed_retry() -> Result<()>
{
    let tmp = TempDir::new("setup-wait");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "Setup").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Test").await?;
    let (old, oldroot) = create_worktree_thread(&client, &srv, &project, "Before").await?;
    let rev=configure(&srv,&old,"","echo once >> started; for n in 1 2 3 4 5; do test -f release && exit 17; sleep 1; done; exit 18",true).await?;
    let (tid, root) = create_worktree_thread(&client, &srv, &project, "Setup").await?;
    let root = PathBuf::from(root);
    until(|| root.join("started").exists() && status(&srv, &tid) == "waiting").await?;
    let worker = EffectWorker::start(srv.state.orchestrator.clone(), srv.state.registry.clone());
    let id = ThreadId::new(tid.clone());
    let result:Value=client.post(&format!("{}/api/rpc/dispatch",srv.base_url)).bearer_auth(&srv.admin_token)
        .json(&json!({"type":"runSendMessage","commandId":CommandId::generate(),"threadId":tid,
            "runId":RunId::generate(),"text":"setup barrier","createdBy":"user","creationSource":"client",
            "queueIfRunning":false,"attachments":[]})).send().await?.json()?;
    assert_eq!(result["status"], "accepted", "{result}");
    let thread = || {
        srv.state
            .orchestrator
            .get_thread_shell(&id)
            .unwrap()
            .unwrap()
    };
    assert!(thread().active_run_id.is_some());
    std::fs::write(root.join("release"), "")?;
    until(|| thread().active_run_id.is_none()).await?;
    assert!(thread().last_error.unwrap().contains("exit code 17"));
    worker.shutdown().await;
    let snapshot = scripts(&srv, &tid).await?;
    assert_eq!(snapshot["setup"]["status"], "failed");
    assert!(snapshot["setup"]["terminalId"].is_string());
    let retry = |revision: &str| {
        client
            .post(&format!(
                "{}/api/threads/{tid}/scripts/retry-setup",
                srv.base_url
            ))
            .bearer_auth(&srv.admin_token)
            .json(&json!({"attempt":snapshot["setup"]["attempt"],"expectedRevision":revision}))
    };
    let fresh = configure(&srv, &tid, &rev, "echo ok >> retried", true).await?;
    assert_eq!(retry(&rev).send().await?.status(), 409);
    assert_eq!(retry(&fresh).send().await?.status(), 200);
    assert_eq!(retry(&fresh).send().await?.status(), 409);
    until(|| status(&srv, &tid) == "done").await?;
    assert_eq!(std::fs::read_to_string(root.join("started"))?, "once\n");
    assert_eq!(std::fs::read_to_string(root.join("retried"))?, "ok\n");
    assert!(!Path::new(&oldroot).join("started").exists());
    assert!(!repo.join("started").exists());
    Ok(())
}

#[tokio::test]
async fn background_setup_releases_turn_before_exit_and_tracks_late_failure() -> Result<()> {
    let tmp = TempDir::new("setup-async");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "Setup").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Test").await?;
    let (old, _) = create_worktree_thread(&client, &srv, &project, "Before").await?;
    configure(&srv,&old,"","echo once >> started; for n in 1 2 3 4 5; do test -f release && exit 9; sleep 1; done; exit 10",false).await?;
    let (tid, root) = create_worktree_thread(&client, &srv, &project, "Async").await?;
    let root = PathBuf::from(root);
    let setup = srv.state.orchestrator.worktree_setup().unwrap();
    let owner = ThreadId::new(tid.clone());
    tokio::time::timeout(Duration::from_secs(2), setup.prepare(&owner)).await??;
    assert_eq!(status(&srv, &tid), "background");
    until(|| root.join("started").exists()).await?;
    std::fs::write(root.join("release"), "")?;
    until(|| status(&srv, &tid) == "background_failed").await?;
    assert!(
        scripts(&srv, &tid).await?["setup"]["error"]
            .as_str()
            .unwrap()
            .contains("exit code 9")
    );
    setup.prepare(&owner).await?;
    assert_eq!(std::fs::read_to_string(root.join("started"))?, "once\n");
    Ok(())
}

struct NoLaunch;
#[async_trait::async_trait]
impl cgear_core::workspace_hooks::WorktreeSetup for NoLaunch {
    async fn prepare(&self, _: &ThreadId) -> Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn restart_only_resumes_unclaimed_setup_and_rechecks_link_authority() -> Result<()> {
    let tmp = TempDir::new("setup-restart");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let data = tmp.path().join("server");
    let srv = spawn_test_server(&data, "Setup").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Test").await?;
    let (old, _) = create_worktree_thread(&client, &srv, &project, "Before").await?;
    configure(&srv, &old, "", "echo once >> started", true).await?;
    srv.state
        .orchestrator
        .set_worktree_setup(std::sync::Arc::new(NoLaunch));
    let (fresh, root) = create_worktree_thread(&client, &srv, &project, "Unclaimed").await?;
    let (running, interrupted) = create_worktree_thread(&client, &srv, &project, "Claimed").await?;
    let (previous, _) = create_worktree_thread(&client, &srv, &project, "Already failed").await?;
    let (restricted, blocked) = create_worktree_thread(&client, &srv, &project, "Linked").await?;
    assert_eq!(status(&srv, &fresh), "pending");
    {
        let db = srv.state.orchestrator.db().lock().unwrap();
        db.connection().execute(
            "UPDATE worktree_setup SET status='waiting',terminal_id='old' WHERE thread_id=?1",
            [&running],
        )?;
        db.connection().execute(
            "UPDATE worktree_setup SET status='background_failed',terminal_id='old',error='exit 9' WHERE thread_id=?1",
            [&previous],
        )?;
        db.connection().execute(
            "UPDATE threads SET link_origin_json=?1 WHERE id=?2",
            [
                json!({"sourceEnvironmentId":"env","linkId":"peer","fenced":true}).to_string(),
                restricted.clone(),
            ],
        )?;
    }
    drop(srv);
    let srv = spawn_test_server(&data, "Recovered").await?;
    until(|| status(&srv, &fresh) == "done" && status(&srv, &restricted) == "done").await?;
    let read = |tid: &str| {
        client
            .get(&format!("{}/api/threads/{tid}/scripts/setup", srv.base_url))
            .bearer_auth(&srv.admin_token)
    };
    let prior: Value = read(&previous).send().await?.error_for_status()?.json()?;
    assert_eq!(prior["status"], "background_failed");
    assert_eq!(prior["error"], "exit 9");
    assert!(prior["terminalId"].is_null());
    let failed: Value = read(&running).send().await?.error_for_status()?.json()?;
    assert_eq!(failed["status"], "failed");
    assert!(failed["terminalId"].is_null());
    assert!(
        read(&fresh)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()?
            .is_null()
    );
    assert!(!Path::new(&interrupted).join("started").exists());
    assert!(!Path::new(&blocked).join("started").exists());
    assert_eq!(
        std::fs::read_to_string(Path::new(&root).join("started"))?,
        "once\n"
    );
    Ok(())
}
