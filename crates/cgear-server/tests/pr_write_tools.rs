use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, CommandId, CreationSource, EnvironmentId, InteractionMode, LinkOrigin, ModelSelection,
    OrchestrationCommand, PeerLinkId, ProjectId, ProviderInstanceId, PullRequestState, RunId,
    RuntimeMode, ThreadId, WorkspaceMode,
};
use cgear_core::projection::ProjectionStore;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::mcp::EAGER_TOOL_NAMES;
use cgear_server::{McpRunScope, OrchestratorMcpService, PrWatcher};
use serde_json::json;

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

fn init_git_repo(dir: &Path) {
    for args in [
        &["init", "-b", "feat/pr-write"][..],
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
    std::fs::write(dir.join("README.md"), "hello\n").expect("write");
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

fn make_registry() -> ProviderRegistry {
    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    registry
}

async fn setup_thread(
    orchestrator: &Orchestrator,
    repo_dir: &Path,
    title: &str,
    link_origin: Option<LinkOrigin>,
) -> (ProjectId, ThreadId) {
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
            title: title.to_owned(),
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
            link_origin,
            output_schema: None,
        })
        .await
        .expect("thread create");
    (project_id, thread_id)
}

fn write_fake_gh(dir: &Path, pr_state_file: &Path, log_file: &Path, stdin_file: &Path) -> PathBuf {
    let fake_gh = dir.join("fake-gh.sh");
    let script = format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
STATE_FILE="{state}"
LOG_FILE="{log}"
STDIN_FILE="{stdin_cap}"
echo "$*" >> "$LOG_FILE"

if [[ "$1" == "pr" && "$2" == "list" ]]; then
  cat <<'EOF'
[{{"number":42,"title":"Add PR write tools","state":"OPEN","isDraft":false,"url":"https://github.com/acme/studio/pull/42","headRefName":"feat/pr-write","baseRefName":"main","author":{{"login":"alice"}},"updatedAt":"2026-12-24T01:00:00Z"}}]
EOF
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  cat "$STATE_FILE"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "edit" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "ready" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "close" ]]; then
  python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["state"]="CLOSED"; json.dump(d, open(p,"w"))' "$STATE_FILE"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "reopen" ]]; then
  python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["state"]="OPEN"; json.dump(d, open(p,"w"))' "$STATE_FILE"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "comment" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "review" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  if [[ "$*" != *"--auto"* ]]; then
    python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["state"]="MERGED"; d["mergeCommit"]={{"oid":"deadbeef1234567890"}}; d["mergedBy"]={{"login":"alice"}}; json.dump(d, open(p,"w"))' "$STATE_FILE"
  fi
  exit 0
fi
if [[ "$1" == "run" && "$2" == "view" ]]; then
  for i in 1 2 3 4 5 6 7 8 9 10; do
    echo "ci-log-line-$i"
  done
  exit 0
fi
if [[ "$1" == "run" && "$2" == "rerun" ]]; then
  echo "Requested rerun of $3"
  exit 0
fi
if [[ "$1" == "api" ]]; then
  if [[ "$*" == *"graphql"* ]]; then
    if [[ "$*" == *"addPullRequestReviewThreadReply"* ]]; then
      echo '{{"data":{{"addPullRequestReviewThreadReply":{{"comment":{{"id":"RC1"}}}}}}}}'
      exit 0
    fi
    if [[ "$*" == *"resolveReviewThread"* ]]; then
      if [[ -f "$STATE_FILE.fail-resolve" ]]; then
        echo '{{"errors":[{{"message":"resolve forbidden"}}]}}'
        exit 0
      fi
      echo '{{"data":{{"resolveReviewThread":{{"thread":{{"isResolved":true}}}}}}}}'
      exit 0
    fi
    if [[ "$*" == *"unresolveReviewThread"* ]]; then
      echo '{{"data":{{"unresolveReviewThread":{{"thread":{{"isResolved":false}}}}}}}}'
      exit 0
    fi
  fi
  if [[ "$*" == *"pulls/"*"/reviews"* && "$*" == *"--input"* ]]; then
    cat > "$STDIN_FILE"
    echo '{{"id":99}}'
    exit 0
  fi
  if [[ "$*" == *"issues/"*"/comments"* ]]; then
    echo '[]'
    exit 0
  fi
  if [[ "$*" == *"pulls/"*"/reviews"* ]]; then
    echo '[]'
    exit 0
  fi
