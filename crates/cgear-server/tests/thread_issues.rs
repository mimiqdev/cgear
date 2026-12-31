use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentDescriptor, EnvironmentId,
    InteractionMode, IssueLinkSource, LinkOrigin, ModelSelection, OrchestrationCommand,
    PairingExchangeRequest, PeerLinkId, ProjectId, ProviderInstanceId, RunId, RuntimeMode,
    ThreadId, WorkspaceMode,
};
use cgear_core::projection::ProjectionStore;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::{AppState, McpRunScope, OrchestratorMcpService, PrWatcher, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{id}", std::process::id()));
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

struct EnvGuard {
    key: &'static str,
    prev: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, val: &str) -> Self {
        let prev = std::env::var(key).ok();
        unsafe { std::env::set_var(key, val) };
        Self { key, prev }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        unsafe {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

fn init_git_repo(dir: &Path) {
    for args in [
        &["init", "-b", "main"][..],
        &["remote", "add", "origin", "git@github.com:acme/studio.git"][..],
        &["config", "user.email", "dev@example.com"][..],
        &["config", "user.name", "Dev"][..],
    ] {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git");
        assert!(out.status.success(), "git {:?} failed", args);
    }
}

fn install_fake_gh(dir: &Path) -> EnvGuard {
    let script = dir.join("fake-gh");
    std::fs::write(
        &script,
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "api" && "${2:-}" == "-X" && "$3" == "POST" ]]; then
  cat > /dev/null
  echo '{"id":900,"user":{"login":"agent"},"body":"Comment posted","created_at":"2026-12-25T05:00:00Z","html_url":"https://github.com/acme/studio/issues/42#issuecomment-900"}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == "repos/acme/studio/issues/42" ]]; then
  echo '{"number":42,"title":"Add issue panel","state":"open","html_url":"https://github.com/acme/studio/issues/42","user":{"login":"alice"},"labels":[{"name":"enhancement"}],"assignees":[{"login":"bob"}],"body":"Detailed body","created_at":"2026-12-24T00:00:00Z","updated_at":"2026-12-25T00:00:00Z","closed_at":null,"comments":1}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == repos/acme/studio/issues/42/comments* ]]; then
  echo '[{"id":10,"user":{"login":"bob"},"body":"Working on it","created_at":"2026-12-24T12:00:00Z"}]'
  exit 0
fi
if [[ "$1" == "issue" && "$2" == "list" ]]; then
  echo '[{"number":42,"title":"Add issue panel","state":"OPEN","url":"https://github.com/acme/studio/issues/42","author":{"login":"alice"},"assignees":[{"login":"bob"}],"labels":[{"name":"enhancement"}],"updatedAt":"2026-12-25T00:00:00Z","comments":[]}]'
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
"#,
    )
    .expect("write fake gh");
    let mut perms = std::fs::metadata(&script).expect("meta").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).expect("chmod");
    EnvGuard::set("CGEAR_GH_BIN", script.to_str().unwrap())
}

async fn http_json(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: &str,
    body: Option<&Value>,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\nAuthorization: Bearer {bearer}\r\n"
    );
    if body.is_some() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    req.push_str("\r\n");
    if body.is_some() {
        req.push_str(&payload);
    }
    stream.write_all(req.as_bytes()).await.expect("write");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).await.expect("read");
    let (head, body_str) = raw.split_once("\r\n\r\n").expect("split http");
    let status: u16 = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let json = serde_json::from_str(body_str).unwrap_or(Value::Null);
    (status, json)
}

async fn setup_thread(
    orchestrator: &Orchestrator,
    repo_dir: &Path,
    link_origin: Option<LinkOrigin>,
) -> (ProjectId, ThreadId) {
    let project_id = ProjectId::generate();
    let thread_id = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Issues Project".to_owned(),
            workspace_root: repo_dir.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .expect("project create");
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Issues Thread".to_owned(),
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
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin,
            output_schema: None,
        })
        .await
        .expect("thread create");
    (project_id, thread_id)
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

