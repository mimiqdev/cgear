use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, AuthScope, CommandId, CommandReceiptStatus, CreationSource, InteractionMode,
    ModelSelection, OrchestrationCommand, ProjectId, ProjectScript, ProjectScriptIcon,
    ProjectScriptOptions, ProviderInstanceId, RuntimeMode, SaveProjectScriptsRequest, ThreadId,
    WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry, SettingsStore};
use cgear_server::auth::create_invite;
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

async fn pair(
    addr: SocketAddr,
    orchestrator: &Orchestrator,
    scopes: Vec<AuthScope>,
    label: &str,
) -> String {
    let invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some(label.to_owned()),
            scopes,
            RuntimeMode::FullAccess,
            300,
        )
        .expect("create invite")
    };
    let (status, auth) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": invite.code, "deviceLabel": label })),
    )
    .await;
    assert_eq!(status, 200, "{auth}");
    auth["accessToken"]
        .as_str()
        .expect("access token")
        .to_owned()
}

fn script(
    id: &str,
    name: &str,
    command: &str,
    source: &str,
    options: ProjectScriptOptions,
) -> ProjectScript {
    ProjectScript {
        options,
        id: id.to_owned(),
        name: name.to_owned(),
        command: command.to_owned(),
        source: source.to_owned(),
    }
}

fn options(
    run_on_worktree_create: bool,
    asynchronous: Option<bool>,
    run_on_settle: Option<bool>,
) -> ProjectScriptOptions {
    ProjectScriptOptions {
        icon: ProjectScriptIcon::Play,
        run_on_worktree_create,
        run_on_settle,
        asynchronous,
        ..Default::default()
    }
}

