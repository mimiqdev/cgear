use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use cgear_contracts::{
    Actor, CommandId, CreationSource, EnvironmentDescriptor, EnvironmentId,
    ExternalAgentProvider, ImportAgentSessionsResponse, InteractionMode, ModelSelection,
    OrchestrationCommand, PairingExchangeRequest, ProjectId, ProviderInstanceId, RunId,
    RuntimeMode, ScanAgentSessionsResponse, ThreadDetail, ThreadId, TurnItem, WorkspaceMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::agent_sessions::{ScanRoots, import_agent_sessions, scan_agent_sessions};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use cgear_server::mcp::EAGER_TOOL_NAMES;
use cgear_server::{AppState, McpRunScope, OrchestratorMcpService, build_router};
use serde_json::json;
use tower::ServiceExt;
use uuid::Uuid;

struct TestDir(PathBuf);

impl TestDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp test dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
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

struct TestHarness {
    _temp: TestDir,
    state: AppState,
    token: String,
    project_id: ProjectId,
    project_dir: PathBuf,
    caller_thread_id: ThreadId,
    codex_dir: PathBuf,
    claude_dir: PathBuf,
    agy_dir: PathBuf,
}

impl TestHarness {
    async fn new() -> Self {
        let temp = TestDir::new("cgear-agent-sessions");
        let project_dir = temp.path().join("workspace-app");
        let codex_dir = temp.path().join("codex-sessions");
        let claude_dir = temp.path().join("claude-projects");
        let agy_dir = temp.path().join("agy-brain");
        fs::create_dir_all(&project_dir).expect("project dir");
        fs::create_dir_all(&codex_dir).expect("codex dir");
        fs::create_dir_all(&claude_dir).expect("claude dir");
        fs::create_dir_all(&agy_dir).expect("agy dir");

        let db = Database::open_in_memory().expect("open db");
        let orchestrator = Orchestrator::new(
            db,
            OrchestratorConfig {
                host_max_runtime_mode: RuntimeMode::FullAccess,
                display_name: "agent-sessions-test".to_owned(),
                ..Default::default()
            },
        );
        let registry = make_registry();
        let state = AppState::new_with_worktrees_root(
            orchestrator,
            registry,
            "127.0.0.1:0".parse().unwrap(),
            temp.path().join("worktrees"),
        );

        let token = {
            let mut db = state.orchestrator.db().lock().unwrap();
            let invite = create_invite(
                &mut db,
                Some("test".to_owned()),
                default_scopes(),
                RuntimeMode::FullAccess,
                300,
            )
            .expect("invite");
            let env_desc = EnvironmentDescriptor {
                environment_id: EnvironmentId::new("env-test"),
                name: "agent-sessions-test".to_owned(),
                version: "0.1.0".to_owned(),
                protocol_version: cgear_contracts::PROTOCOL_VERSION,
                listen_addr: "127.0.0.1:0".to_owned(),
                requires_pairing: true,
                server_public_key: None,
                providers: Vec::new(),
            };
            exchange_invite(
                &mut db,
                &PairingExchangeRequest {
                    code: invite.code,
                    device_label: "test-client".to_owned(),
                    device_os: None,
                    device_type: None,
                },
                env_desc,
            )
            .expect("exchange")
            .access_token
        };

        let project_id = ProjectId::generate();
        state
            .orchestrator
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title: "Workspace App".to_owned(),
                workspace_root: project_dir.to_string_lossy().into_owned(),
                default_model_selection: None,
            })
            .await
            .expect("create project");

        let caller_thread_id = ThreadId::generate();
        state
            .orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: caller_thread_id.clone(),
                project_id: Some(project_id.clone()),
                title: "Caller".to_owned(),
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
            .expect("create caller thread");

        Self {
            _temp: temp,
            state,
            token,
            project_id,
            project_dir,
            caller_thread_id,
            codex_dir,
            claude_dir,
            agy_dir,
        }
    }

    fn roots(&self) -> ScanRoots {
        ScanRoots {
            codex: vec![self.codex_dir.clone()],
            claude: vec![self.claude_dir.clone()],
            antigravity: vec![self.agy_dir.clone()],
        }
    }

    fn write_codex_fixture(&self, rel: &str, cwd: &Path) -> PathBuf {
        let path = self.codex_dir.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let cwd_str = cwd.to_string_lossy();
        let lines = [
            json!({
                "type": "session_meta",
                "timestamp": "2026-12-25T05:00:00Z",
                "payload": { "id": "codex-session-001", "cwd": cwd_str }
            }),
            json!({
                "type": "response_item",
                "timestamp": "2026-12-25T05:00:01Z",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": "<environment_context>ignore me</environment_context>" }]
                }
            }),
            json!({
                "type": "response_item",
                "timestamp": "2026-12-25T05:00:02Z",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": "Fix the Codex import parser" }]
                }
            }),
            json!({
                "type": "response_item",
                "timestamp": "2026-12-25T05:00:05Z",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{ "type": "output_text", "text": "I parsed session_meta and response_item cleanly." }]
                }
            }),
        ];
        let mut body = lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
        body.push_str("\n{not valid json\n");
        fs::write(&path, body).unwrap();
        path
    }

    fn write_claude_fixture(&self, rel: &str, cwd: &Path) -> PathBuf {
        let path = self.claude_dir.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let cwd_str = cwd.to_string_lossy();
        let lines = [
            json!({
                "type": "summary",
                "summary": "Debug websocket reconnect loop",
                "sessionId": "claude-session-002",
                "cwd": cwd_str,
                "timestamp": "2026-12-25T06:00:00Z"
            }),
            json!({
                "type": "user",
                "sessionId": "claude-session-002",
                "cwd": cwd_str,
                "timestamp": "2026-12-25T06:00:01Z",
                "isMeta": true,
                "message": { "role": "user", "content": "meta should skip" }
            }),
            json!({
                "type": "user",
                "sessionId": "claude-session-002",
                "cwd": cwd_str,
                "timestamp": "2026-12-25T06:00:02Z",
                "message": { "role": "user", "content": "Why does the WS reconnect twice?" }
            }),
            json!({
                "type": "assistant",
                "sessionId": "claude-session-002",
                "cwd": cwd_str,
                "timestamp": "2026-12-25T06:00:10Z",
                "message": { "role": "assistant", "content": [{ "type": "text", "text": "Because the backoff timer was not cleared on close." }] }
            }),
        ];
        let body = lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
        fs::write(&path, body).unwrap();
        path
    }

    fn write_antigravity_fixture(&self, conversation_id: &str, cwd: &Path) -> PathBuf {
        let path = self
            .agy_dir
            .join(conversation_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let lines = [
            json!({
                "role": "user",
                "conversation_id": conversation_id,
                "cwd": cwd.to_string_lossy(),
                "timestamp": "2026-12-25T07:00:00Z",
                "text": "<USER_REQUEST>Build ImportSessionsDialog</USER_REQUEST>"
            }),
            json!({
                "role": "assistant",
                "conversation_id": conversation_id,
                "timestamp": "2026-12-25T07:00:08Z",
                "text": "Added ImportSessionsDialog using native nsh-shadcn components."
            }),
        ];
        let body = lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
        fs::write(&path, body).unwrap();
        path
    }
}

