use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, CommandId, CreationSource, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderInstanceId, PullRequestLinkSource, PullRequestState,
    RunId, RuntimeMode, ThreadId, WorkspaceMode,
};
use cgear_core::projection::ProjectionStore;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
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
        &["init", "-b", "feat/linked-pr"][..],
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
            title: "Linked PR test thread".to_owned(),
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
    (project_id, thread_id)
}

async fn watch_same_checkout(
    restarted_orch: &Orchestrator,
    restarted_mcp: &OrchestratorMcpService,
    project: &ProjectId,
) -> ThreadId {
    let id = ThreadId::generate();
    restarted_orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: id.clone(),
            project_id: Some(project.clone()),
            title: "Additional PR watcher".to_owned(),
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
        .expect("create second thread");
    restarted_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "watch_pull_request",
                "arguments": { "number": 10, "threadId": id.as_str() }
            }),
        )
        .await
        .expect("watch #10 on second thread");
    id
}

#[tokio::test]
async fn linked_pr_tools_persistence_multi_watch_and_read() {
    let dir = TempDir::new("cgear-pr-lifecycle");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    init_git_repo(&repo_dir);

    let pr10_file = dir.path().join("pr10.json");
    let pr20_file = dir.path().join("pr20.json");
    std::fs::write(
        &pr10_file,
        json!({
            "number": 10,
            "title": "First PR",
            "body": "Body of PR 10",
            "url": "https://github.com/acme/studio/pull/10",
            "state": "OPEN",
            "isDraft": false,
            "headRefName": "feat/linked-pr",
            "headRefOid": "1111111111111111111111111111111111111111",
            "baseRefName": "main",
            "author": { "login": "alice" },
            "mergeable": "MERGEABLE",
            "statusCheckRollup": [
                {
                    "name": "ci",
                    "status": "IN_PROGRESS",
                    "conclusion": "",
                    "detailsUrl": "https://github.com/acme/studio/actions/runs/100/job/1"
                }
            ]
        })
        .to_string(),
    )
    .expect("write pr10");
    std::fs::write(
        &pr20_file,
        json!({
            "number": 20,
            "title": "Second PR",
            "body": "Body of PR 20",
            "url": "https://github.com/acme/studio/pull/20",
            "state": "OPEN",
            "isDraft": false,
            "headRefName": "feat/second",
            "headRefOid": "2222222222222222222222222222222222222222",
            "baseRefName": "main",
            "author": { "login": "alice" },
            "mergeable": "MERGEABLE",
            "statusCheckRollup": [
                {
                    "name": "lint",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "detailsUrl": "https://github.com/acme/studio/actions/runs/200/job/1"
                }
            ]
        })
        .to_string(),
    )
    .expect("write pr20");

    let fake_gh = dir.path().join("fake-gh.sh");
    std::fs::write(
        &fake_gh,
        format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  case "$3" in
    10|feat/linked-pr) echo view >> "$0.views"; cat "{}" ;;
    20|feat/second) cat "{}" ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  echo "https://github.com/acme/studio/pull/10"
  exit 0
fi
if [[ "$1" == "api" && "$2" == "--hostname" && "$3" == "github.com" ]]; then
  case "$4" in
    repos/acme/studio/pulls/10) echo '{{"number":10,"head":{{"ref":"feat/linked-pr","sha":"1111111111111111111111111111111111111111"}},"html_url":"https://github.com/acme/studio/pull/10"}}' ;;
    repos/acme/studio/issues/10/comments*) echo '[{{"id":1,"user":{{"login":"bob"}},"body":"Please tweak","created_at":"2026-12-24T00:05:00Z"}}]' ;;
    repos/acme/studio/pulls/10/reviews*) echo '[]' ;;
    repos/acme/studio/pulls/10/files*) echo '[{{"filename":"src/lib.rs","status":"modified","additions":2,"deletions":1,"patch":"@@ -1 +1,2 @@\n-a\n+b\n+c"}}]' ;;
    graphql) echo '{{"data":{{"repository":{{"pullRequest":{{"id":"PR10","url":"https://github.com/acme/studio/pull/10","headRefName":"feat/linked-pr","reviewThreads":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[{{"id":"T1","path":"src/lib.rs","line":2,"diffSide":"RIGHT","isResolved":false,"isOutdated":false,"comments":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[{{"id":"C1","body":"nit","createdAt":"2026-12-24T00:04:00Z","isMinimized":false,"author":{{"login":"bob"}}}}]}}}}]}}}}}}}}}}' ;;
    *) echo '[]' ;;
  esac
  exit 0
