use super::*;

async fn save(srv: &TestServer, tid: &str, revision: &str, command: &str) -> Result<String> {
    let result: Value = PeerHttpClient::default()
        .post(&format!("{}/api/threads/{tid}/scripts", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({"expectedRevision":revision,"scripts":[
            {"source":"settings","id":"settings:cleanup","name":"Cleanup","command":command,"runOnSettle":true},
            {"source":"settings","id":"settings:second","name":"Second","command":"touch wrong","runOnSettle":true}
        ]}))
        .send().await?.error_for_status()?.json()?;
    Ok(result["revision"].as_str().unwrap().to_owned())
}

async fn dispatch(srv: &TestServer, tid: &str, kind: &str, command: &CommandId) -> Result<()> {
    let result: Value = PeerHttpClient::default()
        .post(&format!("{}/api/rpc/dispatch", srv.base_url))
        .bearer_auth(&srv.admin_token)
        .json(&json!({"type":kind,"commandId":command,"threadId":tid}))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(result["status"], "accepted", "{result}");
    Ok(())
}

async fn until(mut ready: impl FnMut() -> bool) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(6), async {
        while !ready() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    Ok(())
}

fn pending(srv: &TestServer) -> i64 {
    srv.state
        .orchestrator
        .db()
        .lock()
        .unwrap()
        .connection()
        .query_row("SELECT count(*) FROM pending_settle_scripts", [], |r| {
            r.get(0)
        })
        .unwrap()
}

#[tokio::test]
async fn once_per_settlement_success_cleanup_failure_output_and_no_repository_execution()
-> Result<()> {
    let tmp = TempDir::new("cgear-settle-script");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "Settlement").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Shells").await?;
    let (tid, root) = create_worktree_thread(&client, &srv, &project, "Work").await?;
    let path = PathBuf::from(&root);
    std::fs::write(
        path.join(".cgear.json"),
        r#"{"scripts":[{"name":"Checkout","command":"touch untrusted","runOnSettle":true}]}"#,
    )?;
    dispatch(&srv, &tid, "threadSettle", &CommandId::generate()).await?;
    assert_eq!(pending(&srv), 0);
    dispatch(&srv, &tid, "threadUnsettle", &CommandId::generate()).await?;
    let rev = save(&srv,&tid,"",r#"printf '%s\n' "$PWD" "$T3CODE_PROJECT_ROOT" "$T3CODE_WORKTREE_PATH" "$NO_COLOR" "$FORCE_COLOR" >> results"#).await?;
    let cmd = CommandId::generate();
    dispatch(&srv, &tid, "threadSettle", &cmd).await?;
    let manager = &srv.state.pty_manager;
    let owner = ThreadId::new(tid.clone());
    until(|| path.join("results").exists() && manager.list_sessions(&owner).is_empty()).await?;
    dispatch(&srv, &tid, "threadSettle", &cmd).await?;
    dispatch(&srv, &tid, "threadSettle", &CommandId::generate()).await?;
    assert_eq!(pending(&srv), 0);
    assert_eq!(
        std::fs::read_to_string(path.join("results"))?,
        format!("{root}\n{}\n{root}\n1\n0\n", repo.display())
    );
    assert!(!repo.join("results").exists());
    assert!(!path.join("wrong").exists() && !path.join("untrusted").exists());
    dispatch(&srv, &tid, "threadUnsettle", &CommandId::generate()).await?;
    save(&srv, &tid, &rev, "echo cleanup_failed; exit 17").await?;
    dispatch(&srv, &tid, "threadSettle", &CommandId::generate()).await?;
    until(|| {
        manager
            .list_sessions(&owner)
            .iter()
            .any(|s| s.exit_code == Some(17))
    })
    .await?;
    let terminal = &manager.list_sessions(&owner)[0];
    assert!(
        manager
            .attach(&terminal.id, None, 4096)?
            .0
            .data
            .contains("cleanup_failed")
    );
    assert_eq!(pending(&srv), 0);
    Ok(())
}

#[tokio::test]
async fn queued_scripts_serialize_and_recheck_reopen_and_revision() -> Result<()> {
    let tmp = TempDir::new("cgear-settle-serial");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let srv = spawn_test_server(&tmp.path().join("server"), "Settlement").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Shells").await?;
    let (a, first) = create_worktree_thread(&client, &srv, &project, "First").await?;
    let (b, second) = create_worktree_thread(&client, &srv, &project, "Reopen").await?;
    let (c, third) = create_worktree_thread(&client, &srv, &project, "Revision").await?;
    let first = PathBuf::from(first);
    let second = PathBuf::from(second);
    let third = PathBuf::from(third);
    let rev = save(
        &srv,
        &a,
        "",
        "touch started; for n in 1 2 3 4 5 6 7 8; do test -f done && exit 0; sleep 1; done; exit 3",
    )
    .await?;
    dispatch(&srv, &a, "threadSettle", &CommandId::generate()).await?;
    until(|| first.join("started").exists()).await?;
    for tid in [&b, &c] {
        dispatch(&srv, tid, "threadSettle", &CommandId::generate()).await?;
    }
    assert_eq!(pending(&srv), 2);
    dispatch(&srv, &b, "threadUnsettle", &CommandId::generate()).await?;
    assert_eq!(pending(&srv), 1);
    save(&srv, &a, &rev, "touch changed").await?;
    std::fs::write(first.join("done"), "")?;
    until(|| pending(&srv) == 0).await?;
    for path in [&second, &third] {
        assert!(!path.join("started").exists());
        assert!(!path.join("changed").exists());
    }
    Ok(())
}

#[tokio::test]
async fn restart_recovers_unlaunched_job_once_and_skips_replaced_worktree() -> Result<()> {
    let tmp = TempDir::new("cgear-settle-restart");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let data = tmp.path().join("server");
    let srv = spawn_test_server(&data, "Settlement").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Shells").await?;
    let (tid, path) = create_worktree_thread(&client, &srv, &project, "OK").await?;
    let (other, missing) = create_worktree_thread(&client, &srv, &project, "Moved").await?;
    let marker = PathBuf::from(path).join("ran");
    save(&srv, &tid, "", "echo once >> ran").await?;
    // Simulate the commit-to-cleanup crash window without killing a real process.
    srv.state.orchestrator.set_terminal_settlement(|_, _| {});
    for id in [&tid, &other] {
        dispatch(&srv, id, "threadSettle", &CommandId::generate()).await?;
    }
    assert_eq!(pending(&srv), 2);
    assert!(!marker.exists());
    drop(srv);
    std::fs::rename(&missing, tmp.path().join("moved"))?;
    std::fs::create_dir(&missing)?;

    let restarted = spawn_test_server(&data, "Recovered").await?;
    until(|| pending(&restarted) == 0 && marker.exists()).await?;
    assert_eq!(std::fs::read_to_string(&marker)?, "once\n");
    assert!(!Path::new(&missing).join("ran").exists());
    drop(restarted);
    let again = spawn_test_server(&data, "Again").await?;
    assert_eq!(pending(&again), 0);
    assert_eq!(std::fs::read_to_string(marker)?, "once\n");
    Ok(())
}

#[tokio::test]
async fn shared_checkout_waits_for_last_independent_thread_and_rechecks_fence() -> Result<()> {
    let tmp = TempDir::new("cgear-settle-shared");
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let data = tmp.path().join("server");
    let srv = spawn_test_server(&data, "Settlement").await?;
    let client = PeerHttpClient::default();
    let project = create_project(&client, &srv, &repo, "Shells").await?;
    let (owner, root) = create_worktree_thread(&client, &srv, &project, "Owner").await?;
    let (other, _) = create_worktree_thread(&client, &srv, &project, "Other").await?;
    let (probe, probe_root) = create_worktree_thread(&client, &srv, &project, "Probe").await?;
    let (fenced, fenced_root) = create_worktree_thread(&client, &srv, &project, "Fenced").await?;
    save(&srv, &owner, "", "echo once >> ran").await?;
    // Freeze post-commit work and simulate a second independent owner sharing the checkout.
    srv.state.orchestrator.set_terminal_settlement(|_, _| {});
    for id in [&owner, &fenced, &probe] {
        dispatch(&srv, id, "threadSettle", &CommandId::generate()).await?;
    }
    assert_eq!(pending(&srv), 3);
    {
        let db = srv.state.orchestrator.db().lock().unwrap();
        db.connection().execute(
            "UPDATE threads SET workspace_json=(SELECT workspace_json FROM threads WHERE id=?1) WHERE id=?2",
            [&owner,&other])?;
        db.connection().execute(
            "UPDATE threads SET link_origin_json=?1 WHERE id=?2",
            [
                json!({"sourceEnvironmentId":"env","linkId":"peer","fenced":true}).to_string(),
                fenced,
            ],
        )?;
    }
    drop(srv);
    let srv = spawn_test_server(&data, "Recovered").await?;
    until(|| Path::new(&probe_root).join("ran").exists()).await?;
    assert_eq!(pending(&srv), 1);
    assert!(!Path::new(&fenced_root).join("ran").exists());
    let marker = Path::new(&root).join("ran");
    assert!(!marker.exists());
    dispatch(&srv, &other, "threadArchive", &CommandId::generate()).await?;
    until(|| marker.exists()).await?;
    assert_eq!(std::fs::read_to_string(marker)?, "once\n");
    assert_eq!(pending(&srv), 0);
    Ok(())
}
