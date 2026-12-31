use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, CommandId, CreationSource, InteractionMode, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderInstanceId, RunId, RuntimeMode, ThreadId, WorkspaceMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::{start_server, AppState, McpRunScope, OrchestratorMcpService};
use serde_json::{json, Value};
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

struct EnvGuard {
    key: &'static str,
    prev: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, val: impl AsRef<std::ffi::OsStr>) -> Self {
        let prev = std::env::var(key).ok();
        unsafe {
            std::env::set_var(key, val);
        }
        Self { key, prev }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        unsafe {
            if let Some(ref prev) = self.prev {
                std::env::set_var(self.key, prev);
            } else {
                std::env::remove_var(self.key);
            }
        }
    }
}

async fn http_json(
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
    if let Some(tok) = bearer {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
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
    let raw = String::from_utf8_lossy(&buf);
    let (head, rest) = raw.split_once("\r\n\r\n").expect("http framing");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status");
    let json = serde_json::from_str(rest).unwrap_or_else(|_| json!({ "raw": rest }));
    (status, json)
}

fn init_fake_git_repo(dir: &Path) {
    for args in [
        &["init", "-b", "feat/forge-e2e"][..],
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
    std::fs::write(dir.join("hello.txt"), "hello\n").expect("write");
    Command::new("git")
        .args(["add", "."])
        .current_dir(dir)
        .output()
        .expect("git add");
    Command::new("git")
        .args(["commit", "-m", "init"])
        .current_dir(dir)
        .output()
        .expect("git commit");
}

#[tokio::test]
async fn pull_request_http_mcp_and_watch_wakeup_flow() {
    let dir = TempDir::new("cgear-forge-int");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    init_fake_git_repo(&repo_dir);

    let state_file = dir.path().join("pr_state.json");
    std::fs::write(
        &state_file,
        json!({
            "number": 101,
            "title": "Add PR & Forge integration",
            "url": "https://github.com/acme/studio/pull/101",
            "state": "OPEN",
            "isDraft": false,
            "headRefName": "feat/forge-e2e",
            "headRefOid": "abc12345abc12345abc12345abc12345abc12345",
            "baseRefName": "main",
            "reviewDecision": "REVIEW_REQUIRED",
            "statusCheckRollup": [
                {
                    "name": "cargo test",
                    "status": "IN_PROGRESS",
                    "conclusion": "",
                    "detailsUrl": "https://github.com/acme/studio/actions/runs/777/job/1"
                }
            ],
            "updatedAt": "2026-12-23T04:00:00Z"
        })
        .to_string(),
    )
    .expect("write state");

    let fake_gh = dir.path().join("fake-gh.sh");
    std::fs::write(
        &fake_gh,
        format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
STATE_FILE="{}"
if [[ "$1" == "api" && "$2" == "--hostname" && "$3" == "github.com" ]]; then
  case "$4" in
    "repos/acme/studio/pulls/101") echo '{{"number":101,"head":{{"ref":"feat/forge-e2e","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}},"html_url":"https://github.com/acme/studio/pull/101"}}' ;;
    "repos/acme/studio/pulls/101/artifacts?per_page=5&page=1&commit_oid=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
      printf 'HTTP/2 200\r\nLink: <next>; rel="next"\r\n\r\n'
      echo '[{{"number":5,"name":"Bench","updated_by_actor":{{"login":"test"}},"commit_oid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","type":"generic","updated_at":"today","body":"report"}}]' ;;
    "repos/acme/studio/issues/101/comments?page=1&per_page=30") echo '[{{"id":7,"user":{{"login":"alex"}},"body":"Please check"}}]' ;;
    "repos/acme/studio/pulls/101/reviews?page=1&per_page=30") echo '[{{"id":8,"state":"APPROVED","user":{{"login":"lee"}}}}]' ;;
    "repos/acme/studio/pulls/101/commits?page=1&per_page=30") echo '[{{"sha":"abc1234","commit":{{"message":"Test","author":{{"name":"dev"}}}}}}]' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  echo "$3" >> "$STATE_FILE.view-refs"
  cat "$STATE_FILE"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  printf '%s\n' "$@" >> "$STATE_FILE.create-args"
  echo "https://github.com/acme/studio/pull/101"
  exit 0