fi
if [[ "$1" == "api" && "$2" == repos/acme/studio/pulls/10/files* ]]; then
  echo '[{{"filename":"src/lib.rs","status":"modified","additions":2,"deletions":1,"patch":"@@ -1 +1,2 @@\n-a\n+b\n+c"}}]'
  exit 0
fi
exit 1
"#,
            pr10_file.display(),
            pr20_file.display(),
        ),
    )
    .expect("write fake gh");
    let mut perms = std::fs::metadata(&fake_gh).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_gh, perms).unwrap();
    let _gh_guard = EnvGuard::set("CGEAR_GH_BIN", &fake_gh);

    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let registry = make_registry();
    let watcher = PrWatcher::new();
    let (_project_id, thread_id) = setup_thread(&orchestrator, &repo_dir).await;
    let scope = McpRunScope {
        parent_thread_id: thread_id.clone(),
        parent_run_id: RunId::generate(),
            session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let mcp = OrchestratorMcpService::new(orchestrator.clone(), registry.clone(), scope.clone())
        .with_pr_watcher(watcher.clone());

    // 1. link_pull_request (fresh + idempotent alreadyLinked)
    let linked = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "link_pull_request",
                "arguments": { "url": "https://github.com/acme/studio/pull/10" }
            }),
        )
        .await
        .expect("link #10");
    assert_eq!(linked["alreadyLinked"], false);
    assert_eq!(linked["number"], 10);

    let linked_again = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "link_pull_request",
                "arguments": { "repository": "acme/studio", "number": 10 }
            }),
        )
        .await
        .expect("relink #10");
    assert_eq!(linked_again["alreadyLinked"], true);

    // 2. link_pull_requests with invalidUrls and dedup
    let bulk = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "link_pull_requests",
                "arguments": {
                    "urls": [
                        "https://github.com/acme/studio/pull/10",
                        "https://github.com/acme/studio/pull/20",
                        "https://github.com/acme/studio/pull/20",
                        "https://github.com/acme/studio/issues/99",
                        "not-a-url"
                    ]
                }
            }),
        )
        .await
        .expect("bulk link");
    assert_eq!(bulk["linkedCount"], 2);
    assert_eq!(
        bulk["invalidUrls"],
        json!(["https://github.com/acme/studio/issues/99", "not-a-url"])
    );
    assert_eq!(bulk["linked"][0]["numbers"], json!([20]));
    assert_eq!(bulk["alreadyLinked"][0]["numbers"], json!([10]));

    // 3. unlink_pull_request tombstones stack-sourced links
    {
        let db = orchestrator.db().lock().unwrap();
        ProjectionStore::upsert_thread_pull_request(
            db.connection(),
            &thread_id,
            "github.com",
            "acme/studio",
            30,
            "https://github.com/acme/studio/pull/30",
            PullRequestLinkSource::Stack,
            &IsoDateTime::now(),
            None,
        )
        .unwrap();
    }
    let unlinked_stack = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "unlink_pull_request",
                "arguments": { "url": "https://github.com/acme/studio/pull/30" }
            }),
        )
        .await
        .expect("unlink stack");
    assert_eq!(unlinked_stack["wasLinked"], true);
    {
        let db = orchestrator.db().lock().unwrap();
        let row = ProjectionStore::get_thread_pull_request(
            db.connection(),
            &thread_id,
            "github.com",
            "acme/studio",
            30,
        )
        .unwrap()
        .expect("tombstone row kept");
        assert_eq!(row.source, PullRequestLinkSource::StackDismissed);
    }
    let unlinked_stack_again = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "unlink_pull_request",
                "arguments": { "url": "https://github.com/acme/studio/pull/30" }
            }),
        )
        .await
        .expect("unlink stack again");
    assert_eq!(unlinked_stack_again["wasLinked"], false);

    // 4. pull_request_read populates body, checks, threads, comments, diff and updates snapshot
    let read = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "pull_request_read",
                "arguments": {
                    "number": 10,
                    "include": ["body", "checks", "threads", "comments", "diff"]
                }
            }),
        )
        .await
        .expect("pull_request_read");
    assert_eq!(read["number"], 10);
    assert_eq!(read["body"], "Body of PR 10");
    assert_eq!(read["mergeability"], "mergeable");
    assert_eq!(read["checks"]["pending"], 1);
    assert_eq!(read["checkRuns"][0]["name"], "ci");
    assert_eq!(read["conversation"]["reviewThreads"][0]["id"], "T1");
    assert_eq!(read["conversation"]["comments"][0]["body"], "Please tweak");
    assert_eq!(read["diff"]["files"][0]["path"], "src/lib.rs");

    // 5. Watch MULTIPLE PRs on the same thread (#10 until=checks, #20 until=merged)
    let w10 = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "watch_pull_request",
                "arguments": { "number": 10, "until": "checks" }
            }),
        )
        .await
        .expect("watch #10");
    assert_eq!(w10["watching"], true);
    assert_eq!(w10["checksState"], "pending");

    let w20 = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "watch_pull_request",
                "arguments": { "number": 20, "until": "merged" }
            }),
        )
        .await
        .expect("watch #20");
    assert_eq!(w20["watching"], true);
    assert_eq!(w20["checksState"], "passing");
    assert!(w20["next"].as_str().unwrap().contains("already pass"));

    assert!(watcher.has_pending_check_watches(&orchestrator));

    // Verify both watches show up in list_thread_pull_requests
    let listed = mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "list_thread_pull_requests", "arguments": {} }),
        )
        .await
        .expect("list");
    let prs = listed["pullRequests"].as_array().unwrap();
    assert_eq!(prs.len(), 2);
    assert!(prs.iter().all(|p| p["watching"] == true));

    // 6. Simulate server restart: reopen SQLite DB and create brand-new Orchestrator + PrWatcher!
    drop(mcp);
    drop(watcher);
    drop(orchestrator);

    let reopened_db = Database::open(&db_path).expect("reopen db");
    let restarted_orch = Orchestrator::new(reopened_db, OrchestratorConfig::default());
    let restarted_watcher = PrWatcher::new();
    let restarted_mcp =
        OrchestratorMcpService::new(restarted_orch.clone(), registry.clone(), scope.clone())
            .with_pr_watcher(restarted_watcher.clone());

    assert!(restarted_watcher.has_pending_check_watches(&restarted_orch));

    // A second thread watches the same checkout + PR independently.
    let second_thread_id = watch_same_checkout(&restarted_orch, &restarted_mcp, &_project_id).await;
    std::fs::write(fake_gh.with_extension("sh.views"), "").unwrap();

    // Mutate PR #10 to failed and PR #20 to merged -> both wake on restarted watcher!
    std::fs::write(
        &pr10_file,
        json!({
            "number": 10,
            "title": "First PR",
            "url": "https://github.com/acme/studio/pull/10",
            "state": "OPEN",
            "headRefName": "feat/linked-pr",
            "headRefOid": "1111111111111111111111111111111111111111",
            "baseRefName": "main",
            "mergeable": "CONFLICTING",
            "statusCheckRollup": [
                {
                    "name": "ci",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE"
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        &pr20_file,
        json!({
            "number": 20,
            "title": "Second PR",
            "url": "https://github.com/acme/studio/pull/20",
            "state": "MERGED",
            "headRefName": "feat/second",
            "headRefOid": "2222222222222222222222222222222222222222",
            "baseRefName": "main",
            "mergeCommit": { "oid": "abcdef1234567890" },
            "mergedBy": { "login": "maintainer" },
            "statusCheckRollup": []
        })
        .to_string(),
    )
    .unwrap();

    let woken = restarted_watcher.poll_once(&restarted_orch, true).await;
    assert_eq!(woken, 3, "all three watches should wake independently");
    assert_eq!(
        std::fs::read_to_string(fake_gh.with_extension("sh.views")).unwrap(),
        "view\n"
    );
    restarted_watcher
        .unwatch_pull_request(
            &restarted_orch,
            &second_thread_id,
            "github.com",
            "acme/studio",
            10,
            "https://github.com/acme/studio/pull/10",
        )
        .unwrap();

    // #20 is merged so its watch stopped and ended_watch is preserved; #10 is still watched
    {
        let db = restarted_orch.db().lock().unwrap();
        let row20 = ProjectionStore::get_thread_pull_request(
            db.connection(),
            &thread_id,
            "github.com",
            "acme/studio",
            20,
        )
        .unwrap()
        .unwrap();
        assert!(row20.watch.is_none());
        assert!(row20.ended_watch.is_some());
        assert_eq!(row20.snapshot.unwrap().state, PullRequestState::Merged);
    }

    // Re-watching already-merged #20 returns watching=false, state="merged"
    let rewatch20 = restarted_mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "watch_pull_request", "arguments": { "number": 20 } }),
        )
        .await
        .expect("rewatch #20");
    assert_eq!(rewatch20["watching"], false);
    assert_eq!(rewatch20["state"], "merged");

    // Unwatching #10 keeps it linked and suppresses future wakes
    let unwatched10 = restarted_mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "unwatch_pull_request", "arguments": { "number": 10 } }),
        )
        .await
        .expect("unwatch #10");
    assert_eq!(unwatched10["watching"], false);
    assert_eq!(unwatched10["wasWatching"], true);
    assert!(!restarted_watcher.has_pending_check_watches(&restarted_orch));

    // unlink_pull_requests by state: unlink merged (#20), leave open (#10) and unknown-snapshot (#40)
    restarted_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "link_pull_request",
                "arguments": { "url": "https://github.com/acme/studio/pull/40" }
            }),
        )
        .await
        .expect("link #40");
    let bulk_unlink = restarted_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "unlink_pull_requests",
                "arguments": { "states": ["merged"] }
            }),
        )
        .await
        .expect("unlink merged");
    assert_eq!(bulk_unlink["unlinkedCount"], 1);
    assert_eq!(bulk_unlink["remaining"], 2);
    assert_eq!(bulk_unlink["unlinked"][0]["numbers"], json!([20]));

    // 7. Settled thread must not be woken (use a fresh idle thread since prior wakes queued runs).
    let quiet_thread_id = watch_same_checkout(&restarted_orch, &restarted_mcp, &_project_id).await;
    let settle_receipt = restarted_orch
        .dispatch(OrchestrationCommand::ThreadSettle {
            command_id: CommandId::generate(),
            thread_id: quiet_thread_id.clone(),
        })
        .await
        .expect("settle quiet thread");
    assert_eq!(settle_receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);
    std::fs::write(
        &pr10_file,
        json!({
            "number": 10,
            "title": "First PR",
            "url": "https://github.com/acme/studio/pull/10",
            "state": "OPEN",
            "headRefName": "feat/linked-pr",
            "headRefOid": "3333333333333333333333333333333333333333",
            "baseRefName": "main",
            "mergeable": "MERGEABLE",
            "statusCheckRollup": [
                {
                    "name": "ci",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS"
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let woken_after_settle = restarted_watcher.poll_once(&restarted_orch, true).await;
    assert_eq!(woken_after_settle, 0, "settled thread must not be woken");
}