fi
exit 1
"#,
        state = pr_state_file.display(),
        log = log_file.display(),
        stdin_cap = stdin_file.display(),
    );
    std::fs::write(&fake_gh, script).expect("write fake gh");
    let mut perms = std::fs::metadata(&fake_gh).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_gh, perms).unwrap();
    fake_gh
}

fn make_pr_state_json(state: &str, head_sha: &str) -> serde_json::Value {
    json!({
        "number": 42,
        "title": "Add PR write tools",
        "body": "Initial body",
        "url": "https://github.com/acme/studio/pull/42",
        "state": state,
        "isDraft": false,
        "headRefName": "feat/pr-write",
        "headRefOid": head_sha,
        "baseRefName": "main",
        "author": { "login": "alice" },
        "mergeable": "MERGEABLE",
        "statusCheckRollup": [
            {
                "name": "cargo test",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "detailsUrl": "https://github.com/acme/studio/actions/runs/901/job/1"
            }
        ],
        "updatedAt": "2026-12-24T01:00:00Z"
    })
}

#[tokio::test]
async fn pr_list_update_respond_review_merge_and_ci_tools() {
    assert_eq!(EAGER_TOOL_NAMES.len(), 5, "eager MCP tool count must stay at 5");

    let dir = TempDir::new("cgear-pr-write");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    init_git_repo(&repo_dir);

    let head_sha = "1111111111111111111111111111111111111111";
    let pr_state_file = dir.path().join("pr42.json");
    let log_file = dir.path().join("gh.log");
    let stdin_file = dir.path().join("gh-stdin.json");
    std::fs::write(&pr_state_file, make_pr_state_json("OPEN", head_sha).to_string()).unwrap();

    let fake_gh = write_fake_gh(dir.path(), &pr_state_file, &log_file, &stdin_file);
    let _gh_guard = EnvGuard::set("CGEAR_GH_BIN", &fake_gh);

    let db = Database::open(dir.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let registry = make_registry();
    let watcher = PrWatcher::new();
    let (_project_id, thread_id) = setup_thread(&orchestrator, &repo_dir, "PR Write Thread", None).await;
    let scope = McpRunScope {
        parent_thread_id: thread_id.clone(),
        parent_run_id: RunId::generate(),
            session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let mcp = OrchestratorMcpService::new(orchestrator.clone(), registry.clone(), scope.clone())
        .with_pr_watcher(watcher.clone());

    // Verify all 5 new PR tools are discoverable through tool_search.
    let search = mcp
        .call_tool("tool_search", &json!({ "query": "pull_request" }))
        .await
        .expect("tool_search");
    let found_names: Vec<&str> = search["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "pull_request_list",
        "pull_request_update",
        "pull_request_respond",
        "pull_request_review",
        "pull_request_merge",
    ] {
        assert!(
            found_names.contains(&expected),
            "expected `{expected}` in tool_search results: {found_names:?}"
        );
    }

    // 1. pull_request_list
    let listed = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_list",
                "arguments": {
                    "state": "open",
                    "involvement": "authored",
                    "query": "write tools",
                    "limit": 10
                }
            }),
        )
        .await
        .expect("pull_request_list");
    assert_eq!(listed["pullRequests"][0]["number"], 42);
    assert_eq!(listed["pullRequests"][0]["author"], "alice");
    assert_eq!(listed["pullRequests"][0]["state"], "open");
    assert_eq!(listed["truncated"], false);
    let log_text = std::fs::read_to_string(&log_file).unwrap();
    assert!(log_text.contains("pr list --state open --limit 10"));
    assert!(log_text.contains("--author @me"));
    assert!(log_text.contains("--search write tools"));

    // 2. pull_request_update (title, body, labels, reviewers, ready=false -> draft)
    let updated = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_update",
                "arguments": {
                    "number": 42,
                    "title": "Updated PR title",
                    "body": "Updated body",
                    "addLabels": ["feature"],
                    "removeLabels": ["wip"],
                    "requestReviewers": ["bob"],
                    "ready": false
                }
            }),
        )
        .await
        .expect("pull_request_update");
    assert_eq!(updated["number"], 42);
    let log_text = std::fs::read_to_string(&log_file).unwrap();
    assert!(log_text.contains("pr edit 42 --title Updated PR title"));
    assert!(log_text.contains("--add-label feature"));
    assert!(log_text.contains("--remove-label wip"));
    assert!(log_text.contains("--add-reviewer bob"));
    assert!(log_text.contains("pr ready 42 --undo"));

    // 3. pull_request_respond (top-level comment + thread reply & resolve + partial failure)
    let top_comment = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_respond",
                "arguments": {
                    "number": 42,
                    "body": "Thanks for the review!"
                }
            }),
        )
        .await
        .expect("top comment");
    assert_eq!(top_comment["replied"], true);
    assert!(top_comment["resolved"].is_null());

    let thread_reply = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_respond",
                "arguments": {
                    "number": 42,
                    "reviewThreadId": "PRRT_1",
                    "body": "Fixed in latest push.",
                    "resolved": true
                }
            }),
        )
        .await
        .expect("thread reply + resolve");
    assert_eq!(thread_reply["replied"], true);
    assert_eq!(thread_reply["resolved"], true);

    std::fs::write(dir.path().join("pr42.json.fail-resolve"), "1").unwrap();
    let partial_err = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_respond",
                "arguments": {
                    "number": 42,
                    "reviewThreadId": "PRRT_2",
                    "body": "Done",
                    "resolved": true
                }
            }),
        )
        .await
        .expect_err("expected resolve failure after reply");
    assert!(
        partial_err.message.contains("Retry without body"),
        "unexpected partial failure message: {}",
        partial_err.message
    );
    let _ = std::fs::remove_file(dir.path().join("pr42.json.fail-resolve"));

    // 4. pull_request_review (missing expectedHeadSha on approve, stale SHA rejected, valid inline review)
    let missing_sha = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_review",
                "arguments": {
                    "number": 42,
                    "verdict": "approve"
                }
            }),
        )
        .await
        .expect_err("approve without expectedHeadSha must fail");
    assert!(missing_sha.message.contains("expectedHeadSha"));

    let stale_review = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_review",
                "arguments": {
                    "number": 42,
                    "verdict": "approve",
                    "expectedHeadSha": "2222222"
                }
            }),
        )
        .await
        .expect_err("stale head SHA must fail review");
    assert!(stale_review.message.contains("Review the new commits first"));

    let valid_review = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_review",
                "arguments": {
                    "number": 42,
                    "verdict": "request-changes",
                    "expectedHeadSha": "1111111",
                    "body": "Please fix line 10",
                    "comments": [
                        { "path": "src/lib.rs", "line": 10, "side": "new", "body": "Check error" }
                    ]
                }
            }),
        )
        .await
        .expect("valid review with inline comment");
    assert_eq!(valid_review["number"], 42);
    let review_payload: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&stdin_file).unwrap()).unwrap();
    assert_eq!(review_payload["event"], "REQUEST_CHANGES");
    assert_eq!(review_payload["commit_id"], head_sha);
    assert_eq!(review_payload["comments"][0]["path"], "src/lib.rs");

    // 5. Aligned ci_logs and ci_rerun (number, check, tailLines)
    let logs = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "ci_logs",
                "arguments": { "number": 42, "check": "cargo test", "tailLines": 3 }
            }),
        )
        .await
        .expect("ci_logs");
    assert_eq!(logs["runId"], "901");
    assert_eq!(logs["truncated"], true);
    assert_eq!(
        logs["logs"],
        "ci-log-line-8\nci-log-line-9\nci-log-line-10"
    );

    let rerun = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "ci_rerun",
                "arguments": { "number": 42, "check": "cargo test" }
            }),
        )
        .await
        .expect("ci_rerun");
    assert_eq!(rerun["triggered"], true);
    assert_eq!(rerun["runId"], "901");

    // 6. Watch PR #42, verify stale merge fails & leaves watch active, auto-merge leaves watch active,
    // then real merge suppresses watch wake cleanly!
    let watched = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "watch_pull_request",
                "arguments": { "number": 42, "until": "merged" }
            }),
        )
        .await
        .expect("watch #42");
    assert_eq!(watched["watching"], true);

    let stale_merge = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_merge",
                "arguments": {
                    "number": 42,
                    "expectedHeadSha": "deadbeef",
                    "method": "squash"
                }
            }),
        )
        .await
        .expect_err("stale head SHA must fail merge");
    assert!(stale_merge.message.contains("Review the new commits first"));

    let auto_merge = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_merge",
                "arguments": {
                    "number": 42,
                    "expectedHeadSha": "1111111",
                    "method": "squash",
                    "auto": true
                }
            }),
        )
        .await
        .expect("auto merge");
    assert_eq!(auto_merge["autoMergeEnabled"], true);
    assert_eq!(auto_merge["state"], "open");
    {
        let db = orchestrator.db().lock().unwrap();
        let row = ProjectionStore::get_thread_pull_request(
            db.connection(),
            &thread_id,
            "github.com",
            "acme/studio",
            42,
        )
        .unwrap()
        .unwrap();
        assert!(row.watch.is_some(), "auto-merge must keep watch active while PR is open");
    }

    let merged = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_merge",
                "arguments": {
                    "number": 42,
                    "expectedHeadSha": "1111111",
                    "method": "squash"
                }
            }),
        )
        .await
        .expect("real merge");
    assert_eq!(merged["state"], "merged");
    assert_eq!(merged["autoMergeEnabled"], false);

    {
        let db = orchestrator.db().lock().unwrap();
        let row = ProjectionStore::get_thread_pull_request(
            db.connection(),
            &thread_id,
            "github.com",
            "acme/studio",
            42,
        )
        .unwrap()
        .unwrap();
        assert!(row.watch.is_none(), "self-merge must clear active watch");
        assert!(row.ended_watch.is_some(), "self-merge must preserve ended_watch watermark");
        assert_eq!(row.snapshot.unwrap().state, PullRequestState::Merged);
    }

    let woken = watcher.poll_once(&orchestrator, true).await;
    assert_eq!(woken, 0, "background poller must NOT send a redundant self-merge wake");

    // 7. pull_request_update with state="closed" also suppresses an active watch on a separate thread
    let close_thread_id = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: close_thread_id.clone(),
            project_id: Some(_project_id.clone()),
            title: "Close PR Thread".to_owned(),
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
        .expect("create close thread");
    std::fs::write(&pr_state_file, make_pr_state_json("OPEN", head_sha).to_string()).unwrap();
    let close_mcp = OrchestratorMcpService::new(
        orchestrator.clone(),
        registry.clone(),
        McpRunScope {
            parent_thread_id: close_thread_id.clone(),
            parent_run_id: RunId::generate(),
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    )
    .with_pr_watcher(watcher.clone());
    close_mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "watch_pull_request", "arguments": { "number": 42, "until": "merged" } }),
        )
        .await
        .expect("watch before close");
    close_mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "pull_request_update", "arguments": { "number": 42, "state": "closed" } }),
        )
        .await
        .expect("close PR");
    {
        let db = orchestrator.db().lock().unwrap();
        let row = ProjectionStore::get_thread_pull_request(
            db.connection(),
            &close_thread_id,
            "github.com",
            "acme/studio",
            42,
        )
        .unwrap()
        .unwrap();
        assert!(row.watch.is_none(), "self-close must clear active watch");
        assert!(row.ended_watch.is_some(), "self-close must preserve ended_watch");
        assert_eq!(row.snapshot.unwrap().state, PullRequestState::Closed);
    }
    assert_eq!(watcher.poll_once(&orchestrator, true).await, 0);

    // 8. Fenced peer links must reject all PR write tools
    let (_p2, fenced_thread_id) = setup_thread(
        &orchestrator,
        &repo_dir,
        "Fenced Peer Thread",
        Some(LinkOrigin {
            source_environment_id: EnvironmentId::new("env-remote"),
            link_id: PeerLinkId::new("link-1"),
            fenced: true,
            source_topic_id: None,
        }),
    )
    .await;
    let fenced_mcp = OrchestratorMcpService::new(
        orchestrator.clone(),
        registry.clone(),
        McpRunScope {
            parent_thread_id: fenced_thread_id,
            parent_run_id: RunId::generate(),
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    )
    .with_pr_watcher(watcher);

    for (tool, args) in [
        ("pull_request_update", json!({ "number": 42, "title": "Nope" })),
        ("pull_request_respond", json!({ "number": 42, "body": "Nope" })),
        (
            "pull_request_review",
            json!({ "number": 42, "verdict": "comment", "body": "Nope" }),
        ),
        (
            "pull_request_merge",
            json!({ "number": 42, "expectedHeadSha": "1111111" }),
        ),
    ] {
        let err = fenced_mcp
            .call_tool("tool_call", &json!({ "name": tool, "arguments": args }))
            .await
            .expect_err(&format!("fenced link must reject {tool}"));
        assert_eq!(err.code, "forbidden", "expected forbidden for {tool}, got {err:?}");
    }
}

