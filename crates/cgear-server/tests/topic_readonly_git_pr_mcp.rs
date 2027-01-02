//! Read-only Git, diff, log, and PR/Issue MCP tools exposed to Topic Lead sessions,
//! including bound project/worktree scoping, scratch/unbound/blind rejection,
//! ref/flag injection guards, and bounded output truncation.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedWakePolicy,
    InteractionMode, ModelSelection, OrchestrationCommand, ProjectId, ProviderInstanceId, RunId,
    RuntimeMode, ThreadContextPolicy, ThreadId, TopicId, TopicLeadMode, TopicProjectLinkInput,
    WorkspaceMode,
};
use cgear_core::{Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::{AppState, build_router};
use serde_json::{Value, json};
use tower::ServiceExt;

struct TestTempDir(PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-readonly-git-pr-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestTempDir {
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

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: {}",
        args,
        cwd.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn init_repo(dir: &Path, remote_slug: &str) {
    std::fs::create_dir_all(dir).expect("create repo dir");
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.email", "dev@example.com"]);
    git(dir, &["config", "user.name", "Dev"]);
    git(
        dir,
        &[
            "remote",
            "add",
            "origin",
            &format!("git@github.com:{remote_slug}.git"),
        ],
    );
}

fn install_fake_gh(dir: &Path) -> EnvGuard {
    let script = dir.join("fake-gh");
    let log_file = dir.join("gh.log");
    std::fs::write(
        &script,
        format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "{log}"
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  echo '[{{"number":77,"title":"Add readonly git tools","state":"OPEN","isDraft":false,"url":"https://github.com/acme/bound/pull/77","headRefName":"feat/git","baseRefName":"main","updatedAt":"2026-12-28T00:00:00Z","author":{{"login":"alice"}},"reviewDecision":"APPROVED","statusCheckRollup":[]}}]'
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" && "$3" == "77" ]]; then
  echo '{{"number":77,"title":"Add readonly git tools","url":"https://github.com/acme/bound/pull/77","state":"OPEN","isDraft":false,"headRefName":"feat/git","headRefOid":"0123456789abcdef0123456789abcdef01234567","isCrossRepository":false,"headRepository":{{"name":"bound"}},"headRepositoryOwner":{{"login":"acme"}},"baseRefName":"main","reviewDecision":"APPROVED","statusCheckRollup":[],"updatedAt":"2026-12-28T00:00:00Z","body":"PR body text","author":{{"login":"alice"}},"additions":10,"deletions":2,"changedFiles":1,"mergeable":"MERGEABLE","mergeCommit":null,"mergedBy":null}}'
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "merge" && "$3" == "77" ]]; then
  if [[ "$4" != "--repo" || "$5" != "github.com/acme/bound" ]]; then
    echo "missing or wrong --repo on gh pr merge: $*" >&2
    exit 1
  fi
  exit 0
fi
if [[ "$1" == "api" && "$2" == "repos/acme/bound/issues/145" ]]; then
  echo '{{"number":145,"title":"Expose readonly git and PR MCP tools","state":"open","html_url":"https://github.com/acme/bound/issues/145","user":{{"login":"tony"}},"labels":[{{"name":"enhancement"}}],"assignees":[],"body":"Issue body","created_at":"2026-12-27T00:00:00Z","updated_at":"2026-12-28T00:00:00Z","closed_at":null,"comments":0}}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == repos/acme/bound/issues/145/comments* ]]; then
  echo '[]'
  exit 0
fi
if [[ "$1" == "issue" && "$2" == "list" ]]; then
  echo '[{{"number":145,"title":"Expose readonly git and PR MCP tools","state":"OPEN","url":"https://github.com/acme/bound/issues/145","author":{{"login":"tony"}},"assignees":[],"labels":[{{"name":"enhancement"}}],"updatedAt":"2026-12-28T00:00:00Z","comments":[]}}]'
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
"#,
            log = log_file.display()
        ),
    )
    .expect("write fake gh");
    let mut perms = std::fs::metadata(&script).expect("meta").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).expect("chmod");
    EnvGuard::set("CGEAR_GH_BIN", script.to_str().unwrap())
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

async fn mcp_request(
    app: &axum::Router,
    token: &str,
    method: &str,
    params: Value,
) -> (StatusCode, Value) {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: Value = serde_json::from_slice(&bytes).unwrap_or(json!({}));
    (status, payload)
}