#[tokio::test]
async fn mcp_and_http_issue_lifecycle_and_guards() {
    let temp = TempDir::new("cgear-thread-issues-e2e");
    let repo_dir = temp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    init_git_repo(&repo_dir);
    let _gh_guard = install_fake_gh(temp.path());

    let db = Database::open(&temp.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "issues-test".to_owned(),
            ..Default::default()
        },
    );
    let registry = make_registry();
    let (_project_id, thread_id) = setup_thread(&orchestrator, &repo_dir, None).await;
    let project_id = orchestrator
        .get_thread_shell(&thread_id)
        .unwrap()
        .unwrap()
        .project_id
        .expect("project_id");

    let scope = McpRunScope {
        parent_thread_id: thread_id.clone(),
        parent_run_id: RunId::generate(),
            session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let mcp = OrchestratorMcpService::new(orchestrator.clone(), registry.clone(), scope.clone())
        .with_pr_watcher(PrWatcher::new());

    // 1. Deferred discovery via tool_search
    let search = mcp
        .call_tool("tool_search", &json!({ "query": "issue" }))
        .await
        .expect("tool_search issue");
    let names: Vec<&str> = search["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "link_issue",
        "unlink_issue",
        "issue_read",
        "issue_list",
        "issue_comment",
    ] {
        assert!(names.contains(&expected), "missing {expected} in {names:?}");
    }

    // 2. MCP read, list, comment, link (idempotent), unlink
    let list_res = mcp
        .call_tool("issue_list", &json!({ "state": "open", "limit": 10 }))
        .await
        .expect("issue_list");
    assert_eq!(list_res["issues"].as_array().unwrap().len(), 1);

    let read_res = mcp
        .call_tool("issue_read", &json!({ "reference": "#42" }))
        .await
        .expect("issue_read");
    assert_eq!(read_res["number"], 42);
    assert_eq!(read_res["title"], "Add issue panel");
    assert_eq!(read_res["comments"].as_array().unwrap().len(), 1);

    let comment_res = mcp
        .call_tool("issue_comment", &json!({ "number": 42, "body": "Hello!" }))
        .await
        .expect("issue_comment");
    assert_eq!(comment_res["comment"]["id"], "900");

    let mut shell_sub = orchestrator.subscribe_shell(None).expect("subscribe shell");

    let link_res = mcp
        .call_tool("link_issue", &json!({ "number": 42 }))
        .await
        .expect("link_issue");
    assert_eq!(link_res["alreadyLinked"], false);
    assert_eq!(link_res["issue"]["source"], "agent");

    let link_again = mcp
        .call_tool("link_issue", &json!({ "reference": "acme/studio#42" }))
        .await
        .expect("link_issue idempotent");
    assert_eq!(link_again["alreadyLinked"], true);

    // Verify persisted in thread_issues and hydrated on ThreadShell
    let shell = orchestrator
        .get_thread_shell(&thread_id)
        .expect("shell")
        .expect("some shell");
    assert_eq!(shell.issues.len(), 1);
    assert_eq!(shell.issues[0].number, 42);
    assert_eq!(shell.issues[0].source, IssueLinkSource::Agent);

    // Verify WS shell stream emitted threadUpdated with the linked issue
    let mut saw_issue_event = false;
    for _ in 0..8 {
        if let Ok(Some(msg)) =
            tokio::time::timeout(std::time::Duration::from_millis(200), shell_sub.recv()).await
        {
            if let cgear_contracts::ShellStreamMessage::ThreadUpserted { thread, .. } = msg
                && thread.id == thread_id
                && thread.issues.len() == 1
            {
                saw_issue_event = true;
                break;
            }
        }
    }
    assert!(saw_issue_event, "expected ThreadUpdated with linked issue");

    let unlink_res = mcp
        .call_tool("unlink_issue", &json!({ "number": 42 }))
        .await
        .expect("unlink_issue");
    assert_eq!(unlink_res["wasLinked"], true);

    let unlink_again = mcp
        .call_tool("unlink_issue", &json!({ "number": 42 }))
        .await
        .expect("unlink_issue second");
    assert_eq!(unlink_again["wasLinked"], false);

    // 3. Guard: fenced peer link rejects write tools
    let fenced_origin = LinkOrigin {
        link_id: PeerLinkId::new("lnk_fenced"),
        source_environment_id: EnvironmentId::new("env_remote"),
        fenced: true,
        source_topic_id: None,
    };
    let (_fenced_pid, fenced_tid) =
        setup_thread(&orchestrator, &repo_dir, Some(fenced_origin)).await;
    let fenced_mcp = OrchestratorMcpService::new(
        orchestrator.clone(),
        registry.clone(),
        McpRunScope {
            parent_thread_id: fenced_tid.clone(),
            parent_run_id: RunId::generate(),
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    )
    .with_pr_watcher(PrWatcher::new());
    for tool in ["link_issue", "unlink_issue", "issue_comment"] {
        let err = fenced_mcp
            .call_tool(tool, &json!({ "number": 42, "body": "blocked" }))
            .await
            .expect_err("fenced must fail");
        assert_eq!(err.code, "forbidden", "expected forbidden for {tool}");
    }

    // 4. Guard: archived thread rejects write tools
    orchestrator
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("archive");
    for tool in ["link_issue", "unlink_issue", "issue_comment"] {
        let err = mcp
            .call_tool(tool, &json!({ "number": 42, "body": "blocked" }))
            .await
            .expect_err("archived must fail");
        assert_eq!(err.code, "forbidden", "expected forbidden for {tool}");
    }
    orchestrator
        .dispatch(OrchestrationCommand::ThreadUnarchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("unarchive");

    // 5. HTTP endpoints & AuthScope enforcement
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("wt"),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let (read_token, operate_token) = {
        let mut db = orchestrator.db().lock().expect("lock db");
        let env_descriptor = EnvironmentDescriptor {
            environment_id: EnvironmentId::new("env_test"),
            name: "test".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION,
            listen_addr: addr.to_string(),
            requires_pairing: true,
            server_public_key: None,
            providers: vec![],
        };
        let ro_inv = create_invite(
            &mut db,
            Some("ro".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::ApprovalRequired,
            60,
        )
        .expect("ro invite");
        let ro_sess = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: ro_inv.code,
                device_label: "ro-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_descriptor.clone(),
        )
        .expect("ro exchange");

        let op_inv = create_invite(
            &mut db,
            Some("op".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            RuntimeMode::FullAccess,
            60,
        )
        .expect("op invite");
        let op_sess = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: op_inv.code,
                device_label: "op-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_descriptor,
        )
        .expect("op exchange");
        (ro_sess.access_token, op_sess.access_token)
    };

    // Read-only cannot POST/DELETE/comment
    let (st, _) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/issues"),
        &read_token,
        Some(&json!({ "reference": "#42" })),
    )
    .await;
    assert_eq!(st, 403);

    // Operate can link manually
    let (st, body) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/issues"),
        &operate_token,
        Some(&json!({ "reference": "#42" })),
    )
    .await;
    assert_eq!(st, 200, "POST issue failed: {body}");
    assert_eq!(body["issue"]["source"], "manual");
    assert_eq!(body["alreadyLinked"], false);

    // Read scope can GET list, detail, and project issues
    let (st, body) = http_json(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}/issues"),
        &read_token,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(body["issues"].as_array().unwrap().len(), 1);

    let (st, body) = http_json(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}/issues/42"),
        &read_token,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(body["title"], "Add issue panel");

    let (st, body) = http_json(
        addr,
        "GET",
        &format!("/api/projects/{project_id}/issues?state=open&limit=10"),
        &read_token,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(body["issues"].as_array().unwrap().len(), 1);

    // Comment via HTTP
    let (st, body) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/issues/42/comments"),
        &operate_token,
        Some(&json!({ "body": "From UI" })),
    )
    .await;
    assert_eq!(st, 200, "comment failed: {body}");
    assert_eq!(body["id"], "900");

    // Delete via HTTP
    let (st, body) = http_json(
        addr,
        "DELETE",
        &format!("/api/threads/{thread_id}/issues"),
        &operate_token,
        Some(&json!({ "host": "github.com", "repository": "acme/studio", "number": 42 })),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(body["wasLinked"], true);

    let db = orchestrator.db().lock().expect("lock");
    assert!(ProjectionStore::list_thread_issues(db.connection(), &thread_id).unwrap().is_empty());

    server.abort();
}
