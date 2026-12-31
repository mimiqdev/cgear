use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::extract::Query;
use axum::routing::get;
use axum::{Json, Router};
use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentDescriptor, EnvironmentId, ForgeKind,
    InteractionMode, IssueLinkSource, IssueState, IsoDateTime, ModelSelection,
    OrchestrationCommand, PairingExchangeRequest, ProjectId, ProviderInstanceId,
    PullRequestLinkSource, RuntimeMode, ThreadId, ThreadIssueLink, WorkspaceMode,
};
use cgear_core::projection::ProjectionStore;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::{AppState, start_server};
use serde::Deserialize;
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

fn init_git_repo_with_remote(dir: &Path, remote_url: &str) {
    for args in [
        &["init", "-b", "main"][..],
        &["remote", "add", "origin", remote_url][..],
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
cwd="$(pwd)"
if [[ "$cwd" == *fail-proj* ]]; then
  echo "HTTP 401: Bad credentials" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  state="open"
  search=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --state) state="$2"; shift 2 ;;
      --search) search="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  if [[ "$state" == "open" ]]; then
    if [[ -n "$search" && "$search" != *"refactor"* ]]; then
      echo '[]'
    else
      echo '[{"number":101,"title":"Refactor inbox API","url":"https://github.com/acme/alpha/pull/101","state":"OPEN","isDraft":false,"headRefName":"feat/inbox","baseRefName":"main","reviewDecision":"APPROVED","statusCheckRollup":[{"name":"ci","conclusion":"SUCCESS"}],"updatedAt":"2026-12-25T12:00:00Z","author":{"login":"alice"},"additions":42,"deletions":7,"changedFiles":3}]'
    fi
    exit 0
  fi
  if [[ "$state" == "merged" ]]; then
    echo '[{"number":99,"title":"Old merged PR","url":"https://github.com/acme/alpha/pull/99","state":"MERGED","isDraft":false,"headRefName":"old/merged","baseRefName":"main","reviewDecision":"APPROVED","statusCheckRollup":[],"updatedAt":"2026-12-20T10:00:00Z","author":{"login":"bob"},"additions":10,"deletions":2,"changedFiles":1}]'
    exit 0
  fi
  echo '[]'
  exit 0
fi
if [[ "$1" == "issue" && "$2" == "list" ]]; then
  state="open"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --state) state="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  if [[ "$state" == "open" ]]; then
    echo '[{"number":7,"title":"Fix sidebar flicker","state":"OPEN","url":"https://github.com/acme/alpha/issues/7","author":{"login":"carol"},"assignees":["alice"],"labels":[{"name":"bug"}],"updatedAt":"2026-12-25T11:30:00Z","comments":[{}]}]'
    exit 0
  fi
  echo '[]'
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

#[derive(Deserialize)]
struct ForgejoQuery {
    #[serde(default)]
    state: Option<String>,
}