async fn mcp_call(app: &axum::Router, token: &str, name: &str, args: Value) -> (bool, Value) {
    let (status, payload) = mcp_request(
        app,
        token,
        "tools/call",
        json!({ "name": name, "arguments": args }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "unexpected HTTP status for {name}: {payload}");
    let is_err = payload.get("error").is_some()
        || payload
            .pointer("/result/isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let data = payload
        .pointer("/result/structuredContent")
        .cloned()
        .unwrap_or(payload);
    (is_err, data)
}

#[tokio::test]
async fn topic_lead_readonly_git_pr_issue_mcp_enforces_boundaries_and_truncation() {
    let tmp = TestTempDir::new();
    let _gh_guard = install_fake_gh(tmp.path());

    let bound_root = tmp.path().join("bound-repo");
    init_repo(&bound_root, "acme/bound");
    std::fs::write(bound_root.join("README.md"), "hello\n").unwrap();
    std::fs::write(bound_root.join("notes.txt"), "line1\n").unwrap();
    git(&bound_root, &["add", "."]);
    git(&bound_root, &["commit", "-m", "initial commit"]);
    let c1 = git(&bound_root, &["rev-parse", "HEAD"]);

    std::fs::write(bound_root.join("README.md"), "hello\nworld\n").unwrap();
    std::fs::write(bound_root.join("big.txt"), "中文数据行\n".repeat(120)).unwrap();
    git(&bound_root, &["add", "."]);
    git(&bound_root, &["commit", "-m", "add big utf8 file"]);
    let c2 = git(&bound_root, &["rev-parse", "HEAD"]);

    // Working-tree dirt on bound repo
    std::fs::write(bound_root.join("notes.txt"), "line1\nmodified\n").unwrap();
    std::fs::write(bound_root.join("untracked.txt"), "new\n").unwrap();

    // Create a real git worktree for the Topic Worker
    let worker_wt = tmp.path().join("worker-wt");
    git(
        &bound_root,
        &[
            "worktree",
            "add",
            "-b",
            "feat/worker-wt",
            worker_wt.to_str().unwrap(),
            "main",
        ],
    );
    std::fs::write(worker_wt.join("worker_only.txt"), "from worker worktree\n").unwrap();
    git(&worker_wt, &["add", "worker_only.txt"]);
    git(&worker_wt, &["commit", "-m", "worker commit"]);

    // Second unbound repo
    let unbound_root = tmp.path().join("unbound-repo");
    init_repo(&unbound_root, "acme/unbound");
    std::fs::write(unbound_root.join("secret.txt"), "top secret\n").unwrap();
    git(&unbound_root, &["add", "."]);
    git(&unbound_root, &["commit", "-m", "unbound commit"]);

    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.path().join("topic-scratch"));

    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    let state = AppState::new(orch.clone(), registry, "127.0.0.1:0".parse().unwrap());
    let app = build_router(state.clone());

    let bound_proj = ProjectId::new("proj_bound");
    let unbound_proj = ProjectId::new("proj_unbound");
    for (pid, title, root) in [
        (&bound_proj, "Bound Repo", &bound_root),
        (&unbound_proj, "Unbound Repo", &unbound_root),
    ] {
        assert_eq!(
            orch.dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: pid.clone(),
                title: title.to_owned(),
                workspace_root: root.to_string_lossy().to_string(),
                default_model_selection: None,
            })
            .await
            .unwrap()
            .status,
            CommandReceiptStatus::Accepted
        );
    }

    let topic_id = TopicId::new("topic_git_pr");
    let lead_tid = ThreadId::new("thread_lead_git_pr");
    let scratch_pid = ProjectId::new("proj_scratch_git_pr");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "git-pr-mcp".to_owned(),
            title: "Git PR MCP".to_owned(),
            brief_md: "Inspect git and PRs safely".to_owned(),
            lead_thread_id: lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: bound_proj.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: lead_run.clone(),
                text: "Review repo state".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            RuntimeMode::FullAccess,
            None,
        )
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Delegate a normal Worker and attach the real git worktree to it.
    let worker_tid = ThreadId::new("thread_worker_git_pr");
    let worker_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: worker_run.clone(),
            title: "Worker WT".to_owned(),
            task: "implement".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(bound_proj.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    {
        let db = orch.db().lock().unwrap();
        let ws_json = json!({
            "backend": "git-worktree",
            "mode": "worktree",
            "rootPath": worker_wt.to_string_lossy(),
            "branch": "feat/worker-wt",
            "baseCommit": c2,
            "repositories": []
        })
        .to_string();
        db.connection()
            .execute(
                "UPDATE threads SET workspace_json = ?1 WHERE id = ?2",
                rusqlite::params![ws_json, worker_tid.as_str()],
            )
            .unwrap();
    }

    // Spawn a blind Worker in bound_proj.
    let blind_tid = ThreadId::new("thread_blind_git_pr");
    let blind_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: blind_tid.clone(),
            child_run_id: blind_run.clone(),
            title: "Blind Reviewer".to_owned(),
            task: "audit".to_owned(),
            role: Some("review".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(bound_proj.clone()),
            target_thread_id: None,
            context_policy: Some(ThreadContextPolicy::Blind),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let lead_token = state
        .mcp_registry
        .prepare_run(&lead_tid, &lead_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();
    let blind_token = state
        .mcp_registry
        .prepare_run(&blind_tid, &blind_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();

    // 1. Discovery: Lead eagerly sees read-only Git/PR/Issue tools in DeferredProxy tools/list.
    let (status, list_payload) = mcp_request(&app, &lead_token, "tools/list", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    let lead_tools: Vec<&str> = list_payload
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .filter_map(|t| t.get("name").and_then(Value::as_str))
        .collect();
    for expected in [
        "cgear_git_status",
        "cgear_git_diff",
        "cgear_git_log",
        "pull_request_read",
        "pull_request_list",
        "issue_read",
        "issue_list",
    ] {
        assert!(lead_tools.contains(&expected), "Lead missing eager tool `{expected}`: {lead_tools:?}");
    }
    for forbidden in [
        "pull_request_create",
        "pull_request_merge",
        "pull_request_review",
        "pull_request_update",
        "pull_request_respond",
        "issue_comment",
        "link_issue",
        "ci_rerun",
    ] {
        assert!(!lead_tools.contains(&forbidden), "Lead must not see write tool `{forbidden}`");
    }

    // 2. Lead calls cgear_git_status on default primary project & Worker worktree.
    let (is_err, st_default) = mcp_call(&app, &lead_token, "cgear_git_status", json!({})).await;
    assert!(!is_err, "Lead git status failed: {st_default}");
    assert_eq!(st_default["projectId"], "proj_bound");
    assert_eq!(st_default["branch"], "main");
    assert_eq!(st_default["isDirty"], true);
    assert_eq!(st_default["counts"]["unstaged"], 1);
    assert_eq!(st_default["counts"]["untracked"], 1);

    let (is_err, st_worker) = mcp_call(
        &app,
        &lead_token,
        "cgear_git_status",
        json!({ "threadId": worker_tid }),
    )
    .await;
    assert!(!is_err, "Lead worker worktree git status failed: {st_worker}");
    assert_eq!(st_worker["branch"], "feat/worker-wt");
    assert_eq!(st_worker["isDirty"], false);

    // 3. Lead calls cgear_git_diff (statOnly, baseRef/headRef, path, truncation, worker worktree).
    let (is_err, diff_stat) = mcp_call(
        &app,
        &lead_token,
        "cgear_git_diff",
        json!({ "projectId": bound_proj, "statOnly": true, "baseRef": c1, "headRef": c2 }),
    )
    .await;
    assert!(!is_err, "Lead git diff --stat failed: {diff_stat}");
    let stat_out = diff_stat["output"].as_str().unwrap();
    assert!(stat_out.contains("README.md") && stat_out.contains("big.txt"), "{stat_out}");

    let (is_err, diff_path) = mcp_call(
        &app,
        &lead_token,
        "cgear_git_diff",
        json!({ "baseRef": c1, "headRef": c2, "path": "README.md" }),
    )
    .await;
    assert!(!is_err, "Lead git diff path filter failed: {diff_path}");
    let path_out = diff_path["output"].as_str().unwrap();
    assert!(path_out.contains("README.md") && !path_out.contains("big.txt"), "{path_out}");

    let (is_err, diff_trunc) = mcp_call(
        &app,
        &lead_token,
        "cgear_git_diff",
        json!({ "baseRef": c1, "headRef": c2, "path": "big.txt", "maxBytes": 256 }),
    )
    .await;
    assert!(!is_err, "Lead git diff truncation failed: {diff_trunc}");
    assert_eq!(diff_trunc["truncated"], true);
    assert!(diff_trunc["output"].as_str().unwrap().len() <= 256);

    let (is_err, diff_worker) = mcp_call(
        &app,
        &lead_token,
        "cgear_git_diff",
        json!({ "threadId": worker_tid, "baseRef": "main", "statOnly": true }),
    )
    .await;
    assert!(!is_err, "Lead worker worktree diff failed: {diff_worker}");
    assert!(diff_worker["output"].as_str().unwrap().contains("worker_only.txt"));

    // 4. Lead calls cgear_git_log (bounded limit, ref, path, invalid limit rejection).
    let (is_err, log_res) = mcp_call(
        &app,
        &lead_token,
        "cgear_git_log",
        json!({ "threadId": worker_tid, "limit": 2 }),
    )
    .await;
    assert!(!is_err, "Lead git log failed: {log_res}");
    assert_eq!(log_res["commits"].as_array().unwrap().len(), 2);
    assert_eq!(log_res["commits"][0]["subject"], "worker commit");
    assert_eq!(log_res["truncated"], true);

    for bad_limit in [0, 51] {
        let (is_err, res) = mcp_call(
            &app,
            &lead_token,
            "cgear_git_log",
            json!({ "limit": bad_limit }),
        )
        .await;
        assert!(is_err, "limit={bad_limit} must be rejected: {res}");
    }

    // 5. Lead calls read-only PR & Issue tools (default primary project, zero shell needed).
    let (is_err, pr_list) = mcp_call(&app, &lead_token, "pull_request_list", json!({})).await;
    assert!(!is_err, "Lead pull_request_list failed: {pr_list}");
    assert_eq!(pr_list["pullRequests"][0]["number"], 77);

    let (is_err, pr_read) = mcp_call(
        &app,
        &lead_token,
        "pull_request_read",
        json!({ "number": 77, "include": ["body"] }),
    )
    .await;
    assert!(!is_err, "Lead pull_request_read failed: {pr_read}");
    assert_eq!(pr_read["number"], 77);
    assert_eq!(pr_read["body"], "PR body text");

    let (is_err, issue_list) = mcp_call(&app, &lead_token, "issue_list", json!({})).await;
    assert!(!is_err, "Lead issue_list failed: {issue_list}");
    assert_eq!(issue_list["issues"][0]["number"], 145);

    let (is_err, issue_read) = mcp_call(
        &app,
        &lead_token,
        "issue_read",
        json!({ "number": 145 }),
    )
    .await;
    assert!(!is_err, "Lead issue_read failed: {issue_read}");
    assert_eq!(issue_read["number"], 145);
    assert_eq!(issue_read["body"], "Issue body");

    // 6. Lead cgear_worktree_list defaults to bound primary project and blocks unbound/scratch.
    let (is_err, wt_list) = mcp_call(&app, &lead_token, "cgear_worktree_list", json!({})).await;
    assert!(!is_err, "Lead cgear_worktree_list failed: {wt_list}");
    assert_eq!(wt_list["projectId"], "proj_bound");
    let (is_err, wt_unbound) = mcp_call(
        &app,
        &lead_token,
        "cgear_worktree_list",
        json!({ "projectId": unbound_proj }),
    )
    .await;
    assert!(is_err, "Lead cgear_worktree_list on unbound project must fail: {wt_unbound}");

    let (is_err, lead_git_status) = mcp_call(
        &app,
        &lead_token,
        "cgear_git_status",
        json!({ "threadId": lead_tid }),
    )
    .await;
    assert!(
        !is_err,
        "Bound Lead cgear_git_status via lead threadId should resolve to bound project: {lead_git_status}"
    );
    assert_eq!(lead_git_status["projectId"], bound_proj.as_str());

    // 7. Reject nonexistent scratch id, unbound project, mutually exclusive args, and injection refs.
    for (tool, args) in [
        ("cgear_git_status", json!({ "projectId": scratch_pid })),
        ("cgear_git_status", json!({ "projectId": unbound_proj })),
        ("cgear_git_status", json!({ "projectId": bound_proj, "threadId": worker_tid })),
        ("cgear_git_diff", json!({ "projectId": scratch_pid })),
        ("cgear_git_diff", json!({ "projectId": unbound_proj })),
        ("cgear_git_diff", json!({ "baseRef": "--output=/tmp/evil" })),
        ("cgear_git_diff", json!({ "headRef": "-p" })),
        ("cgear_git_diff", json!({ "baseRef": "main..other" })),
        ("cgear_git_diff", json!({ "baseRef": "HEAD:README.md" })),
        ("cgear_git_diff", json!({ "path": "../unbound-repo/secret.txt" })),
        ("cgear_git_log", json!({ "ref": "--exec=id" })),
        ("cgear_git_log", json!({ "ref": "HEAD@{0}" })),
        ("cgear_git_log", json!({ "path": ".git/config" })),
        ("pull_request_read", json!({ "projectId": scratch_pid, "number": 77 })),
        ("pull_request_list", json!({ "projectId": unbound_proj })),
        ("issue_read", json!({ "projectId": scratch_pid, "number": 145 })),
        ("issue_list", json!({ "projectId": unbound_proj })),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, tool, args.clone()).await;
        assert!(is_err, "Lead call `{tool}` with {args} must be rejected: {res}");
    }

    // 8. Blind Worker is strictly denied all read-only Git/PR/Issue tools (direct & tool_call).
    for (tool, args) in [
        ("cgear_git_status", json!({})),
        ("cgear_git_diff", json!({})),
        ("cgear_git_log", json!({})),
        ("pull_request_read", json!({ "number": 77 })),
        ("pull_request_list", json!({})),
        ("issue_read", json!({ "number": 145 })),
        ("issue_list", json!({})),
    ] {
        let (is_err, res) = mcp_call(&app, &blind_token, tool, args.clone()).await;
        assert!(is_err, "Blind worker must be denied `{tool}` directly: {res}");
        let (is_err, res) = mcp_call(
            &app,
            &blind_token,
            "tool_call",
            json!({ "name": tool, "arguments": args }),
        )
        .await;
        assert!(is_err, "Blind worker must be denied `{tool}` via tool_call: {res}");
    }

    // 9. Mutating code/project/PR-creation tools remain blocked, while Issue/PR/CI coordination
    //    tools are exposed to Topic Lead.
    for (tool, args) in [
        ("pull_request_create", json!({ "title": "no" })),
        ("write_pull_request_guides", json!({})),
        ("cgear_project_create", json!({ "title": "no", "workspaceRoot": "/tmp" })),
        ("request_secret", json!({ "name": "SECRET" })),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, tool, args).await;
        assert!(is_err, "Lead must be denied blocked tool `{tool}`: {res}");
    }
    let (_, search_all) = mcp_call(
        &app,
        &lead_token,
        "tool_search",
        json!({ "query": "pull_request issue ci_rerun worktree_handoff thread_organize thread_update", "limit": 50 }),
    )
    .await;
    let search_text = search_all.to_string();
    for allowed in [
        "cgear_thread_organize",
        "cgear_thread_update",
        "cgear_worktree_handoff",
        "issue_comment",
        "link_issue",
        "unlink_issue",
        "pull_request_update",
        "pull_request_respond",
        "pull_request_review",
        "pull_request_merge",
        "link_pull_request",
        "link_pull_requests",
        "unlink_pull_request",
        "unlink_pull_requests",
        "watch_pull_request",
        "unwatch_pull_request",
        "ci_rerun",
    ] {
        let (_, probe) = mcp_call(&app, &lead_token, allowed, json!({})).await;
        assert!(
            !probe.to_string().contains("tool_unavailable")
                && !probe.to_string().contains("is blocked for Topic Lead"),
            "Topic Lead must have access to `{allowed}` (search={search_text}): {probe}"
        );
    }

    // 9a. Topic Lead housekeeping tools work on its own child threads and reject Lead itself
    //     or threads outside this Topic.
    let (is_err, lead_self_org) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_organize",
        json!({ "action": "pin" }),
    )
    .await;
    assert!(
        is_err && lead_self_org.to_string().contains("forbidden"),
        "Lead must be forbidden from organizing itself: {lead_self_org}"
    );
    let (is_err, lead_self_upd) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_update",
        json!({ "threadId": lead_tid, "title": "Renamed Lead" }),
    )
    .await;
    assert!(
        is_err && lead_self_upd.to_string().contains("forbidden"),
        "Lead must be forbidden from updating itself: {lead_self_upd}"
    );
    let (is_err, lead_self_handoff) = mcp_call(
        &app,
        &lead_token,
        "cgear_worktree_handoff",
        json!({}),
    )
    .await;
    assert!(
        is_err && lead_self_handoff.to_string().contains("forbidden"),
        "Lead must be forbidden from handing off its own thread: {lead_self_handoff}"
    );

    let outside_tid = ThreadId::new("thread_outside_topic");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: outside_tid.clone(),
            project_id: Some(unbound_proj.clone()),
            title: "Outside Thread".to_owned(),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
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
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    // Another Topic sharing the same bound project: Lead must be forbidden from mutating its child.
    let other_topic_id = TopicId::new("topic_other_shared_proj");
    let other_lead_tid = ThreadId::new("thread_other_lead");
    let other_worker_tid = ThreadId::new("thread_other_topic_worker");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: other_topic_id,
            slug: "other-topic".to_owned(),
            title: "Other Topic".to_owned(),
            brief_md: "Other brief".to_owned(),
            lead_thread_id: other_lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: bound_proj.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let other_lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: other_lead_tid.clone(),
                run_id: other_lead_run.clone(),
                text: "Start other topic".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            RuntimeMode::FullAccess,
            None,
        )
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: other_lead_tid,
            parent_run_id: other_lead_run,
            child_thread_id: other_worker_tid.clone(),
            child_run_id: RunId::generate(),
            title: "Other Topic Worker".to_owned(),
            task: "work".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(bound_proj.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    for (tool, args) in [
        ("cgear_thread_organize", json!({ "threadId": outside_tid, "action": "pin" })),
        ("cgear_thread_update", json!({ "threadId": outside_tid, "title": "Hack" })),
        ("cgear_worktree_handoff", json!({ "sourceThreadId": outside_tid })),
        ("cgear_thread_organize", json!({ "threadId": other_worker_tid, "action": "archive" })),
        ("cgear_thread_update", json!({ "threadId": other_worker_tid, "title": "Hack2" })),
        ("cgear_worktree_handoff", json!({ "sourceThreadId": other_worker_tid })),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, tool, args).await;
        assert!(
            is_err && res.to_string().contains("forbidden"),
            "Lead must be forbidden from `{tool}` on outside/other-Topic thread: {res}"
        );
    }

    let (is_err, org_child) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_organize",
        json!({ "threadId": worker_tid, "action": "pin" }),
    )
    .await;
    assert!(!is_err, "Lead should organize own child thread: {org_child}");
    let (is_err, upd_child) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_update",
        json!({ "threadId": worker_tid, "title": "Updated Worker Title" }),
    )
    .await;
    assert!(!is_err, "Lead should update own child thread: {upd_child}");
    assert_eq!(upd_child["thread"]["title"], "Updated Worker Title");

    // Settle Workers before worktree handoff (handoff requires no active run on source).
    for (tid, rid) in [(&worker_tid, &worker_run), (&blind_tid, &blind_run)] {
        orch.ingest_provider_event(cgear_contracts::ProviderEvent::TurnSettled {
            thread_id: tid.clone(),
            run_id: rid.clone(),
            native_turn_id: None,
            summary: Some("done".to_owned()),
            usage: None,
            completed_at: cgear_contracts::IsoDateTime::now(),
        })
        .await
        .unwrap();
    }

    // Omitting targetThreadId on cgear_worktree_handoff must be rejected for Topic Lead
    // so it cannot create an unowned root thread outside the Topic.
    let (is_err, handoff_no_target) = mcp_call(
        &app,
        &lead_token,
        "cgear_worktree_handoff",
        json!({ "sourceThreadId": worker_tid, "title": "Should Fail" }),
    )
    .await;
    assert!(
        is_err && handoff_no_target.to_string().contains("targetThreadId"),
        "Lead must provide explicit targetThreadId for worktree handoff: {handoff_no_target}"
    );

    // Handing off to an explicit in-scope child thread in the same Topic succeeds.
    let handoff_target_id = ThreadId::new("thread_worker_handoff_target");
    let handoff_target_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: handoff_target_id.clone(),
            child_run_id: handoff_target_run.clone(),
            title: "Handoff Target".to_owned(),
            task: "receive worktree".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(bound_proj.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(cgear_contracts::ProviderEvent::TurnSettled {
        thread_id: handoff_target_id.clone(),
        run_id: handoff_target_run,
        native_turn_id: None,
        summary: Some("ready".to_owned()),
        usage: None,
        completed_at: cgear_contracts::IsoDateTime::now(),
    })
    .await
    .unwrap();
    let (is_err, handoff_child) = mcp_call(
        &app,
        &lead_token,
        "cgear_worktree_handoff",
        json!({ "sourceThreadId": worker_tid, "targetThreadId": handoff_target_id }),
    )
    .await;
    assert!(!is_err, "Lead should hand off own child worktree to in-scope target: {handoff_child}");
    assert_eq!(handoff_child["targetThreadId"], handoff_target_id.as_str());

    // 9b. Lead must be denied issue/PR read & write tools targeting an unbound remote repo or URL.
    for (tool, args) in [
        ("issue_read", json!({ "projectId": bound_proj, "repository": "acme/unbound", "number": 1 })),
        ("issue_read", json!({ "projectId": bound_proj, "url": "https://github.com/acme/unbound/issues/1" })),
        ("link_issue", json!({ "threadId": worker_tid, "repository": "acme/unbound", "number": 1 })),
        ("link_issue", json!({ "threadId": worker_tid, "url": "https://github.com/acme/unbound/issues/1" })),
        ("unlink_issue", json!({ "threadId": worker_tid, "repository": "acme/unbound", "number": 1 })),
        ("issue_comment", json!({ "threadId": worker_tid, "repository": "acme/unbound", "number": 1, "body": "no" })),
        ("pull_request_read", json!({ "projectId": bound_proj, "url": "https://github.com/acme/unbound/pull/1" })),
        ("pull_request_read", json!({ "projectId": bound_proj, "repository": "acme/unbound", "number": 1 })),
        ("pull_request_update", json!({ "threadId": worker_tid, "repository": "acme/unbound", "number": 1, "title": "no" })),
        ("pull_request_respond", json!({ "threadId": worker_tid, "url": "https://github.com/acme/unbound/pull/1", "body": "no" })),
        ("pull_request_review", json!({ "threadId": worker_tid, "repository": "acme/unbound", "number": 1, "verdict": "comment", "body": "no" })),
        ("pull_request_merge", json!({ "threadId": worker_tid, "url": "https://github.com/acme/unbound/pull/1" })),
        ("link_pull_request", json!({ "threadId": worker_tid, "url": "https://github.com/acme/unbound/pull/1" })),
        ("link_pull_requests", json!({ "threadId": worker_tid, "urls": ["https://github.com/acme/unbound/pull/1"] })),
        ("unlink_pull_request", json!({ "threadId": worker_tid, "url": "https://github.com/acme/unbound/pull/1" })),
        ("watch_pull_request", json!({ "threadId": worker_tid, "url": "https://github.com/acme/unbound/pull/1" })),
        ("unwatch_pull_request", json!({ "threadId": worker_tid, "url": "https://github.com/acme/unbound/pull/1" })),
        ("ci_rerun", json!({ "threadId": worker_tid, "repository": "acme/unbound", "number": 1 })),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, tool, args.clone()).await;
        assert!(is_err, "Lead must be denied unbound remote `{tool}` ({args}): {res}");
    }

    // 10. After unlinking the bound project, Lead can no longer inspect it or its former Worker.
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicUnlinkProject {
            command_id: CommandId::generate(),
            topic_id,
            project_id: bound_proj.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    for (tool, args) in [
        ("cgear_git_status", json!({ "projectId": bound_proj })),
        ("cgear_git_status", json!({ "threadId": worker_tid })),
        ("cgear_git_diff", json!({})),
        ("pull_request_list", json!({})),
        ("issue_list", json!({})),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, tool, args.clone()).await;
        assert!(is_err, "Lead must be denied `{tool}` ({args}) after unlink: {res}");
    }
}