async fn http_json(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&serde_json::Value>,
) -> (u16, serde_json::Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .expect("connect tcp");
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

#[tokio::test]
async fn pull_request_http_linked_watch_and_write_routes() {
    use cgear_server::auth::{create_invite, default_scopes};
    use cgear_server::{AppState, start_server};

    let dir = TempDir::new("cgear-pr-http-write");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    init_git_repo(&repo_dir);

    let head_sha = "1111111111111111111111111111111111111111";
    let pr_state_file = dir.path().join("pr42.json");
    let log_file = dir.path().join("gh.log");
    let stdin_file = dir.path().join("gh-stdin.json");
    std::fs::write(&pr_state_file, make_pr_state_json("OPEN", head_sha).to_string()).unwrap();

    let fake_gh = write_fake_gh(dir.path(), &pr_state_file, &log_file, &stdin_file);
    let _gh_guard = EnvGuard::set("CGEAR_GH_BIN", &fake_gh);

    let db = Database::open(dir.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let registry = make_registry();
    let (_project_id, thread_id) =
        setup_thread(&orchestrator, &repo_dir, "HTTP PR Thread", None).await;
    let (_project_id2, fenced_thread_id) = setup_thread(
        &orchestrator,
        &repo_dir,
        "HTTP Fenced PR Thread",
        Some(LinkOrigin {
            source_environment_id: EnvironmentId::new("env-remote"),
            link_id: PeerLinkId::new("link-1"),
            fenced: true,
            source_topic_id: None,
        }),
    )
    .await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        dir.path().join("worktrees"),
    );

    let invite = {
        let mut db = state.orchestrator.db().lock().unwrap();
        create_invite(
            &mut db,
            Some("test-http-client".to_owned()),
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

    let (status, exchange) = http_json(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": invite.code, "deviceLabel": "test" })),
    )
    .await;
    assert_eq!(status, 200);
    let token = exchange["accessToken"].as_str().expect("token").to_owned();

    // 1. Initially no linked PRs
    let (status, listed) = http_json(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}/pull-requests"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(listed["pullRequests"].as_array().unwrap().len(), 0);

    // 2. Watch links PR #42 and starts persistent watch
    let (status, watched) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/pull-request/watch"),
        Some(&token),
        Some(&json!({ "number": 42, "until": "merged" })),
    )
    .await;
    assert_eq!(status, 200, "watch failed: {watched}");
    assert_eq!(watched["watching"], true);
    assert_eq!(watched["number"], 42);

    let (status, listed_after_watch) = http_json(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}/pull-requests"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let prs = listed_after_watch["pullRequests"].as_array().unwrap();
    assert_eq!(prs.len(), 1);
    assert_eq!(prs[0]["number"], 42);
    assert_eq!(prs[0]["watch"]["until"], "merged");

    // 3. Unwatch stops watch while keeping PR linked
    let (status, unwatched) = http_json(
        addr,
        "DELETE",
        &format!("/api/threads/{thread_id}/pull-request/watch"),
        Some(&token),
        Some(&json!({ "number": 42 })),
    )
    .await;
    assert_eq!(status, 200, "unwatch failed: {unwatched}");
    assert_eq!(unwatched["watching"], false);
    assert_eq!(unwatched["wasWatching"], true);

    let (status, listed_after_unwatch) = http_json(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}/pull-requests"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let prs = listed_after_unwatch["pullRequests"].as_array().unwrap();
    assert_eq!(prs.len(), 1);
    assert!(prs[0].get("watch").is_none() || prs[0]["watch"].is_null());

    // 4. Respond: top-level comment + review thread reply/resolve
    let (status, comment_res) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/pull-request/respond"),
        Some(&token),
        Some(&json!({ "number": 42, "body": "Looks good overall" })),
    )
    .await;
    assert_eq!(status, 200, "comment failed: {comment_res}");
    assert_eq!(comment_res["replied"], true);

    let (status, thread_res) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/pull-request/respond"),
        Some(&token),
        Some(&json!({
            "number": 42,
            "reviewThreadId": "PRRT_1",
            "body": "Addressed",
            "resolved": true
        })),
    )
    .await;
    assert_eq!(status, 200, "thread respond failed: {thread_res}");
    assert_eq!(thread_res["replied"], true);
    assert_eq!(thread_res["resolved"], true);

    // 5. Review: approve without expectedHeadSha fails 400; with headSha succeeds
    let (status, _) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/pull-request/review"),
        Some(&token),
        Some(&json!({ "number": 42, "verdict": "approve", "body": "LGTM" })),
    )
    .await;
    assert_eq!(status, 400);

    let (status, review_ok) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/pull-request/review"),
        Some(&token),
        Some(&json!({
            "number": 42,
            "verdict": "approve",
            "expectedHeadSha": head_sha,
            "body": "LGTM"
        })),
    )
    .await;
    assert_eq!(status, 200, "review failed: {review_ok}");

    // 6. Re-watch then merge via HTTP -> suppresses watch on self-end
    let (status, rewatch) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/pull-request/watch"),
        Some(&token),
        Some(&json!({ "number": 42, "until": "merged" })),
    )
    .await;
    assert_eq!(status, 200, "rewatch failed: {rewatch}");

    let (status, merge_res) = http_json(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/pull-request/merge"),
        Some(&token),
        Some(&json!({
            "number": 42,
            "method": "squash",
            "expectedHeadSha": head_sha
        })),
    )
    .await;
    assert_eq!(status, 200, "merge failed: {merge_res}");
    assert_eq!(merge_res["state"], "merged");
    {
        let db = state.orchestrator.db().lock().unwrap();
        let row = ProjectionStore::get_thread_pull_request(
            db.connection(),
            &thread_id,
            "github.com",
            "acme/studio",
            42,
        )
        .unwrap()
        .unwrap();
        assert!(row.watch.is_none(), "self-merge must clear active watch");
        assert!(row.ended_watch.is_some(), "self-merge must preserve ended_watch");
    }

    // 7. Fenced peer links must be rejected with 403 on PR write routes
    for (method, path, payload) in [
        ("POST", "watch", json!({ "number": 42 })),
        ("DELETE", "watch", json!({ "number": 42 })),
        ("POST", "respond", json!({ "number": 42, "body": "Nope" })),
        ("POST", "review", json!({ "number": 42, "verdict": "comment", "body": "Nope" })),
        ("POST", "merge", json!({ "number": 42, "expectedHeadSha": head_sha })),
    ] {
        let (status, body) = http_json(
            addr,
            method,
            &format!("/api/threads/{fenced_thread_id}/pull-request/{path}"),
            Some(&token),
            Some(&payload),
        )
        .await;
        assert_eq!(status, 403, "expected 403 for {method} {path}, got {status}: {body}");
    }

    server.abort();
}
