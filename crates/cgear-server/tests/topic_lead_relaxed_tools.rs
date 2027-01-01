//! Integration tests for relaxed Topic Lead read/coordination MCP tools (Issue #244):
//! - `issue_create`, `issue_update`, `issue_comment`, `link_issue`, `unlink_issue` resolving
//!   the Topic's bound primary project when `project_id` is `None`.
//! - `preview_*` tools exposed to Topic Lead and blocked on `blind` / `TopicAsk` / `result_recovery`.
//! - `schedule_task`, `list_scheduled_tasks`, `delete_scheduled_task`, `run_scheduled_task_now`
//!   with Topic/bound-project scoping, 0-project `new_thread` rejection, and cross-Topic isolation.
//! - Read-only `cgear_file_read` and `cgear_file_search` with path-jail, symlink, and
//!   `ServerInternalPaths` / `topic_cwd_root` guards.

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
            "cgear-topic-lead-relaxed-{}",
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
    std::fs::write(
        &script,
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "api" && "${2:-}" == "-X" && "$3" == "POST" && "$4" == "repos/acme/bound/issues" ]]; then
  cat >/dev/null
  echo '{"number":244,"title":"Relax lead tools","state":"open","html_url":"https://github.com/acme/bound/issues/244","user":{"login":"lead"},"labels":[{"name":"enhancement"}],"assignees":[],"body":"Initial body","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T01:00:00Z","closed_at":null,"comments":0}'
  exit 0
fi
if [[ "$1" == "api" && "${2:-}" == "-X" && "$3" == "PATCH" && "$4" == "repos/acme/bound/issues/244" ]]; then
  cat >/dev/null
  echo '{"number":244,"title":"Relax lead tools v2","state":"closed","html_url":"https://github.com/acme/bound/issues/244","user":{"login":"lead"},"labels":[{"name":"done"}],"assignees":[],"body":"Updated body","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T02:00:00Z","closed_at":"2026-12-30T02:00:00Z","comments":0}'
  exit 0
fi
if [[ "$1" == "api" && "${2:-}" == "-X" && "$3" == "POST" && "$4" == "repos/acme/bound/issues/244/comments" ]]; then
  cat >/dev/null
  echo '{"id":900,"user":{"login":"lead"},"body":"Coordinating","created_at":"2026-12-30T03:00:00Z","html_url":"https://github.com/acme/bound/issues/244#issuecomment-900"}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == "repos/acme/bound/issues/244" ]]; then
  echo '{"number":244,"title":"Relax lead tools","state":"open","html_url":"https://github.com/acme/bound/issues/244","user":{"login":"lead"},"labels":[{"name":"enhancement"}],"assignees":[],"body":"Initial body","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T01:00:00Z","closed_at":null,"comments":0}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == repos/acme/bound/issues/244/comments* ]]; then
  echo '[]'
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
"#,
    )
    .unwrap();
    let mut perms = std::fs::metadata(&script).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).unwrap();
    EnvGuard::set("CGEAR_GH_BIN", script.to_str().unwrap())
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