#[tokio::test]
async fn topic_lead_merge_and_thread_list_target_bound_projects() {
    let tmp = TestTempDir::new();
    let _gh_guard = install_fake_gh(tmp.path());

    let bound_root = tmp.path().join("bound-repo");
    init_repo(&bound_root, "acme/bound");
    std::fs::write(bound_root.join("README.md"), "hello\n").unwrap();
    git(&bound_root, &["add", "."]);
    git(&bound_root, &["commit", "-m", "initial commit"]);

    let second_root = tmp.path().join("second-repo");
    init_repo(&second_root, "acme/second");
    std::fs::write(second_root.join("README.md"), "second\n").unwrap();
    git(&second_root, &["add", "."]);
    git(&second_root, &["commit", "-m", "second commit"]);

    let unbound_root = tmp.path().join("unbound-repo");
    init_repo(&unbound_root, "acme/unbound");
    std::fs::write(unbound_root.join("secret.txt"), "secret\n").unwrap();
    git(&unbound_root, &["add", "."]);
    git(&unbound_root, &["commit", "-m", "unbound commit"]);

    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.path().join("topic-scratch"));

    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    let state = AppState::new(orch.clone(), registry, "127.0.0.1:0".parse().unwrap());
    let app = build_router(state.clone());

    let bound_proj = ProjectId::new("proj_bound_merge");
    let second_proj = ProjectId::new("proj_second_merge");
    let unbound_proj = ProjectId::new("proj_unbound_merge");
    for (pid, title, root) in [
        (&bound_proj, "Bound Repo", &bound_root),
        (&second_proj, "Second Repo", &second_root),
        (&unbound_proj, "Unbound Repo", &unbound_root),
    ] {
        assert_eq!(
            orch.dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: pid.clone(),
                title: title.to_owned(),
                workspace_root: root.to_string_lossy().to_string(),
                default_model_selection: None,
            })
            .await
            .unwrap()
            .status,
            CommandReceiptStatus::Accepted
        );
    }

    // Standalone user thread in the bound project (must stay hidden from Topic Lead).
    let standalone_tid = ThreadId::new("thread_standalone_in_bound");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: standalone_tid.clone(),
            project_id: Some(bound_proj.clone()),
            title: "Standalone User Thread".to_owned(),
            model_selection: test_model(),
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
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Primary Read-only Topic Lead with full-access worker ceiling and two bound projects.
    let topic_id = TopicId::new("topic_merge_scope");
    let lead_tid = ThreadId::new("thread_lead_merge_scope");
    let scratch_pid = ProjectId::new("proj_scratch_merge_scope");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "merge-scope".to_owned(),
            title: "Merge Scope".to_owned(),
            brief_md: "Coordinate bound PRs".to_owned(),
            lead_thread_id: lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![
                TopicProjectLinkInput {
                    project_id: bound_proj.clone(),
                    is_primary: true,
                    note: String::new(),
                },
                TopicProjectLinkInput {
                    project_id: second_proj.clone(),
                    is_primary: false,
                    note: String::new(),
                },
            ],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: lead_run.clone(),
                text: "Merge approved PR".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            RuntimeMode::FullAccess,
            None,
        )
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let worker_tid = ThreadId::new("thread_worker_merge_full_access");
    let worker_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: worker_run.clone(),
            title: "Full-Access Worker".to_owned(),
            task: "Open PR".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(bound_proj.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Second Topic sharing bound_proj with its own Worker (must stay hidden from first Lead).
    let other_topic_id = TopicId::new("topic_other_merge_scope");
    let other_lead_tid = ThreadId::new("thread_other_lead_merge_scope");
    let other_scratch_pid = ProjectId::new("proj_other_scratch_merge_scope");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: other_topic_id,
            slug: "other-merge-scope".to_owned(),
            title: "Other Topic".to_owned(),
            brief_md: "Other brief".to_owned(),
            lead_thread_id: other_lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: bound_proj.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let other_lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: other_lead_tid.clone(),
                run_id: other_lead_run.clone(),
                text: "Start other topic".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            RuntimeMode::FullAccess,
            None,
        )
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let other_worker_tid = ThreadId::new("thread_other_topic_worker");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: other_lead_tid.clone(),
            parent_run_id: other_lead_run,
            child_thread_id: other_worker_tid.clone(),
            child_run_id: RunId::generate(),
            title: "Other Topic Worker".to_owned(),
            task: "Other work".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(bound_proj.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let lead_token = state
        .mcp_registry
        .prepare_run(&lead_tid, &lead_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();

    // Verify the Read-only Lead's own effective mode is approval-required while child is full-access.
    let lead_shell = orch.get_thread_shell(&lead_tid).unwrap().unwrap();
    let worker_shell = orch.get_thread_shell(&worker_tid).unwrap().unwrap();
    assert_eq!(lead_shell.runtime_mode, RuntimeMode::ApprovalRequired);
    assert_eq!(worker_shell.runtime_mode, RuntimeMode::FullAccess);

    // 1. cgear_thread_list allows bound projects while preserving is_thread_visible_to_caller filtering.
    let (is_err, list_bound) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_list",
        json!({ "projectId": bound_proj }),
    )
    .await;
    assert!(!is_err, "Lead cgear_thread_list on bound project failed: {list_bound}");
    assert_eq!(list_bound["projectId"], bound_proj.as_str());
    let listed_ids: Vec<&str> = list_bound["threads"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str))
        .collect();
    assert!(listed_ids.contains(&worker_tid.as_str()), "missing own worker: {listed_ids:?}");
    assert!(!listed_ids.contains(&standalone_tid.as_str()), "must hide standalone thread: {listed_ids:?}");
    assert!(!listed_ids.contains(&other_worker_tid.as_str()), "must hide other topic worker: {listed_ids:?}");

    let (is_err, list_second) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_list",
        json!({ "projectId": second_proj }),
    )
    .await;
    assert!(!is_err, "Lead cgear_thread_list on second bound project failed: {list_second}");
    assert_eq!(list_second["projectId"], second_proj.as_str());
    assert_eq!(list_second["threads"].as_array().unwrap().len(), 0);

    let (is_err, list_default) = mcp_call(&app, &lead_token, "cgear_thread_list", json!({})).await;
    assert!(!is_err, "Lead default cgear_thread_list failed: {list_default}");
    assert_eq!(list_default["projectId"], bound_proj.as_str());

    for bad_pid in [&unbound_proj, &other_scratch_pid] {
        let (is_err, res) = mcp_call(
            &app,
            &lead_token,
            "cgear_thread_list",
            json!({ "projectId": bad_pid }),
        )
        .await;
        assert!(is_err, "Lead cgear_thread_list must reject `{bad_pid}`: {res}");
    }

    // 1b. Topic Lead cgear_thread_search includes its own project_id=NULL Lead thread
    //     while still hiding other Topics' threads.
    let (is_err, lead_search) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_search",
        json!({ "query": "Lead" }),
    )
    .await;
    assert!(!is_err, "Lead cgear_thread_search failed: {lead_search}");
    let search_ids: Vec<&str> = lead_search["hits"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|h| h["threadId"].as_str())
        .collect();
    assert!(
        search_ids.contains(&lead_tid.as_str()),
        "Lead cgear_thread_search must include its own project_id=NULL Lead thread: {lead_search}"
    );
    assert!(
        !search_ids.contains(&other_worker_tid.as_str()),
        "Lead cgear_thread_search must hide other topic workers: {lead_search}"
    );

    // 2. pull_request_merge succeeds for Read-only Lead targeting:
    //    (a) its own full-access child Worker (with expectedHeadSha to exercise pre-merge gh pr view),
    //    (b) an explicit bound projectId,
    //    (c) omitted threadId/projectId auto-resolving the primary bound project.
    let _gh_repo_guard = EnvGuard::set("GH_REPO", "acme/unbound");
    let gh_log_path = tmp.path().join("gh.log");
    for (label, args) in [
        (
            "child worker",
            json!({ "threadId": worker_tid, "number": 77, "method": "squash", "expectedHeadSha": "0123456789abcdef0123456789abcdef01234567" }),
        ),
        (
            "bound projectId",
            json!({ "projectId": bound_proj, "host": "github.com", "repository": "acme/bound", "number": 77, "method": "squash" }),
        ),
        (
            "default primary bound project",
            json!({ "host": "github.com", "repository": "acme/bound", "number": 77, "method": "squash" }),
        ),
    ] {
        let (is_err, merged) = mcp_call(&app, &lead_token, "pull_request_merge", args).await;
        assert!(!is_err, "Lead pull_request_merge ({label}) failed: {merged}");
        assert_eq!(merged["repository"], "acme/bound");
        assert_eq!(merged["number"], 77);
    }
    let gh_log = std::fs::read_to_string(&gh_log_path).expect("read fake-gh log");
    let merge_lines: Vec<&str> = gh_log
        .lines()
        .filter(|line| line.starts_with("pr merge 77 "))
        .collect();
    let view_lines: Vec<&str> = gh_log
        .lines()
        .filter(|line| line.starts_with("pr view 77 "))
        .collect();
    assert_eq!(merge_lines.len(), 3, "expected 3 gh pr merge calls: {gh_log}");
    assert_eq!(view_lines.len(), 4, "expected 1 pre-merge + 3 post-merge gh pr view calls: {gh_log}");
    for line in merge_lines.iter().chain(view_lines.iter()) {
        assert!(
            line.contains(" --repo github.com/acme/bound "),
            "expected explicit --repo github.com/acme/bound in `{line}`"
        );
    }

    // 3. Bound Lead threadId resolves seamlessly to its bound primary project.
    let (is_err, lead_merge) = mcp_call(
        &app,
        &lead_token,
        "pull_request_merge",
        json!({ "threadId": lead_tid, "number": 77 }),
    )
    .await;
    assert!(
        !is_err,
        "Bound Lead pull_request_merge via lead threadId should resolve to bound project: {lead_merge}"
    );
    assert_eq!(lead_merge["repository"], "acme/bound");

    // Reject mutually exclusive args, unbound/nonexistent scratch projects, other Topic workers,
    // and mismatched remote repository.
    for (label, args) in [
        (
            "both projectId and threadId",
            json!({ "projectId": bound_proj, "threadId": worker_tid, "number": 77 }),
        ),
        (
            "unbound projectId",
            json!({ "projectId": unbound_proj, "number": 77 }),
        ),
        (
            "scratch projectId",
            json!({ "projectId": scratch_pid, "number": 77 }),
        ),
        (
            "other topic worker",
            json!({ "threadId": other_worker_tid, "number": 77 }),
        ),
        (
            "mismatched remote repository",
            json!({ "projectId": bound_proj, "host": "github.com", "repository": "acme/unbound", "number": 77 }),
        ),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, "pull_request_merge", args).await;
        assert!(is_err, "Lead pull_request_merge ({label}) must fail: {res}");
    }

    // 4. Lowering the Topic's worker_runtime_ceiling below the Worker's runtime_mode blocks merge.
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: Some(RuntimeMode::ApprovalRequired),
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let (is_err, res) = mcp_call(
        &app,
        &lead_token,
        "pull_request_merge",
        json!({ "threadId": worker_tid, "number": 77 }),
    )
    .await;
    assert!(
        is_err && res.to_string().contains("ceiling"),
        "Lead pull_request_merge must enforce narrowed live worker_runtime_ceiling: {res}"
    );

    // 5. After settling the worker and unlinking bound_proj, cgear_thread_list and pull_request_merge reject it.
    orch.ingest_provider_event(cgear_contracts::ProviderEvent::TurnSettled {
        thread_id: worker_tid.clone(),
        run_id: worker_run,
        native_turn_id: None,
        summary: Some("done".to_owned()),
        usage: None,
        completed_at: cgear_contracts::IsoDateTime::now(),
    })
    .await
    .unwrap();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicUnlinkProject {
            command_id: CommandId::generate(),
            topic_id,
            project_id: bound_proj.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    for (tool, args) in [
        ("cgear_thread_list", json!({ "projectId": bound_proj })),
        ("pull_request_merge", json!({ "projectId": bound_proj, "number": 77 })),
        ("pull_request_merge", json!({ "threadId": worker_tid, "number": 77 })),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, tool, args.clone()).await;
        assert!(is_err, "Lead must be denied `{tool}` ({args}) after unlink: {res}");
    }
}