fi
if [[ "$1" == "run" && "$2" == "view" ]]; then
  echo "FAIL: test_pr_watcher panicked at line 42"
  exit 0
fi
if [[ "$1" == "run" && "$2" == "rerun" ]]; then
  echo "Rerunning $3"
  exit 0
fi
exit 1
"#,
            state_file.display()
        ),
    )
    .expect("write fake gh");
    let mut perms = std::fs::metadata(&fake_gh).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_gh, perms).unwrap();

    let _gh_guard = EnvGuard::set("CGEAR_GH_BIN", &fake_gh);

    let db = Database::open(dir.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );

    let invite = {
        let mut db = state.orchestrator.db().lock().unwrap();
        create_invite(
            &mut db,
            Some("test-client".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            60,
        )
        .expect("invite")
    };

    let server_state = state.clone();
    let server = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });

    // Exchange invite for bearer token.
    let exchange_body = json!({ "code": invite.code, "deviceLabel": "test" });
    let (status, auth_json) = http_json(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&exchange_body),
    )
    .await;
    assert_eq!(status, 200);
    let bearer = auth_json["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_owned();

    // Create project & thread pointing to fake git repo.
    let project_id = ProjectId::generate();
    let thread_id = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Studio".to_owned(),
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
            title: "Forge test thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "default".to_owned(),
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
        .expect("thread create");

    // 1. HTTP GET /api/threads/{id}/pull-request
    let (status, pr_snap) = http_json(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}/pull-request"),
        Some(&bearer),
        None,
    )
    .await;
    assert_eq!(status, 200, "unexpected PR snapshot: {pr_snap}");
    assert_eq!(pr_snap["forge"], "github");
    assert_eq!(pr_snap["repo"], "acme/studio");
    assert_eq!(pr_snap["pullRequest"]["number"], 101);
    assert_eq!(pr_snap["pullRequest"]["headSha"], "abc12345abc12345abc12345abc12345abc12345");
    assert_eq!(pr_snap["pullRequest"]["ciStatus"], "pending");

    let endpoint = format!(
        "/api/threads/{thread_id}/pull-request/activity?number=101&headBranch=feat%2Fforge-e2e&url=https%3A%2F%2Fgithub.com%2Facme%2Fstudio%2Fpull%2F101"
    );
    for (kind, field, expected) in [
        ("comments", "text", "Please check"),
        ("reviews", "reviewState", "APPROVED"),
        ("commits", "author", "dev"),
    ] {
        let path = format!("{endpoint}&kind={kind}&page=1");
        let (status, result) = http_json(addr, "GET", &path, Some(&bearer), None).await;
        assert_eq!(status, 200, "{result}");
        assert_eq!(result["entries"][0][field], expected);
        assert_eq!(result["kind"], kind);
        assert!(result.get("nextPage").is_none());
    }
    let artifacts = format!("{endpoint}&kind=artifacts&page=1&headSha={}", "a".repeat(40));
    let (status, result) = http_json(addr, "GET", &artifacts, Some(&bearer), None).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["entries"][0]["artifact"]["name"], "Bench");
    assert_eq!(result["entries"][0]["artifact"]["commitSha"], "a".repeat(40));
    assert_eq!(result["entries"][0]["text"], "report");
    assert_eq!(result["nextPage"], 2);
    let stale = artifacts.replace(&"a".repeat(40), &"b".repeat(40));
    assert_eq!(http_json(addr, "GET", &stale, Some(&bearer), None).await.0, 409);
    let path = format!("{endpoint}&kind=comments&page=1");
    for bad in [path.replace("feat%2Fforge-e2e", "other"), path.replace("github.com", "other.test")] {
        let (status, _) = http_json(addr, "GET", &bad, Some(&bearer), None).await;
        assert_eq!(status, 409);
    }

    // External checkout must bypass the old cache even within its TTL.
    for (args, expected) in [
        (vec!["checkout", "--detach"], None),
        (vec!["checkout", "-b", "other"], Some("other")),
        (vec!["checkout", "feat/forge-e2e"], Some("feat/forge-e2e")),
    ] {
        assert!(Command::new("git")
            .args(args)
            .current_dir(&repo_dir)
            .output()
            .unwrap()
            .status
            .success());
        let (status, snapshot) = http_json(
            addr,
            "GET",
            &format!("/api/threads/{thread_id}/pull-request"),
            Some(&bearer),
            None,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(snapshot["branch"].as_str(), expected);
        if expected != Some("feat/forge-e2e") {
            assert!(snapshot["pullRequest"].is_null());
        }
    }

    // 2. MCP tool_search finds all 4 deferred forge/PR tools.
    let scope = McpRunScope {
        parent_thread_id: thread_id.clone(),
        parent_run_id: RunId::generate(),
            session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let mcp = OrchestratorMcpService::new(orchestrator.clone(), registry, scope)
        .with_pr_watcher(state.pr_watcher.clone());

    let found_pr = mcp
        .call_tool("tool_search", &json!({ "query": "pull request" }))
        .await
        .expect("search pr");
    let found_names: Vec<&str> = found_pr["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(found_names.contains(&"pull_request_create"));

    let found_watch = mcp
        .call_tool("tool_search", &json!({ "query": "watch pull request" }))
        .await
        .expect("search watch pr");
    let watch_names: Vec<&str> = found_watch["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(watch_names.contains(&"watch_pull_request"));

    let found_ci = mcp
        .call_tool("tool_search", &json!({ "query": "ci" }))
        .await
        .expect("search ci");
    let ci_names: Vec<&str> = found_ci["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(ci_names.contains(&"ci_logs"));
    assert!(ci_names.contains(&"ci_rerun"));

    // 3. MCP tool_call: pull_request_create (auto-links), ci_logs, ci_rerun.
    let created = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_create",
                "arguments": { "title": "Add PR & Forge integration", "body": "Details" }
            }),
        )
        .await
        .expect("pull_request_create");
    assert_eq!(created["number"], 101);

    let linked_after_create = mcp
        .call_tool("tool_call", &json!({ "name": "list_thread_pull_requests", "arguments": {} }))
        .await
        .expect("list_thread_pull_requests");
    assert_eq!(linked_after_create["pullRequests"][0]["number"], 101);
    assert_eq!(linked_after_create["pullRequests"][0]["source"], "created");
    assert_eq!(linked_after_create["pullRequests"][0]["watching"], false);

    let logs = mcp
        .call_tool("tool_call", &json!({ "name": "ci_logs", "arguments": {} }))
        .await
        .expect("ci_logs");
    assert_eq!(logs["runId"], "777");
    assert!(logs["logs"].as_str().unwrap().contains("test_pr_watcher"));

    let rerun = mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "ci_rerun", "arguments": { "failedOnly": true } }),
        )
        .await
        .expect("ci_rerun");
    assert_eq!(rerun["triggered"], true);
    assert_eq!(rerun["runId"], "777");

    // 4. MCP watch_pull_request + persistent PrWatcher wakeup on CI failure.
    let watch = mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "watch_pull_request", "arguments": { "until": "checks" } }),
        )
        .await
        .expect("watch start");
    assert_eq!(watch["watching"], true);
    assert_eq!(watch["wasWatching"], false);
    assert_eq!(watch["number"], 101);
    assert_eq!(watch["checksState"], "pending");

    // No change yet -> 0 wakeups.
    let woken = state.pr_watcher.poll_once(&orchestrator, true).await;
    assert_eq!(woken, 0);

    // Mutate PR state: CI fails.
    std::fs::write(
        &state_file,
        json!({
            "number": 101,
            "title": "Add PR & Forge integration",
            "url": "https://github.com/acme/studio/pull/101",
            "state": "OPEN",
            "isDraft": false,
            "headRefName": "feat/forge-e2e",
            "headRefOid": "abc12345abc12345abc12345abc12345abc12345",
            "baseRefName": "main",
            "reviewDecision": "CHANGES_REQUESTED",
            "statusCheckRollup": [
                {
                    "name": "cargo test",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "detailsUrl": "https://github.com/acme/studio/actions/runs/777/job/1"
                }
            ],
            "updatedAt": "2026-12-23T04:05:00Z"
        })
        .to_string(),
    )
    .expect("update state");

    let woken = state.pr_watcher.poll_once(&orchestrator, true).await;
    assert_eq!(woken, 1, "expected PR watch to wake thread once");

    // Verify a wakeup message was appended to the thread.
    let detail = orchestrator
        .get_thread_detail(&thread_id)
        .expect("thread detail")
        .expect("exists");
    let wakeup_msg = detail
        .items
        .iter()
        .find_map(|item| match item {
            cgear_contracts::TurnItem::UserMessage { text, .. } => Some(text.clone()),
            _ => None,
        })
        .expect("expected wakeup user message");
    assert!(wakeup_msg.contains("#101"), "{wakeup_msg}");
    assert!(wakeup_msg.contains("Checks failed"), "{wakeup_msg}");
    assert!(wakeup_msg.contains("cargo test"), "{wakeup_msg}");

    // Stop watching while keeping the PR linked.
    let unwatched = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "unwatch_pull_request",
                "arguments": { "url": "https://github.com/acme/studio/pull/101" }
            }),
        )
        .await
        .expect("unwatch_pull_request");
    assert_eq!(unwatched["watching"], false);
    assert_eq!(unwatched["wasWatching"], true);

    let listed = mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "list_thread_pull_requests", "arguments": {} }),
        )
        .await
        .expect("list_thread_pull_requests");
    assert_eq!(listed["pullRequests"].as_array().unwrap().len(), 1);
    assert_eq!(listed["pullRequests"][0]["watching"], false);

    // Keep the synthetic GitHub fetch URL for driver selection. Only the local
    // bare repository can receive pushes and the CLI is a recording fixture.
    let _protocol = EnvGuard::set("GIT_ALLOW_PROTOCOL", "file");
    let destination = dir.path().join("destination.git");
    let git = |args: &[&str]| {
        let output = Command::new("git").current_dir(&repo_dir).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    };
    git(&["init", "--bare", destination.to_str().unwrap()]);
    git(&["remote", "set-url", "--push", "origin", destination.to_str().unwrap()]);
    git(&["switch", "-c", "main"]);
    git(&["push", "origin", "main"]);
    let base = git(&["rev-parse", "main"]);
    std::fs::write(repo_dir.join("hello.txt"), "selected\n").unwrap();
    std::fs::write(repo_dir.join("later"), "not selected\n").unwrap();
    git(&["add", "later"]);
    let mut snapshot: Value = serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    snapshot["headRefName"] = json!("feature/ship");
    std::fs::write(&state_file, snapshot.to_string()).unwrap();
    let log = state_file.with_extension("json.create-args");
    std::fs::write(&log, "").unwrap();
    std::fs::write(state_file.with_extension("json.view-refs"), "").unwrap();
    let endpoint = format!("/api/threads/{thread_id}/vcs/stacked-action");
    let (status, result) = http_json(addr, "POST", &endpoint, Some(&bearer),
        Some(&json!({"action":"commit_push_pr","featureBranch":true,"expectedBranch":"main",
            "filePaths":["hello.txt"],"message":"Ship","prBase":"main"}))).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["pullRequest"]["headBranch"], "feature/ship");
    let refs = std::fs::read_to_string(state_file.with_extension("json.view-refs")).unwrap();
    assert!(refs.lines().any(|value| value == "101"), "{refs}");
    let args = std::fs::read_to_string(&log).unwrap();
    assert!(args.contains("--head\nfeature/ship\n"), "{args}");
    assert!(args.contains("--base\nmain\n"));
    let remote_ref = |name| git(&["--git-dir", destination.to_str().unwrap(), "rev-parse", name]);
    assert_eq!(remote_ref("main"), base);
    assert_eq!(remote_ref("feature/ship"), result["commit"].as_str().unwrap());
    assert_eq!(git(&["diff","--cached","--name-only"]), "later");
    let (status, retry) = http_json(addr, "POST", &endpoint, Some(&bearer),
        Some(&json!({"action":"commit_push_pr","expectedBranch":"feature/ship","prBase":"main",
            "resume":{"step":"pull_request","commit":result["commit"]}}))).await;
    assert_eq!(status, 200);
    assert_eq!(retry["ok"], true, "{retry}");
    assert_eq!(std::fs::read_to_string(log).unwrap(), args);
    assert_eq!(git(&["rev-parse","HEAD"]), remote_ref("feature/ship"));

    // A branch tracking main under push.default=upstream must still publish
    // its own name for a PR, without retargeting its configured upstream.
    git(&["config", "push.default", "upstream"]);
    git(&["branch", "--set-upstream-to=origin/main"]);
    std::fs::write(repo_dir.join("hello.txt"), "next change\n").unwrap();
    let (status, next) = http_json(addr, "POST", &endpoint, Some(&bearer),
        Some(&json!({"action":"commit_push_pr","expectedBranch":"feature/ship",
            "filePaths":["hello.txt"],"message":"Next","prBase":"main"}))).await;
    assert_eq!(status, 200);
    assert_eq!(next["ok"], true, "{next}");
    assert_eq!(remote_ref("main"), base);
    assert_eq!(remote_ref("feature/ship"), next["commit"].as_str().unwrap());
    assert_eq!(git(&["rev-parse","--abbrev-ref","@{u}"]), "origin/main");

    git(&["config", "remote.pushDefault", "elsewhere"]);
    let (status, blocked) = http_json(addr, "POST", &endpoint, Some(&bearer),
        Some(&json!({"action":"commit_push_pr","expectedBranch":"feature/ship",
            "message":"Later","prBase":"main"}))).await;
    assert_eq!(status, 200);
    assert_eq!(blocked["ok"], false);
    assert!(blocked["error"].as_str().unwrap().contains("Push remote differs"));
    assert_eq!(remote_ref("main"), base);
    assert_eq!(remote_ref("feature/ship"), next["commit"].as_str().unwrap());

    // Resolve the PR against a fake host, then fetch only from our local bare repository.
    let _protocol = EnvGuard::set("GIT_ALLOW_PROTOCOL", "ssh");
    let _transport = EnvGuard::set("CGEAR_FAKE_UPLOAD", &destination);
    let _script = EnvGuard::set("CGEAR_FAKE_SSH", repo_dir.join(".git/transport"));
    git(&["config", "core.sshCommand", "sh \"$CGEAR_FAKE_SSH\""]);
    git(&["config", "ssh.variant", "simple"]);
    std::fs::write(repo_dir.join(".git/transport"), "exec git upload-pack \"$CGEAR_FAKE_UPLOAD\"\n").unwrap();
    let parent = git(&["rev-parse", "HEAD"]);
    let before = git(&["status", "--porcelain"]);
    let upstream = destination.to_str().unwrap();
    snapshot["headRefName"] = json!("feat/forge-e2e");
    git(&["--git-dir", upstream, "update-ref", "refs/pull/101/head", "refs/heads/feature/ship"]);
    snapshot["headRefOid"] = json!(base);
    std::fs::write(&state_file, snapshot.to_string()).unwrap();
    let lookup = format!("/api/projects/{project_id}/pull-request?reference=%23101");
    let (status, preview) = http_json(addr, "GET", &lookup, Some(&bearer), None).await;
    assert_eq!(status, 200, "{preview}");
    assert_eq!(preview["headSha"], base);
    let create = |sha: &str| json!({
        "type":"threadCreate", "commandId":CommandId::generate(), "threadId":ThreadId::generate(),
        "projectId":project_id, "title":"Review", "workspaceMode":"worktree",
        "worktreePullRequest":{"url":preview["url"], "headSha":sha}, "worktreeBranch":{"kind":"new","name":"review/101"},
        "modelSelection":{"instanceId":"pi", "model":"inherit", "options":[]},
        "runtimeMode":"full-access", "interactionMode":"default", "createdBy":"user", "creationSource":"client"
    });
    let dispatch = "/api/rpc/dispatch";
    for (field, value) in [
        ("workspaceMode", json!("shared")),
        ("worktreeBaseRef", json!("refs/heads/main")),
        ("worktreeRepositories", json!(["sub"])),
        ("worktreeBranch", json!({"kind":"existing","name":"main","headSha":base})),
        ("worktreeBranch", json!({"kind":"new","name":"review/101"})), // PR ref and preview disagree.
    ] {
        let mut command = create(&base);
        command[field] = value;
        let (_, receipt) = http_json(addr, "POST", dispatch, Some(&bearer), Some(&command)).await;
        assert_eq!(receipt["status"], "rejected", "{receipt}");
    }
    git(&["--git-dir", upstream, "update-ref", "refs/pull/101/head", &base]);
    snapshot["headRefOid"] = json!(parent);
    std::fs::write(&state_file, snapshot.to_string()).unwrap();
    let (_, stale) = http_json(addr, "POST", dispatch, Some(&bearer), Some(&create(&base))).await;
    assert_eq!(stale["status"], "rejected", "{stale}");
    assert_eq!(git(&["worktree", "list"]).lines().count(), 1);
    assert!(git(&["branch", "--list", "review/101"]).is_empty());

    snapshot["headRefOid"] = json!(base);
    std::fs::write(&state_file, snapshot.to_string()).unwrap();
    let command = create(&base);
    let (_, receipt) = http_json(addr, "POST", dispatch, Some(&bearer), Some(&command)).await;
    assert_eq!(receipt["status"], "accepted", "{receipt}");
    let tid = command["threadId"].as_str().unwrap();
    let (_, detail) = http_json(addr, "GET", &format!("/api/threads/{tid}"), Some(&bearer), None).await;
    let root = detail["thread"]["workspace"]["rootPath"].as_str().unwrap();
    assert_eq!(git(&["-C", root, "rev-parse", "HEAD"]), base);
    assert_eq!(git(&["-C", root, "branch", "--show-current"]), "review/101");
    assert_eq!(git(&["rev-parse", "HEAD"]), parent);
    assert_eq!(git(&["status", "--porcelain"]), before);
    let reads = state_file.with_extension("json.view-refs");
    let prior = std::fs::read(&reads).unwrap();
    let (_, replay) = http_json(addr, "POST", dispatch, Some(&bearer), Some(&command)).await;
    assert_eq!(replay["status"], "accepted", "{replay}");
    assert_eq!(std::fs::read(&reads).unwrap(), prior);
    assert_eq!(git(&["worktree", "list"]).lines().count(), 2);

    // A local review branch differs from the remote head branch. Use the pinned
    // URL for snapshots and require both that URL and the real head for activity.
    let (status, linked) = http_json(addr, "GET", &format!("/api/threads/{tid}/pull-request?refresh=true"),
        Some(&bearer), None).await;
    assert_eq!(status, 200, "{linked}");
    assert_eq!(linked["branch"], "review/101");
    assert_eq!(linked["pullRequest"]["headBranch"], "feat/forge-e2e", "{linked}");
    assert_eq!(std::fs::read_to_string(&reads).unwrap().lines().last(), Some("101"));
    let activity = path.replace(&thread_id.to_string(), tid);
    let (status, comments) = http_json(addr, "GET", &activity, Some(&bearer), None).await;
    assert_eq!(status, 200, "{comments}");
    assert_eq!(comments["entries"][0]["text"], "Please check");
    assert_eq!(linked["reviewLocalSha"], base);
    let new_sha = remote_ref("feature/ship");
    git(&["--git-dir", upstream, "update-ref", "refs/pull/101/head", &new_sha]);
    snapshot["headRefOid"] = json!(new_sha);
    std::fs::write(&state_file, snapshot.to_string()).unwrap();
    let update = format!("/api/threads/{tid}/pull-request/fast-forward");
    let body = json!({"branch":"review/101", "localSha":base,
        "target":{"url":preview["url"], "headSha":new_sha}});
    let mut stale = body.clone();
    stale["target"]["headSha"] = json!(base);
    assert_eq!(http_json(addr, "POST", &update, Some(&bearer), Some(&stale)).await.0, 409);
    let scratch = Path::new(root).join("unsaved");
    std::fs::write(&scratch, "keep").unwrap();
    assert_eq!(http_json(addr, "POST", &update, Some(&bearer), Some(&body)).await.0, 409);
    assert_eq!(std::fs::read_to_string(&scratch).unwrap(), "keep");
    assert_eq!(git(&["-C", root, "rev-parse", "HEAD"]), base);
    std::fs::remove_file(scratch).unwrap();
    let (status, result) = http_json(addr, "POST", &update, Some(&bearer), Some(&body)).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(git(&["-C", root, "rev-parse", "HEAD"]), new_sha);
    assert!(git(&["-C", root, "status", "--porcelain"]).is_empty());
    assert_eq!(git(&["status", "--porcelain"]), before);
    assert_eq!(http_json(addr, "POST", &update, Some(&bearer), Some(&body)).await.0, 409);
    git(&["-C", root, "switch", "-c", "another-review"]);
    let (status, _) = http_json(addr, "GET", &activity, Some(&bearer), None).await;
    assert_eq!(status, 409);

    server.abort();
}