#[tokio::test]
async fn scan_import_dedupe_and_get_thread_detail() {
    let harness = TestHarness::new().await;
    let codex_path = harness.write_codex_fixture("2026/12/25/rollout-codex.jsonl", &harness.project_dir);
    let claude_path = harness.write_claude_fixture("workspace-app/claude.jsonl", &harness.project_dir);
    let _agy_path = harness.write_antigravity_fixture("agy-conv-003", &harness.project_dir);

    let roots = harness.roots();
    let scan = scan_agent_sessions(&harness.state, &roots, None, None, Some(200)).expect("scan");
    assert_eq!(scan.sessions.len(), 3, "expected 3 sessions: {scan:?}");
    // Sorted newest-first: agy (07:00) -> claude (06:00) -> codex (05:00).
    assert_eq!(scan.sessions[0].provider, ExternalAgentProvider::Antigravity);
    assert_eq!(scan.sessions[0].title, "Build ImportSessionsDialog");
    assert_eq!(scan.sessions[1].provider, ExternalAgentProvider::Claude);
    assert_eq!(scan.sessions[1].title, "Debug websocket reconnect loop");
    assert_eq!(scan.sessions[2].provider, ExternalAgentProvider::Codex);
    assert_eq!(scan.sessions[2].title, "Fix the Codex import parser");
    assert!(scan.sessions.iter().all(|s| !s.already_imported));
    assert!(scan.sessions.iter().all(|s| s.message_count == 2));

    // Import Codex & Claude sessions (and verify path traversal outside scan roots is skipped).
    let import_res = import_agent_sessions(
        &harness.state,
        &roots,
        cgear_contracts::ImportAgentSessionsRequest {
            sessions: vec![
                cgear_contracts::ImportAgentSessionTarget {
                    provider: Some(ExternalAgentProvider::Codex),
                    session_id: Some("codex-session-001".to_owned()),
                    source_path: Some(codex_path.to_string_lossy().into_owned()),
                    project_id: None,
                },
                cgear_contracts::ImportAgentSessionTarget {
                    provider: Some(ExternalAgentProvider::Claude),
                    session_id: Some("claude-session-002".to_owned()),
                    source_path: Some(claude_path.to_string_lossy().into_owned()),
                    project_id: Some(harness.project_id.clone()),
                },
                cgear_contracts::ImportAgentSessionTarget {
                    provider: Some(ExternalAgentProvider::Codex),
                    session_id: Some("evil".to_owned()),
                    source_path: Some("/etc/passwd".to_owned()),
                    project_id: None,
                },
            ],
        },
        RuntimeMode::FullAccess,
        CreationSource::Client,
    )
    .await
    .expect("import");

    assert_eq!(import_res.imported.len(), 2, "{import_res:?}");
    assert_eq!(import_res.skipped.len(), 1, "{import_res:?}");
    assert_eq!(import_res.skipped[0].reason, "invalid_source_path");

    // Verify GET /api/threads/{id} returns imported user/assistant turns cleanly.
    let imported_codex = &import_res.imported[0];
    assert_eq!(imported_codex.project_id, harness.project_id);
    let app = build_router(harness.state.clone());
    let resp = app
        .oneshot(
            Request::builder()
                .uri(format!("/api/threads/{}", imported_codex.thread_id))
                .header("Authorization", format!("Bearer {}", harness.token))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .expect("GET thread detail");
    assert_eq!(resp.status(), StatusCode::OK);
    let body = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let detail: ThreadDetail = serde_json::from_slice(&body).expect("ThreadDetail json");
    assert_eq!(detail.items.len(), 2);
    assert!(detail.import_source.is_some());
    match &detail.items[0] {
        TurnItem::UserMessage {
            created_by, text, ..
        } => {
            assert_eq!(*created_by, Actor::User);
            assert_eq!(text, "Fix the Codex import parser");
        }
        other => panic!("expected UserMessage, got {other:?}"),
    }
    match &detail.items[1] {
        TurnItem::AssistantMessage { text, streaming, .. } => {
            assert!(!streaming);
            assert!(text.contains("response_item"));
        }
        other => panic!("expected AssistantMessage, got {other:?}"),
    }

    // Re-scanning marks both imported sessions as already_imported = true.
    let rescan = scan_agent_sessions(&harness.state, &roots, None, None, Some(200)).expect("rescan");
    let by_id: std::collections::HashMap<_, _> = rescan
        .sessions
        .iter()
        .map(|s| (s.session_id.as_str(), s.already_imported))
        .collect();
    assert_eq!(by_id.get("codex-session-001"), Some(&true));
    assert_eq!(by_id.get("claude-session-002"), Some(&true));
    assert_eq!(by_id.get("agy-conv-003"), Some(&false));

    // Re-importing the same session returns skipped with reason already_imported.
    let dup = import_agent_sessions(
        &harness.state,
        &roots,
        cgear_contracts::ImportAgentSessionsRequest {
            sessions: vec![cgear_contracts::ImportAgentSessionTarget {
                provider: Some(ExternalAgentProvider::Codex),
                session_id: Some("codex-session-001".to_owned()),
                source_path: None,
                project_id: None,
            }],
        },
        RuntimeMode::FullAccess,
        CreationSource::Client,
    )
    .await
    .expect("dup import");
    assert!(dup.imported.is_empty());
    assert_eq!(dup.skipped.len(), 1);
    assert_eq!(dup.skipped[0].reason, "already_imported");
}

#[tokio::test]
async fn http_endpoints_and_mcp_tool_import_external_session() {
    assert_eq!(EAGER_TOOL_NAMES.len(), 5, "eager MCP tool count must stay at 5");
    assert!(!EAGER_TOOL_NAMES.contains(&"cgear_thread_import"));

    let harness = TestHarness::new().await;
    let codex_path = harness.write_codex_fixture("codex-http.jsonl", &harness.project_dir);

    // SAFETY: test-only env override scoped to this single test binary (--test-threads=1).
    unsafe {
        std::env::set_var("CGEAR_CODEX_SESSIONS_DIR", &harness.codex_dir);
        std::env::set_var("CGEAR_CLAUDE_PROJECTS_DIR", &harness.claude_dir);
        std::env::set_var("CGEAR_ANTIGRAVITY_BRAIN_DIR", &harness.agy_dir);
    }

    let app = build_router(harness.state.clone());

    // GET /api/agent-sessions/scan
    let scan_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/agent-sessions/scan?provider=codex")
                .header("Authorization", format!("Bearer {}", harness.token))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .expect("scan http");
    assert_eq!(scan_resp.status(), StatusCode::OK);
    let scan_body = to_bytes(scan_resp.into_body(), 1024 * 1024).await.unwrap();
    let scan_json: ScanAgentSessionsResponse = serde_json::from_slice(&scan_body).unwrap();
    assert_eq!(scan_json.sessions.len(), 1);
    assert_eq!(scan_json.sessions[0].session_id, "codex-session-001");

    // POST /api/agent-sessions/import
    let import_resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/agent-sessions/import")
                .header("Authorization", format!("Bearer {}", harness.token))
                .header("Content-Type", "application/json")
                .body(Body::from(
                    json!({
                        "sessions": [{
                            "provider": "codex",
                            "sessionId": "codex-session-001",
                            "sourcePath": codex_path.to_string_lossy()
                        }]
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .expect("import http");
    assert_eq!(import_resp.status(), StatusCode::OK);
    let import_body = to_bytes(import_resp.into_body(), 1024 * 1024).await.unwrap();
    let import_json: ImportAgentSessionsResponse = serde_json::from_slice(&import_body).unwrap();
    assert_eq!(import_json.imported.len(), 1);
    assert_eq!(import_json.imported[0].project_id, harness.project_id);

    // Test deferred MCP tool cgear_thread_import with a Claude fixture.
    harness.write_claude_fixture("ws/claude-mcp.jsonl", &harness.project_dir);
    let scope = McpRunScope {
        parent_thread_id: harness.caller_thread_id.clone(),
        parent_run_id: RunId::generate(),
            session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let mcp = OrchestratorMcpService::new(
        harness.state.orchestrator.clone(),
        harness.state.registry.clone(),
        scope,
    );
    let mcp_res = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_thread_import",
                "arguments": {
                    "provider": "claude",
                    "sessionId": "claude-session-002"
                }
            }),
        )
        .await
        .expect("mcp cgear_thread_import");
    assert_eq!(mcp_res["created"], true, "{mcp_res}");
    assert_eq!(mcp_res["skipped"], false);
    assert_eq!(mcp_res["messageCount"], 2);

    // Second MCP call deduplicates cleanly.
    let mcp_dup = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_thread_import",
                "arguments": {
                    "provider": "claude",
                    "sessionId": "claude-session-002"
                }
            }),
        )
        .await
        .expect("mcp dup import");
    assert_eq!(mcp_dup["created"], false, "{mcp_dup}");
    assert_eq!(mcp_dup["skipped"], true);
    assert_eq!(mcp_dup["reason"], "already_imported");

    unsafe {
        std::env::remove_var("CGEAR_CODEX_SESSIONS_DIR");
        std::env::remove_var("CGEAR_CLAUDE_PROJECTS_DIR");
        std::env::remove_var("CGEAR_ANTIGRAVITY_BRAIN_DIR");
    }
}