async fn start_mock_forgejo() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/api/v1/repos/org/beta/pulls",
            get(|Query(q): Query<ForgejoQuery>| async move {
                let state = q.state.unwrap_or_else(|| "open".to_owned());
                if state == "closed" {
                    Json(json!([
                        {
                            "number": 202,
                            "title": "Merged Forgejo PR",
                            "html_url": "https://forgejo.example/org/beta/pulls/202",
                            "state": "closed",
                            "merged": true,
                            "draft": false,
                            "head": { "ref": "feat/merge" },
                            "base": { "ref": "main" },
                            "user": { "login": "dave" },
                            "updated_at": "2026-12-24T09:00:00Z"
                        },
                        {
                            "number": 203,
                            "title": "Closed unmerged PR",
                            "html_url": "https://forgejo.example/org/beta/pulls/203",
                            "state": "closed",
                            "merged": false,
                            "draft": false,
                            "head": { "ref": "abandoned" },
                            "base": { "ref": "main" },
                            "user": { "login": "dave" },
                            "updated_at": "2026-12-23T09:00:00Z"
                        }
                    ]))
                } else {
                    Json(json!([
                        {
                            "number": 201,
                            "title": "Add Forgejo theme",
                            "html_url": "https://forgejo.example/org/beta/pulls/201",
                            "state": "open",
                            "merged": false,
                            "draft": true,
                            "head": { "ref": "feat/theme" },
                            "base": { "ref": "main" },
                            "user": { "login": "eve" },
                            "updated_at": "2026-12-25T13:00:00Z",
                            "additions": 15,
                            "deletions": 3,
                            "changed_files": 2
                        }
                    ]))
                }
            }),
        )
        .route(
            "/api/v1/repos/org/beta/issues",
            get(|Query(q): Query<ForgejoQuery>| async move {
                let state = q.state.unwrap_or_else(|| "open".to_owned());
                if state == "open" {
                    Json(json!([
                        {
                            "number": 55,
                            "title": "Forgejo dark mode bug",
                            "html_url": "https://forgejo.example/org/beta/issues/55",
                            "state": "open",
                            "labels": [{ "name": "ui" }],
                            "assignees": [{ "login": "eve" }],
                            "user": { "login": "frank" },
                            "updated_at": "2026-12-25T12:30:00Z",
                            "comments": 2
                        },
                        {
                            "number": 201,
                            "title": "Not an issue",
                            "pull_request": { "merged": false },
                            "state": "open"
                        }
                    ]))
                } else {
                    Json(json!([]))
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind forgejo");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, handle)
}

async fn http_json(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(tok) = bearer {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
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

async fn create_project(
    orchestrator: &Orchestrator,
    id: &str,
    title: &str,
    root: &Path,
) {
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::new(format!("cmd-proj-{id}")),
            project_id: ProjectId::new(id),
            title: title.to_owned(),
            workspace_root: root.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .expect("create project");
}

async fn create_thread(orchestrator: &Orchestrator, project_id: &str, thread_id: &str, title: &str) {
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::new(format!("cmd-thread-{thread_id}")),
            thread_id: ThreadId::new(thread_id),
            project_id: Some(ProjectId::new(project_id)),
            title: title.to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi-default"),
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
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create thread");
}

#[tokio::test]
async fn global_pull_requests_and_issues_inbox_endpoints() {
    let tmp = TempDir::new("cgear-inbox-test");
    let gh_guard = install_fake_gh(tmp.path());
    let (forgejo_addr, forgejo_task) = start_mock_forgejo().await;
    let forgejo_url = format!("http://{forgejo_addr}");
    let forgejo_guard = EnvGuard::set("CGEAR_FORGEJO_API_BASE", &format!("{forgejo_url}/api/v1"));

    let gh_dir = tmp.path().join("alpha-repo");
    let fj_dir = tmp.path().join("beta-repo");
    let plain_dir = tmp.path().join("plain-dir");
    let fail_dir = tmp.path().join("fail-proj");
    std::fs::create_dir_all(&gh_dir).unwrap();
    std::fs::create_dir_all(&fj_dir).unwrap();
    std::fs::create_dir_all(&plain_dir).unwrap();
    std::fs::create_dir_all(&fail_dir).unwrap();

    let fj_host = forgejo_addr.to_string();
    let fj_remote = format!("{forgejo_url}/org/beta.git");
    init_git_repo_with_remote(&gh_dir, "git@github.com:acme/alpha.git");
    init_git_repo_with_remote(&fj_dir, &fj_remote);
    init_git_repo_with_remote(&fail_dir, "git@github.com:acme/broken.git");

    let db_path = tmp.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let config = OrchestratorConfig {
        host_max_runtime_mode: RuntimeMode::FullAccess,
        display_name: "inbox-test".to_owned(),
        ..Default::default()
    };
    let orchestrator = Orchestrator::new(db, config);
    let registry = ProviderRegistry::new();

    create_project(&orchestrator, "proj-gh", "Alpha", &gh_dir).await;
    create_project(&orchestrator, "proj-fj", "Beta", &fj_dir).await;
    create_project(&orchestrator, "proj-plain", "Scratch", &plain_dir).await;
    create_project(&orchestrator, "proj-fail", "Broken", &fail_dir).await;

    create_thread(&orchestrator, "proj-gh", "thread-pr-101", "Review PR 101").await;
    create_thread(&orchestrator, "proj-gh", "thread-issue-7", "Fix issue 7").await;
    create_thread(&orchestrator, "proj-fj", "thread-pr-201", "Theme thread").await;

    // Seed an existing issue link and PR link directly via ProjectionStore.
    {
        let db = orchestrator.db().lock().unwrap();
        let now = IsoDateTime::now();
        ProjectionStore::upsert_thread_pull_request(
            db.connection(),
            &ThreadId::new("thread-pr-101"),
            "github.com",
            "acme/alpha",
            101,
            "https://github.com/acme/alpha/pull/101",
            PullRequestLinkSource::Manual,
            &now,
            None,
        )
        .unwrap();
        ProjectionStore::link_thread_issue(
            db.connection(),
            &ThreadIssueLink {
                thread_id: ThreadId::new("thread-issue-7"),
                forge: ForgeKind::Github,
                host: "github.com".to_owned(),
                repository: "acme/alpha".to_owned(),
                number: 7,
                url: "https://github.com/acme/alpha/issues/7".to_owned(),
                display_key: "#7".to_owned(),
                title: "Fix sidebar flicker".to_owned(),
                state: IssueState::Open,
                source: IssueLinkSource::Manual,
                linked_at: now,
            },
        )
        .unwrap();
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();

    // Create full-access and read-only tokens.
    let (read_token, operate_token) = {
        let mut db = orchestrator.db().lock().unwrap();
        let env_descriptor = EnvironmentDescriptor {
            environment_id: EnvironmentId::new("env-test"),
            name: "Test".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION,
            listen_addr: addr.to_string(),
            requires_pairing: true,
            server_public_key: None,
            providers: Vec::new(),
        };
        let read_invite = create_invite(
            &mut db,
            Some("reader".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::ApprovalRequired,
            600,
        )
        .unwrap();
        let read_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: read_invite.code,
                device_label: "reader".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_descriptor.clone(),
        )
        .unwrap();

        let op_invite = create_invite(
            &mut db,
            Some("operator".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            RuntimeMode::FullAccess,
            600,
        )
        .unwrap();
        let op_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: op_invite.code,
                device_label: "operator".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_descriptor,
        )
        .unwrap();
        (read_session.access_token, op_session.access_token)
    };

    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        tmp.path().join("wt"),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    // 1. Unauthenticated request rejected.
    let (status, _) = http_json(addr, "GET", "/api/pull-requests", None, None).await;
    assert_eq!(status, 401);
    let (status, _) = http_json(addr, "GET", "/api/issues", None, None).await;
    assert_eq!(status, 401);

    // 2. Read-only token can list PRs across healthy projects and gets partial error for Broken.
    let (status, body) = http_json(addr, "GET", "/api/pull-requests?state=open", Some(&read_token), None).await;
    assert_eq!(status, 200, "unexpected body: {body}");
    let prs = body["pullRequests"].as_array().expect("pullRequests array");
    assert_eq!(prs.len(), 2, "expected 2 open PRs across GH + Forgejo: {body}");
    assert_eq!(prs[0]["number"], 201, "most recently updated PR first");
    assert_eq!(prs[0]["projectId"], "proj-fj");
    assert_eq!(prs[0]["state"], "draft");
    assert_eq!(prs[1]["number"], 101);
    assert_eq!(prs[1]["projectId"], "proj-gh");
    assert_eq!(prs[1]["linkedThreads"][0]["threadId"], "thread-pr-101");
    assert_eq!(prs[1]["linkedThreads"][0]["title"], "Review PR 101");
    let errs = body["errors"].as_array().expect("errors array");
    assert_eq!(errs.len(), 1);
    assert_eq!(errs[0]["projectId"], "proj-fail");

    // 3. Project filter scopes down cleanly with no errors.
    let (status, body) = http_json(
        addr,
        "GET",
        "/api/pull-requests?projectId=proj-gh&state=merged",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let prs = body["pullRequests"].as_array().unwrap();
    assert_eq!(prs.len(), 1);
    assert_eq!(prs[0]["number"], 99);
    assert_eq!(body["errors"].as_array().unwrap().len(), 0);

    // 4. Merged/closed filtering on Forgejo separates merged from closed.
    let (status, body) = http_json(
        addr,
        "GET",
        "/api/pull-requests?projectId=proj-fj&state=closed",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["pullRequests"][0]["number"], 203);

    // 5. Invalid state returns 400.
    let (status, _) = http_json(addr, "GET", "/api/pull-requests?state=bogus", Some(&read_token), None).await;
    assert_eq!(status, 400);

    // 6. POST /api/threads/{id}/pull-requests requires OrchestrationOperate.
    let link_payload = json!({
        "url": format!("{forgejo_url}/org/beta/pulls/201"),
        "host": fj_host,
        "repository": "org/beta",
        "number": 201
    });
    let (status, _) = http_json(
        addr,
        "POST",
        "/api/threads/thread-pr-201/pull-requests",
        Some(&read_token),
        Some(&link_payload),
    )
    .await;
    assert_eq!(status, 403);

    let (status, body) = http_json(
        addr,
        "POST",
        "/api/threads/thread-pr-201/pull-requests",
        Some(&operate_token),
        Some(&link_payload),
    )
    .await;
    assert_eq!(status, 200, "unexpected body: {body}");
    assert_eq!(body["alreadyLinked"], false);

    // Linked thread now appears in GET /api/pull-requests for Forgejo PR #201.
    let (status, body) = http_json(
        addr,
        "GET",
        "/api/pull-requests?projectId=proj-fj&state=open",
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["pullRequests"][0]["linkedThreads"][0]["threadId"], "thread-pr-201");

    // 7. Global issues endpoint merges GH + Forgejo, skips PR items, enriches linked threads,
    //    and reports partial failure for Broken.
    let (status, body) = http_json(addr, "GET", "/api/issues?state=open", Some(&read_token), None).await;
    assert_eq!(status, 200, "unexpected body: {body}");
    let issues = body["issues"].as_array().expect("issues array");
    assert_eq!(issues.len(), 2, "expected 2 issues (PR filtered out): {body}");
    assert_eq!(issues[0]["number"], 55);
    assert_eq!(issues[0]["projectId"], "proj-fj");
    assert_eq!(issues[1]["number"], 7);
    assert_eq!(issues[1]["projectId"], "proj-gh");
    assert_eq!(issues[1]["linkedThreads"][0]["threadId"], "thread-issue-7");
    let errs = body["errors"].as_array().unwrap();
    assert_eq!(errs.len(), 1);
    assert_eq!(errs[0]["projectId"], "proj-fail");

    // 8. Query filter on issues endpoint.
    let (status, body) = http_json(addr, "GET", "/api/issues?projectId=proj-fj&q=dark", Some(&read_token), None).await;
    assert_eq!(status, 200);
    assert_eq!(body["issues"].as_array().unwrap().len(), 1);

    drop(gh_guard);
    drop(forgejo_guard);
    server.abort();
    forgejo_task.abort();
}