async fn mcp_call(app: &axum::Router, token: &str, name: &str, args: Value) -> (bool, Value) {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": name, "arguments": args }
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
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: Value = serde_json::from_slice(&bytes).unwrap_or(json!({}));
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

async fn prepare_token(state: &AppState, tid: &ThreadId, rid: &RunId) -> String {
    let env = state.mcp_registry.prepare_run(tid, rid).await.unwrap();
    env.env.get("CGEAR_MCP_BEARER_TOKEN").unwrap().clone()
}

#[tokio::test]
async fn topic_lead_relaxed_tools_issue_preview_scheduler_file_inspection_and_isolation() {
    let tmp = TestTempDir::new();
    let _gh_guard = install_fake_gh(tmp.path());

    let state_dir = tmp.path().join("state");
    let secrets_dir = state_dir.join("secrets");
    std::fs::create_dir_all(&secrets_dir).unwrap();
    let secret_file = secrets_dir.join("api.key");
    std::fs::write(&secret_file, "TOP_SECRET_VALUE").unwrap();
    let outside_file = tmp.path().join("outside.txt");
    std::fs::write(&outside_file, "OUTSIDE_SECRET").unwrap();

    let bound_root = tmp.path().join("bound-repo");
    init_repo(&bound_root, "acme/bound");
    std::fs::write(
        bound_root.join("src_sample.rs"),
        "line1\nline2 needle_alpha\nline3 中文内容\nline4\nline5\n",
    )
    .unwrap();
    std::os::unix::fs::symlink(&outside_file, bound_root.join("escape_link.txt")).unwrap();
    std::os::unix::fs::symlink(&secret_file, bound_root.join("internal_link.txt")).unwrap();
    git(&bound_root, &["add", "src_sample.rs"]);
    git(&bound_root, &["commit", "-m", "init"]);

    let unbound_root = tmp.path().join("unbound-repo");
    init_repo(&unbound_root, "acme/unbound");
    std::fs::write(unbound_root.join("hidden.txt"), "needle_alpha\n").unwrap();
    git(&unbound_root, &["add", "."]);
    git(&unbound_root, &["commit", "-m", "init"]);

    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let topic_cwd_root = tmp.path().join("topic-cwd");
    orch.set_topic_cwd_root(topic_cwd_root.clone());

    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    let mut state = AppState::new(orch.clone(), registry, "127.0.0.1:0".parse().unwrap());
    state.state_dir = Some(state_dir);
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

    // Bound Read-Only Topic Lead (project_id == None)
    let topic_id = TopicId::new("topic_bound");
    let lead_tid = ThreadId::new("thread_lead_bound");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "bound-relaxed".to_owned(),
            title: "Bound Relaxed".to_owned(),
            brief_md: "Verify relaxed lead tools".to_owned(),
            lead_thread_id: lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: true,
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

    // Two unbound (0-project) Topics to test 0-project scheduling & isolation.
    let unbound_topic_a = TopicId::new("topic_empty_a");
    let unbound_lead_a = ThreadId::new("thread_lead_empty_a");
    let unbound_topic_b = TopicId::new("topic_empty_b");
    let unbound_lead_b = ThreadId::new("thread_lead_empty_b");
    for (tid, lead, slug) in [
        (&unbound_topic_a, &unbound_lead_a, "empty-a"),
        (&unbound_topic_b, &unbound_lead_b, "empty-b"),
    ] {
        assert_eq!(
            orch.dispatch(OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id: tid.clone(),
                slug: slug.to_owned(),
                title: slug.to_owned(),
                brief_md: String::new(),
                lead_thread_id: lead.clone(),
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: test_model(),
                lead_mode: TopicLeadMode::ReadOnly,
                strict_enforcement: true,
                worker_runtime_ceiling: None,
                max_auto_turns_per_human_turn: Some(15),
                projects: vec![],
            })
            .await
            .unwrap()
            .status,
            CommandReceiptStatus::Accepted
        );
    }

    // Start active runs for Leads.
    let lead_run = RunId::new("run_lead_bound");
    let empty_a_run = RunId::new("run_empty_a");
    let empty_b_run = RunId::new("run_empty_b");
    for (tid, rid) in [
        (&lead_tid, &lead_run),
        (&unbound_lead_a, &empty_a_run),
        (&unbound_lead_b, &empty_b_run),
    ] {
        assert_eq!(
            orch.dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                run_id: rid.clone(),
                text: "Start".to_owned(),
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
            .unwrap()
            .status,
            CommandReceiptStatus::Accepted
        );
    }
    let lead_token = prepare_token(&state, &lead_tid, &lead_run).await;
    let empty_a_token = prepare_token(&state, &unbound_lead_a, &empty_a_run).await;
    let empty_b_token = prepare_token(&state, &unbound_lead_b, &empty_b_run).await;

    // 1. Issue create, update, comment, link, unlink from Topic Lead with project_id == None.
    let (is_err, created) = mcp_call(
        &app,
        &lead_token,
        "issue_create",
        json!({ "title": "Relax lead tools", "body": "Initial body", "labels": ["enhancement"] }),
    )
    .await;
    assert!(!is_err, "Lead issue_create failed: {created}");
    assert_eq!(created["number"], 244);
    assert_eq!(created["state"], "open");

    let (is_err, updated) = mcp_call(
        &app,
        &lead_token,
        "issue_update",
        json!({ "number": 244, "title": "Relax lead tools v2", "state": "closed", "labels": ["done"] }),
    )
    .await;
    assert!(!is_err, "Lead issue_update failed: {updated}");
    assert_eq!(updated["state"], "closed");
    assert_eq!(updated["title"], "Relax lead tools v2");

    let (is_err, commented) = mcp_call(
        &app,
        &lead_token,
        "issue_comment",
        json!({ "number": 244, "body": "Coordinating" }),
    )
    .await;
    assert!(!is_err, "Lead issue_comment failed: {commented}");

    let (is_err, linked) = mcp_call(&app, &lead_token, "link_issue", json!({ "number": 244 })).await;
    assert!(!is_err, "Lead link_issue failed: {linked}");
    let (is_err, unlinked) = mcp_call(&app, &lead_token, "unlink_issue", json!({ "number": 244 })).await;
    assert!(!is_err, "Lead unlink_issue failed: {unlinked}");

    // Unbound project / remote rejected.
    let (is_err, bad_proj) = mcp_call(
        &app,
        &lead_token,
        "issue_create",
        json!({ "projectId": unbound_proj, "title": "No" }),
    )
    .await;
    assert!(is_err, "Lead issue_create on unbound project must fail: {bad_proj}");
    let (is_err, bad_repo) = mcp_call(
        &app,
        &lead_token,
        "issue_update",
        json!({ "repository": "acme/unbound", "number": 1, "state": "closed" }),
    )
    .await;
    assert!(is_err, "Lead issue_update on unbound repo must fail: {bad_repo}");

    // 2. Preview tools allowed for Topic Lead.
    let (is_err, preview_status) = mcp_call(&app, &lead_token, "preview_status", json!({})).await;
    assert!(!is_err, "Lead preview_status failed: {preview_status}");
    for preview_tool in [
        "preview_status",
        "preview_open",
        "preview_navigate",
        "preview_snapshot",
        "preview_click",
        "preview_type",
        "preview_screenshot",
        "preview_console",
    ] {
        let (_, probe) = mcp_call(&app, &lead_token, preview_tool, json!({})).await;
        assert!(
            !probe.to_string().contains("tool_unavailable")
                && !probe.to_string().contains("is blocked for Topic Lead"),
            "Lead must have access to `{preview_tool}`: {probe}"
        );
    }

    // 3. Scheduler tools: bound Topic (reuse + new_thread) and 0-project Topics.
    let (is_err, bound_reuse) = mcp_call(
        &app,
        &lead_token,
        "schedule_task",
        json!({ "prompt": "Daily check", "cronExpression": "0 9 * * *" }),
    )
    .await;
    assert!(!is_err, "Bound Lead schedule_task(reuse) failed: {bound_reuse}");
    assert_eq!(bound_reuse["threadId"], lead_tid.as_str());
    let reuse_id = bound_reuse["id"].as_str().unwrap().to_owned();

    let (is_err, bound_new) = mcp_call(
        &app,
        &lead_token,
        "schedule_task",
        json!({
            "prompt": "Spawn worker",
            "cronExpression": "0 10 * * *",
            "threadStrategy": "new_thread"
        }),
    )
    .await;
    assert!(!is_err, "Bound Lead schedule_task(new_thread) failed: {bound_new}");
    assert_eq!(bound_new["projectId"], bound_proj.as_str());

    let (is_err, unbound_sched) = mcp_call(
        &app,
        &lead_token,
        "schedule_task",
        json!({ "projectId": unbound_proj, "prompt": "Nope", "cronExpression": "0 9 * * *" }),
    )
    .await;
    assert!(is_err, "Lead must not schedule on unbound project: {unbound_sched}");

    let (is_err, listed) = mcp_call(&app, &lead_token, "list_scheduled_tasks", json!({})).await;
    assert!(!is_err, "Bound Lead list_scheduled_tasks failed: {listed}");
    assert_eq!(listed["tasks"].as_array().unwrap().len(), 2);

    let (is_err, deleted) = mcp_call(
        &app,
        &lead_token,
        "delete_scheduled_task",
        json!({ "scheduledTaskId": reuse_id }),
    )
    .await;
    assert!(!is_err, "Bound Lead delete_scheduled_task failed: {deleted}");

    // 0-project Topic: reuse succeeds, new_thread fails cleanly, cross-Topic isolated.
    let (is_err, empty_a_reuse) = mcp_call(
        &app,
        &empty_a_token,
        "schedule_task",
        json!({ "prompt": "Reminder A", "cronExpression": "0 9 * * *" }),
    )
    .await;
    assert!(!is_err, "0-project Lead schedule_task(reuse) failed: {empty_a_reuse}");
    let task_a_id = empty_a_reuse["id"].as_str().unwrap().to_owned();

    let (is_err, empty_a_new) = mcp_call(
        &app,
        &empty_a_token,
        "schedule_task",
        json!({
            "prompt": "Impossible worker",
            "cronExpression": "0 9 * * *",
            "threadStrategy": "new_thread"
        }),
    )
    .await;
    assert!(
        is_err && empty_a_new.to_string().contains("no bound project"),
        "0-project Lead new_thread must be rejected cleanly: {empty_a_new}"
    );
    // Updating an existing 0-project reuse task to new_thread must also be rejected.
    let (is_err, empty_a_upd_new) = mcp_call(
        &app,
        &empty_a_token,
        "schedule_task",
        json!({
            "scheduledTaskId": task_a_id,
            "threadStrategy": "new_thread"
        }),
    )
    .await;
    assert!(
        is_err && empty_a_upd_new.to_string().contains("no bound project"),
        "0-project Lead update reuse -> new_thread must be rejected cleanly: {empty_a_upd_new}"
    );

    // Runtime ceiling: a Topic Lead with narrower worker_runtime_ceiling creates a new_thread
    // scheduled task capped at that ceiling (not server default FullAccess).
    let capped_topic = TopicId::new("topic_capped");
    let capped_lead = ThreadId::new("thread_lead_capped");
    let capped_run = RunId::new("run_lead_capped");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: capped_topic.clone(),
            slug: "capped".to_owned(),
            title: "Capped".to_owned(),
            brief_md: String::new(),
            lead_thread_id: capped_lead.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::ApprovalRequired),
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
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: capped_lead.clone(),
                run_id: capped_run.clone(),
                text: "Start".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: false,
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
    let capped_token = prepare_token(&state, &capped_lead, &capped_run).await;
    let (is_err, capped_task) = mcp_call(
        &app,
        &capped_token,
        "schedule_task",
        json!({
            "prompt": "Capped worker",
            "cronExpression": "0 11 * * *",
            "threadStrategy": "new_thread"
        }),
    )
    .await;
    assert!(!is_err, "Capped Lead schedule_task(new_thread) failed: {capped_task}");
    assert_eq!(
        capped_task["runtimeMode"], "approval-required",
        "scheduled new_thread task must be capped by topic worker_runtime_ceiling: {capped_task}"
    );
    let (is_err, capped_fire) = mcp_call(
        &app,
        &capped_token,
        "run_scheduled_task_now",
        json!({ "scheduledTaskId": capped_task["id"] }),
    )
    .await;
    assert!(!is_err, "Capped Lead run_scheduled_task_now failed: {capped_fire}");
    let spawned_tid = ThreadId::new(capped_fire["threadId"].as_str().unwrap());
    let spawned_shell = orch.get_thread_shell(&spawned_tid).unwrap().unwrap();
    assert_eq!(
        spawned_shell.runtime_mode,
        RuntimeMode::ApprovalRequired,
        "spawned scheduled thread must not exceed ceiling"
    );

    let (is_err, empty_b_list) = mcp_call(&app, &empty_b_token, "list_scheduled_tasks", json!({})).await;
    assert!(!is_err);
    assert!(
        !empty_b_list.to_string().contains(&task_a_id),
        "0-project Topic B must not see Topic A's task: {empty_b_list}"
    );
    let (is_err, empty_b_del) = mcp_call(
        &app,
        &empty_b_token,
        "delete_scheduled_task",
        json!({ "scheduledTaskId": task_a_id }),
    )
    .await;
    assert!(is_err, "0-project Topic B must not delete Topic A's task: {empty_b_del}");

    // 4. Read-only file inspection: slice, search content/paths, jail & internal guards.
    let (is_err, read_res) = mcp_call(
        &app,
        &lead_token,
        "cgear_file_read",
        json!({ "path": "src_sample.rs", "startLine": 2, "maxLines": 2 }),
    )
    .await;
    assert!(!is_err, "Lead cgear_file_read failed: {read_res}");
    assert_eq!(read_res["totalLines"], 5);
    assert_eq!(read_res["truncated"], true);
    assert_eq!(read_res["content"], "line2 needle_alpha\nline3 中文内容");

    let (is_err, search_content) = mcp_call(
        &app,
        &lead_token,
        "cgear_file_search",
        json!({ "query": "needle_alpha", "mode": "content" }),
    )
    .await;
    assert!(!is_err, "Lead cgear_file_search(content) failed: {search_content}");
    assert!(search_content["matches"].as_array().unwrap().len() >= 1);

    let (is_err, search_paths) = mcp_call(
        &app,
        &lead_token,
        "cgear_file_search",
        json!({ "query": "sample", "mode": "paths" }),
    )
    .await;
    assert!(!is_err, "Lead cgear_file_search(paths) failed: {search_paths}");
    assert_eq!(search_paths["matches"][0]["path"], "src_sample.rs");

    for (label, args) in [
        ("absolute path", json!({ "path": "/etc/passwd" })),
        ("traversal", json!({ "path": "../outside.txt" })),
        ("escape symlink", json!({ "path": "escape_link.txt" })),
        ("internal symlink", json!({ "path": "internal_link.txt" })),
        ("unbound project", json!({ "projectId": unbound_proj, "path": "hidden.txt" })),
    ] {
        let (is_err, res) = mcp_call(&app, &lead_token, "cgear_file_read", args).await;
        assert!(is_err, "cgear_file_read must reject {label}: {res}");
    }
    let (is_err, empty_read) = mcp_call(
        &app,
        &empty_a_token,
        "cgear_file_read",
        json!({ "path": "src_sample.rs" }),
    )
    .await;
    assert!(is_err, "0-project Lead cgear_file_read must fail: {empty_read}");

    // 5. Isolation: blind Worker, TopicAsk, and result_recovery stay strictly locked down.
    let worker_tid = ThreadId::new("thread_worker_blind");
    let worker_run = RunId::new("run_worker_blind");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::new("task_blind_1"),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: worker_run.clone(),
            title: "Blind check".to_owned(),
            task: "Check".to_owned(),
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
    let blind_token = prepare_token(&state, &worker_tid, &worker_run).await;

    let restricted_tools = [
        "issue_create",
        "issue_update",
        "preview_status",
        "preview_open",
        "schedule_task",
        "list_scheduled_tasks",
        "delete_scheduled_task",
        "run_scheduled_task_now",
        "cgear_file_read",
        "cgear_file_search",
    ];
    for tool in restricted_tools {
        let (is_err, res) = mcp_call(&app, &blind_token, tool, json!({})).await;
        assert!(is_err, "Blind worker must be denied `{tool}`: {res}");
    }

    // Mark TopicAsk run on unbound_lead_b and result_recovery on unbound_lead_a using real
    // TurnItem::UserMessage notifications so `is_topic_ask_run` / `is_result_recovery_run` trigger.
    {
        use cgear_contracts::{DelegatedNotification, IsoDateTime, TopicAskId, TurnItem, TurnItemId};
        use cgear_core::projection::ProjectionStore;

        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "DELETE FROM turn_items WHERE run_id IN (?1, ?2)",
                [empty_b_run.as_str(), empty_a_run.as_str()],
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: unbound_lead_b.clone(),
                    run_id: Some(empty_b_run.clone()),
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Server,
                    sender_thread_id: Some(unbound_lead_a.clone()),
                    notification: Some(DelegatedNotification::TopicAsk {
                        ask_id: TopicAskId::new("ask_1"),
                        source_topic_id: unbound_topic_a.clone(),
                        source_topic_title: "empty-a".to_owned(),
                        asked_at: IsoDateTime::now(),
                    }),
                    text: "Cross-topic ask".to_owned(),
                    attachments: Vec::new(),
                    created_at: IsoDateTime::now(),
                },
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: unbound_lead_a.clone(),
                    run_id: Some(empty_a_run.clone()),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    sender_thread_id: None,
                    notification: Some(DelegatedNotification::ResultRecovery {
                        results: Vec::new(),
                    }),
                    text: "Re-summarize".to_owned(),
                    attachments: Vec::new(),
                    created_at: IsoDateTime::now(),
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    for tool in restricted_tools {
        let (is_err, res) = mcp_call(&app, &empty_b_token, tool, json!({})).await;
        assert!(is_err, "TopicAsk run must be denied `{tool}`: {res}");
        let (is_err, res) = mcp_call(&app, &empty_a_token, tool, json!({})).await;
        assert!(is_err, "result_recovery run must be denied `{tool}`: {res}");
    }
    let _ = topic_cwd_root;
}
