use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, CommandId, CreationSource, InteractionMode, ModelSelection, OrchestrationCommand,
    ProviderInstanceId, RunId, RuntimeMode, ThreadId,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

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

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let body_text = body.map(|value| value.to_string());
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(token) = bearer {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(ref text) = body_text {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            text.len()
        ));
    }
    request.push_str("\r\n");
    if let Some(ref text) = body_text {
        request.push_str(text);
    }
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read response");
    let split_idx = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("http header separator");
    let head = String::from_utf8_lossy(&buf[..split_idx]);
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status");
    let json: Value = serde_json::from_slice(&buf[split_idx + 4..]).expect("json body");
    (status, json)
}

#[tokio::test]
async fn workspace_search_and_git_http_routes() {
    let temp = TempDir::new("cgear-workspace-http-it");
    let db = Database::open(&temp.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();

    let invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("workspace-http-test".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            300,
        )
        .expect("create invite")
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let (status, auth) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": invite.code, "deviceLabel": "test" })),
    )
    .await;
    assert_eq!(status, 200);
    let token = auth["accessToken"].as_str().unwrap().to_owned();

    // POST /api/projects/scratch creates and then reuses the same project.
    let (status, scratch1) = http_request(
        addr,
        "POST",
        "/api/projects/scratch",
        Some(&token),
        Some(&json!({ "name": "My Scratch Pad" })),
    )
    .await;
    assert_eq!(status, 200, "{scratch1}");
    let project_id = scratch1["project"]["id"].as_str().unwrap().to_owned();
    let ws_root = PathBuf::from(scratch1["project"]["workspaceRoot"].as_str().unwrap());
    assert!(ws_root.is_dir());
    assert!(ws_root.ends_with("scratch/my-scratch-pad"));

    let (status, scratch2) = http_request(
        addr,
        "POST",
        "/api/projects/scratch",
        Some(&token),
        Some(&json!({ "name": "My Scratch Pad" })),
    )
    .await;
    assert_eq!(status, 200, "{scratch2}");
    assert_eq!(scratch2["project"]["id"].as_str(), Some(project_id.as_str()));

    // Populate workspace files and scripts.
    std::fs::create_dir_all(ws_root.join("src")).unwrap();
    std::fs::write(
        ws_root.join("src/hello.rs"),
        "fn main() { let Foo = 1; let fooBar = 2; let foo = 3; }\n",
    )
    .unwrap();
    std::fs::write(
        ws_root.join(".cgear.json"),
        r#"{"scripts":[{"name":"Test","command":"cargo test"}]}"#,
    )
    .unwrap();

    // GET /api/fs/browse
    let (status, browse) = http_request(
        addr,
        "GET",
        &format!("/api/fs/browse?path={}", ws_root.to_string_lossy()),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{browse}");
    assert_eq!(browse["entries"][0]["name"], "src");
    assert_eq!(browse["entries"][0]["isDir"], true);

    // Create a thread in the scratch project with searchable text.
    let tid = ThreadId::new("t-p3-search");
    let receipt = orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            project_id: Some(cgear_contracts::ProjectId::new(project_id.clone())),
            title: "Ergonomics smoke thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "test".to_owned(),
                options: Vec::new(),
            },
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
        .expect("create thread");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);

    let receipt = orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            run_id: RunId::generate(),
            text: "Checking CobaltCompass integration".to_owned(),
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
        .await
        .expect("send message");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);

    // GET /api/threads/search (must not collide with /api/threads/{thread_id})
    let (status, search) = http_request(
        addr,
        "GET",
        &format!("/api/threads/search?q=cobaltcompass&projectId={project_id}&limit=10"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{search}");
    assert_eq!(search["hits"].as_array().unwrap().len(), 1);
    assert_eq!(search["hits"][0]["threadId"], tid.as_str());
    assert!(search["hits"][0]["snippet"]
        .as_str()
        .unwrap()
        .contains("CobaltCompass"));

    // GET /api/threads/{id}/files/entries
    let (status, entries) = http_request(
        addr,
        "GET",
        "/api/threads/t-p3-search/files/entries?query=hello&limit=80",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{entries}");
    assert_eq!(entries["truncated"], false);
    assert_eq!(entries["matches"][0]["path"], "src/hello.rs");

    std::fs::write(ws_root.join("src/icon.ICNS"), b"image fixture").unwrap();
    std::fs::write(ws_root.join("src/photo.PNG"), b"image fixture").unwrap();
    for (filter, path, truncated) in [
        ("kind=directory&query=src", "src", false),
        ("kind=file&query=hello", "src/hello.rs", false),
        ("kind=directory&imageOnly=true&query=icon", "src/icon.ICNS", false),
        ("imageOnly=true&limit=1", "src/icon.ICNS", true),
    ] {
        let (status, page) = http_request(addr, "GET",
            &format!("/api/threads/t-p3-search/files/entries?{filter}"), Some(&token), None).await;
        assert_eq!(status, 200, "{page}");
        assert_eq!(page["matches"].as_array().unwrap().len(), 1);
        assert_eq!(page["matches"][0]["path"], path);
        assert_eq!(page["truncated"], truncated);
    }
    std::fs::remove_file(ws_root.join("src/icon.ICNS")).unwrap();
    std::fs::remove_file(ws_root.join("src/photo.PNG")).unwrap();

    // GET /api/threads/{id}/files/search with caseSensitive & wholeWord
    let (status, cs_hits) = http_request(
        addr,
        "GET",
        "/api/threads/t-p3-search/files/search?q=foo&caseSensitive=true&wholeWord=true",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{cs_hits}");
    assert_eq!(cs_hits["truncated"], false);
    assert_eq!(cs_hits["matches"].as_array().unwrap().len(), 1);
    assert!(
        !cs_hits["matches"][0]["matchRanges"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // A full UI window can be followed by four more without a second scan.
    for index in 0..5 {
        std::fs::write(ws_root.join(format!("window-{index}")), "WindowHit\n".repeat(100)).unwrap();
    }
    for overflow in [false, true] {
        if overflow {
            std::fs::write(ws_root.join("window-extra"), "WindowHit").unwrap();
        }
        let (status, hits) = http_request(
            addr,
            "GET",
            "/api/threads/t-p3-search/files/search?q=WindowHit",
            Some(&token),
            None,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(hits["matches"].as_array().unwrap().len(), 500);
        assert_eq!(hits["truncated"], overflow);
    }

    // GET /api/threads/{id}/files/search with regex=true and invalid regex
    let (status, regex_hits) = http_request(
        addr,
        "GET",
        "/api/threads/t-p3-search/files/search?q=let%20foo%5Cw*&caseSensitive=true&regex=true",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{regex_hits}");
    assert_eq!(regex_hits["truncated"], false);
    assert_eq!(regex_hits["matches"].as_array().unwrap().len(), 1);

    let (status, regex_err) = http_request(
        addr,
        "GET",
        "/api/threads/t-p3-search/files/search?q=(unclosed&regex=true",
        Some(&token),
        None,
    )
    .await;
    assert!(regex_hits.get("regexFallbackError").is_none());
    assert_eq!(status, 200, "{regex_err}");
    assert_eq!(regex_err["matches"], json!([]));
    assert!(regex_err["regexFallbackError"]
        .as_str()
        .unwrap_or("")
        .contains("invalid regex"));

    // The user saw a branch that no longer matches the scratch checkout.
    // Reject before invoking push, even when no remote has been configured.
    let (status, stale) = http_request(
        addr,
        "POST",
        "/api/threads/t-p3-search/vcs/push",
        Some(&token),
        Some(&json!({"expectedBranch":"previous-branch","setUpstream":true})),
    )
    .await;
    assert_eq!(status, 400, "{stale}");
    assert!(stale.to_string().contains("Branch changed before push"));

    // Exercise the wire field with an unrelated staged file so silently dropping
    // filePaths would commit the wrong content and fail this assertion.
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .current_dir(&ws_root)
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap()
    };
    git(&["init", "-q"]);
    git(&["config", "commit.gpgsign", "false"]);
    git(&["config", "core.hooksPath", ".git/empty-hooks"]);
    git(&["add", "src/hello.rs"]);
    std::fs::write(ws_root.join("chosen*.txt"), "literal").unwrap();
    std::fs::write(ws_root.join("chosen2.txt"), "neighbor").unwrap();
    let (status, selected) = http_request(
        addr,
        "POST",
        "/api/threads/t-p3-search/vcs/stacked-action",
        Some(&token),
        Some(&json!({"action":"commit","message":"selected","stageAll":false,
            "filePaths":["chosen*.txt"], "actionId":"selected-commit"})),
    ).await;
    assert_eq!(status, 200, "{selected}");
    assert_eq!(selected["ok"], true, "{selected}");
    assert_eq!(git(&["ls-tree", "-r", "--name-only", "HEAD"]), "chosen*.txt\n");
    assert_eq!(git(&["diff", "--cached", "--name-only"]), "src/hello.rs\n");

    // POST /api/threads/{id}/create-project reuses matching canonical project root
    let (status, from_thread_existing) = http_request(
        addr,
        "POST",
        "/api/threads/t-p3-search/create-project",
        Some(&token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, 200, "{from_thread_existing}");
    assert_eq!(
        from_thread_existing["project"]["id"].as_str(),
        Some(project_id.as_str())
    );

    // POST /api/threads/{id}/create-project creates a new project for a distinct worktree root
    let derived_dir = temp.path().join("derived-worktree");
    std::fs::create_dir_all(&derived_dir).unwrap();
    let derived_canonical = std::fs::canonicalize(&derived_dir).unwrap();
    let wt_tid = ThreadId::new("t-p3-wt");
    let wt_receipt = orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: wt_tid.clone(),
            project_id: Some(cgear_contracts::ProjectId::new(project_id.clone())),
            title: "Worktree thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "test".to_owned(),
                options: Vec::new(),
            },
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
        .expect("create worktree thread");
    assert_eq!(wt_receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);
    {
        let mut db = orchestrator.db().lock().expect("db lock");
        db.transaction::<_, anyhow::Error, _>(|tx| {
            let mut wt_thread = cgear_core::ProjectionStore::get_thread_shell(tx, &wt_tid)?
                .unwrap();
            wt_thread.workspace = Some(cgear_contracts::WorkspaceBinding {
                mode: cgear_contracts::WorkspaceMode::Worktree,
                backend: cgear_contracts::WorkspaceBackendKind::GitWorktree,
                root_path: derived_canonical.to_string_lossy().into_owned(),
                branch: Some("feat/derived".to_owned()),
                base_commit: None,
                repositories: Vec::new(),
                layerfs: None,
            });
            cgear_core::ProjectionStore::upsert_thread(tx, &wt_thread)?;
            Ok(())
        })
        .expect("persist wt binding");
    }
    let (status, from_thread_new) = http_request(
        addr,
        "POST",
        "/api/threads/t-p3-wt/create-project",
        Some(&token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, 200, "{from_thread_new}");
    let new_project_id = from_thread_new["project"]["id"].as_str().unwrap();
    assert_ne!(new_project_id, project_id.as_str());
    assert_eq!(
        from_thread_new["project"]["title"].as_str(),
        Some("derived-worktree")
    );
    assert_eq!(
        from_thread_new["project"]["workspaceRoot"].as_str(),
        Some(derived_canonical.to_string_lossy().as_ref())
    );

    // ProjectUpdate clears default_model_selection when clear_default_model is true
    let set_model = orchestrator
        .dispatch(OrchestrationCommand::ProjectUpdate {
            command_id: CommandId::generate(),
            project_id: cgear_contracts::ProjectId::new(project_id.clone()),
            title: None,
            default_model_selection: Some(ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "test-model".to_owned(),
                options: Vec::new(),
            }),
            clear_default_model: false,
        })
        .await
        .expect("set project default model");
    assert_eq!(set_model.status, cgear_contracts::CommandReceiptStatus::Accepted);
    assert!(
        orchestrator
            .get_project_shell(&cgear_contracts::ProjectId::new(project_id.clone()))
            .expect("get project")
            .unwrap()
            .default_model_selection
            .is_some()
    );

    let clear_model = orchestrator
        .dispatch(OrchestrationCommand::ProjectUpdate {
            command_id: CommandId::generate(),
            project_id: cgear_contracts::ProjectId::new(project_id.clone()),
            title: None,
            default_model_selection: None,
            clear_default_model: true,
        })
        .await
        .expect("clear project default model");
    assert_eq!(clear_model.status, cgear_contracts::CommandReceiptStatus::Accepted);
    assert!(
        orchestrator
            .get_project_shell(&cgear_contracts::ProjectId::new(project_id.clone()))
            .expect("get project")
            .unwrap()
            .default_model_selection
            .is_none()
    );

    // GET /api/threads/{id}/scripts
    let (status, scripts) = http_request(
        addr,
        "GET",
        "/api/threads/t-p3-search/scripts",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{scripts}");
    assert_eq!(scripts["scripts"][0]["name"], "Test");
    assert_eq!(scripts["scripts"][0]["command"], "cargo test");
    assert_eq!(scripts["scripts"][0]["source"], "cgear");

    assert_eq!(scripts["revision"], "");
    let path = "/api/threads/t-p3-search/scripts";
    let entry = json!({"id":"settings:test", "source":"settings", "name":"TEST",
                       "command":"echo override", "icon":"test", "runOnWorktreeCreate":false});
    let change = json!({"expectedRevision":"", "scripts":[entry]});
    let reader = create_invite(
        &mut orchestrator.db().lock().unwrap(), None,
        vec![cgear_contracts::AuthScope::OrchestrationRead], RuntimeMode::FullAccess, 300,
    ).unwrap();
    let (_, session) = http_request(addr, "POST", "/api/pairing/exchange", None,
        Some(&json!({"code":reader.code, "deviceLabel":"scripts-reader"}))).await;
    let read_token = session["accessToken"].as_str().unwrap();
    assert_eq!(http_request(addr, "POST", path, Some(read_token), Some(&change)).await.0, 403);

    let mut duplicate = entry.clone();
    duplicate["id"] = json!("settings:other");
    duplicate["name"] = json!("test");
    for invalid in [
        json!({"expectedRevision":"", "scripts":[entry,duplicate]}),
        json!({"expectedRevision":"", "scripts":[entry,entry]}),
        json!({"expectedRevision":"", "scripts":[scripts["scripts"][0]]}),
        json!({"expectedRevision":"", "scripts":[entry], "projectId":new_project_id}),
    ] {
        assert_eq!(http_request(addr, "POST", path, Some(&token), Some(&invalid)).await.0, 400);
    }
    let (a, b) = tokio::join!(
        http_request(addr, "POST", path, Some(&token), Some(&change)),
        http_request(addr, "POST", path, Some(&token), Some(&change))
    );
    assert!(matches!((a.0, b.0), (200, 409) | (409, 200)), "{a:?} {b:?}");
    let (status, merged) = http_request(addr, "GET", path, Some(read_token), None).await;
    assert_eq!(status, 200);
    assert_eq!(merged["scripts"][0], entry);
    assert_ne!(merged["revision"], "");
    assert_eq!(merged["scripts"].as_array().unwrap().iter().filter(|s| s["name"].as_str().unwrap().eq_ignore_ascii_case("Test")).count(), 1);
    let (_, same_project) = http_request(addr, "GET", "/api/threads/t-p3-wt/scripts", Some(&token), None).await;
    assert_eq!(same_project["revision"], merged["revision"]);
    assert_eq!(same_project["scripts"][0], entry);
    let other = cgear_core::SettingsStore::get_project_scripts(
        orchestrator.db().lock().unwrap().connection(), &cgear_contracts::ProjectId::new(new_project_id),
    ).unwrap();
    assert!(other.scripts.is_empty());
    let owner = cgear_contracts::ProjectId::new(project_id);
    {
        let reopened = Database::open(temp.path().join("cgear.db")).unwrap();
        let persisted = cgear_core::SettingsStore::get_project_scripts(reopened.connection(), &owner).unwrap();
        assert_eq!(persisted.revision, merged["revision"]);
        assert_eq!(persisted.scripts[0].command, "echo override");
    }
    let clear = json!({"expectedRevision":merged["revision"], "scripts":[]});
    assert_eq!(http_request(addr, "POST", path, Some(&token), Some(&clear)).await.0, 200);
    let (_, restored) = http_request(addr, "GET", path, Some(&token), None).await;
    assert_eq!(restored["scripts"], scripts["scripts"]);
    assert_eq!(http_request(addr, "POST", path, Some(&token), Some(&change)).await.0, 409);

    let deletion = orchestrator.dispatch(OrchestrationCommand::ProjectDelete {
        command_id: CommandId::generate(),
        project_id: owner.clone(),
    }).await.unwrap();
    assert_eq!(deletion.status, cgear_contracts::CommandReceiptStatus::Accepted);
    let deleted = cgear_core::SettingsStore::get_project_scripts(
        orchestrator.db().lock().unwrap().connection(), &owner,
    ).unwrap();
    assert!(deleted.revision.is_empty());
    assert_eq!(http_request(addr, "POST", path, Some(&token), Some(&change)).await.0, 404);

    server_handle.abort();
}