#[tokio::test]
async fn project_scripts_get_merges_roles_preserves_checkout_and_requires_read_scope() {
    let temp = TempDir::new("cgear-b03-roles");
    let project_root = temp.path().join("project");
    let worktree_root = temp.path().join("worktree");
    std::fs::create_dir_all(&project_root).unwrap();
    std::fs::create_dir_all(&worktree_root).unwrap();
    std::fs::write(
        project_root.join(".cgear.json"),
        r#"{"scripts":[
            {"name":"repo override","command":"echo PROJECT_REPO_OVERRIDE_SECRET"},
            {"name":"Project Root Only","command":"echo PROJECT_ROOT_ONLY_SECRET","runOnWorktreeCreate":true}
        ]}"#,
    )
    .unwrap();
    std::fs::write(
        worktree_root.join(".cgear.json"),
        r#"{"scripts":[
            {"name":"Worktree Script","command":"echo WORKTREE_SECRET"},
            {"name":"repo override","command":"echo REPO_OVERRIDE_SECRET"},
            {"name":"Setup First","command":"echo SETUP_FIRST_SECRET","runOnWorktreeCreate":true},
            {"name":"Setup Second","command":"echo SETUP_SECOND_SECRET","runOnWorktreeCreate":true,"async":false},
            {"name":"Settle First","command":"echo SETTLE_FIRST_SECRET","runOnSettle":true},
            {"name":"Settle Second","command":"echo SETTLE_SECOND_SECRET","runOnSettle":true},
            {"name":"Broken","command":"echo BROKEN_SECRET","runOnSettle":"yes"}
        ]}"#,
    )
    .unwrap();

    let db = Database::open(&temp.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        ProviderRegistry::new(),
        addr,
        temp.path().join("worktrees"),
    );

    let project_id = ProjectId::new("p-b03-roles");
    let receipt = orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "B03 roles".to_owned(),
            workspace_root: project_root.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .expect("create project");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let revision = {
        let mut db = orchestrator.db().lock().expect("db lock");
        let tx = db
            .connection_mut()
            .transaction()
            .expect("settings transaction");
        let saved = SettingsStore::save_project_scripts(
            &tx,
            &project_id,
            SaveProjectScriptsRequest {
                expected_revision: String::new(),
                scripts: vec![
                    script(
                        "settings:repo-override",
                        "Repo Override",
                        "echo SETTINGS_OVERRIDE_SECRET",
                        "settings",
                        options(true, Some(false), Some(true)),
                    ),
                    script(
                        "settings:settings-extra",
                        "Settings Extra",
                        "echo SETTINGS_EXTRA_SECRET",
                        "settings",
                        options(false, None, None),
                    ),
                ],
            },
        )
        .expect("save project scripts")
        .expect("revision match");
        tx.commit().expect("commit settings");
        saved.revision
    };
    assert!(!revision.is_empty());

    for (tid, title) in [
        ("t-b03-worktree", "Worktree thread"),
        ("t-b03-root", "Project root thread"),
    ] {
        let receipt = orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: ThreadId::new(tid),
                project_id: project_id.clone(),
                title: title.to_owned(),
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
                link_origin: None,
            })
            .await
            .expect("create thread");
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    }
    {
        let db = orchestrator.db().lock().expect("db lock");
        let binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: worktree_root.to_string_lossy().into_owned(),
            branch: Some("feature".to_owned()),
            base_commit: None,
            repositories: Vec::new(),
        };
        let encoded = serde_json::to_string(&binding).expect("encode workspace");
        db.connection()
            .execute(
                "UPDATE threads SET workspace_json = ?1 WHERE id = ?2",
                rusqlite::params![encoded, "t-b03-worktree"],
            )
            .expect("set thread workspace");
    }

    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let read_token = pair(
        addr,
        &orchestrator,
        vec![AuthScope::OrchestrationRead],
        "b03-reader",
    )
    .await;
    let write_only_token = pair(
        addr,
        &orchestrator,
        vec![AuthScope::AccessWrite],
        "b03-writer",
    )
    .await;

    let (status, body) = http_request(
        addr,
        "GET",
        "/api/threads/t-b03-worktree/scripts",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let object = body.as_object().expect("snapshot object");
    assert_eq!(object.len(), 3);
    assert!(object.contains_key("revision"));
    assert!(object.contains_key("scripts"));
    assert!(object.contains_key("warnings"));
    assert_eq!(body["revision"], revision);

    let scripts = body["scripts"].as_array().expect("scripts array");
    let names: Vec<_> = scripts
        .iter()
        .map(|entry| entry["name"].as_str().expect("script name"))
        .collect();
    assert_eq!(
        names,
        vec![
            "Repo Override",
            "Settings Extra",
            "Worktree Script",
            "Setup First",
            "Setup Second",
            "Settle First",
            "Settle Second",
        ]
    );
    assert_eq!(scripts[0]["source"], "settings");
    assert_eq!(scripts[0]["command"], "echo SETTINGS_OVERRIDE_SECRET");
    assert_eq!(scripts[1]["source"], "settings");
    assert_eq!(scripts[2]["source"], "cgear");
    assert_eq!(
        scripts
            .iter()
            .filter(|entry| entry["name"]
                .as_str()
                .is_some_and(|name| name.eq_ignore_ascii_case("repo override")))
            .count(),
        1
    );

    let warnings: Vec<_> = body["warnings"]
        .as_array()
        .expect("warnings array")
        .iter()
        .map(|entry| entry.as_str().expect("warning text"))
        .collect();
    assert_eq!(
        warnings,
        vec![
            ".cgear.json: invalid script at index 6.",
            "3 scripts enable setup; only the first enabled script, \"Repo Override\", is selected (setup waits for it to exit).",
            "3 scripts enable settle; only the first enabled script, \"Repo Override\", is selected.",
        ]
    );
    let warning_text = warnings.join("\n");
    for leaked in [
        "SETTINGS_OVERRIDE_SECRET",
        "SETTINGS_EXTRA_SECRET",
        "WORKTREE_SECRET",
        "REPO_OVERRIDE_SECRET",
        "SETUP_FIRST_SECRET",
        "SETUP_SECOND_SECRET",
        "SETTLE_FIRST_SECRET",
        "SETTLE_SECOND_SECRET",
        "BROKEN_SECRET",
        "PROJECT_ROOT_ONLY_SECRET",
        "PROJECT_REPO_OVERRIDE_SECRET",
    ] {
        assert!(
            !warning_text.contains(leaked),
            "warning leaked {leaked}: {warning_text}"
        );
    }

    let (status, root_body) = http_request(
        addr,
        "GET",
        "/api/threads/t-b03-root/scripts",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{root_body}");
    assert_eq!(root_body["revision"], revision);
    let root_names: Vec<_> = root_body["scripts"]
        .as_array()
        .expect("root scripts")
        .iter()
        .map(|entry| entry["name"].as_str().expect("root script name"))
        .collect();
    assert_eq!(
        root_names,
        vec!["Repo Override", "Settings Extra", "Project Root Only"]
    );
    assert_eq!(
        root_body["warnings"],
        json!([
            "2 scripts enable setup; only the first enabled script, \"Repo Override\", is selected (setup waits for it to exit).",
        ])
    );

    let (status, _) = http_request(
        addr,
        "GET",
        "/api/threads/t-b03-worktree/scripts",
        None,
        None,
    )
    .await;
    assert_eq!(status, 401);
    let (status, denied) = http_request(
        addr,
        "GET",
        "/api/threads/t-b03-worktree/scripts",
        Some(&write_only_token),
        None,
    )
    .await;
    assert_eq!(status, 403, "{denied}");
    let (status, missing) = http_request(
        addr,
        "GET",
        "/api/threads/t-b03-missing/scripts",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 404, "{missing}");
    assert!(
        missing["message"]
            .as_str()
            .is_some_and(|message| message.contains("t-b03-missing")),
        "{missing}"
    );

    server_handle.abort();
}
