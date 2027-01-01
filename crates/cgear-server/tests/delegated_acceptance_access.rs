//! Who can record acceptance for a delegated result: the Lead through `cgear_task_accept`,
//! the user through the client command, and nobody by claiming another actor over HTTP.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, DelegatedAcceptancePolicy,
    DelegatedAcceptanceState, DelegatedAcceptor, DelegatedTaskId, DelegatedWakePolicy,
    EnvironmentDescriptor, EnvironmentId, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationCommand, PairingExchangeRequest, ProjectId, ProviderEvent, ProviderInstanceId,
    RunId, RuntimeMode, ThreadId, WorkspaceMode,
};
use cgear_core::acceptance::EvidenceLookup;
use cgear_core::{Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_provider_pi::{CGEAR_MCP_BEARER_TOKEN_ENV, PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

static DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let seq = DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir()
            .join(format!("cgear-acceptance-access-{}-{seq}", std::process::id()));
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

async fn http_post_json(
    addr: std::net::SocketAddr,
    path: &str,
    bearer: &str,
    body: &Value,
) -> (u16, Value) {
    let payload = serde_json::to_vec(body).expect("serialize body");
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {bearer}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(head.as_bytes()).await.expect("write head");
    stream.write_all(&payload).await.expect("write body");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("read response");
    let text = String::from_utf8_lossy(&raw).to_string();
    let (head, body) = text.split_once("\r\n\r\n").expect("http separator");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .expect("status code");
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

#[tokio::test]
async fn acceptance_is_recorded_only_by_the_policy_acceptor() {
    let dir = TempDir::new();
    let orchestrator = Orchestrator::new(
        Database::open(dir.path().join("cgear.db")).expect("open db"),
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "acceptance-access".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(PiProviderAdapter::new(
            PiAdapterConfig::new(ProviderInstanceId::new("pi")).with_binary_path("/bin/false".to_owned()),
        )),
        "Pi",
        true,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let state = AppState::new_with_worktrees_root(orchestrator.clone(), registry, addr, dir.path().join("wt"))
        .with_data_dir(dir.path().to_path_buf());

    let project_id = ProjectId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Acceptance".to_owned(),
            workspace_root: dir.path().to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .expect("project");
    let lead = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            project_id: Some(project_id),
            title: "Lead".to_owned(),
            model_selection: model_selection(),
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
        .expect("lead thread");
    let lead_run = RunId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            run_id: lead_run.clone(),
            text: "delegate".to_owned(),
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
        .expect("lead run");

    // One finished, verified result per acceptor.
    let mut tasks = Vec::new();
    for acceptor in [DelegatedAcceptor::Lead, DelegatedAcceptor::User] {
        let (task_id, child, run) = (DelegatedTaskId::generate(), ThreadId::generate(), RunId::generate());
        orchestrator
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: task_id.clone(),
                parent_thread_id: lead.clone(),
                parent_run_id: lead_run.clone(),
                child_thread_id: child.clone(),
                child_run_id: run.clone(),
                title: "Report".to_owned(),
                task: "write the report".to_owned(),
                role: None,
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: None,
                workspace_backend: None,
                wake_policy: DelegatedWakePolicy::Silent,
                target_project_id: None,
                target_thread_id: None,
                context_policy: None,
                acceptance: Some(Box::new(DelegatedAcceptancePolicy { acceptor, ..Default::default() })),
                reviews_task_id: None,
                preset: None,
                from_snapshot: None,
            })
            .await
            .expect("delegate");
        orchestrator
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: child.clone(),
                run_id: run.clone(),
                output: json!({ "evidence": {} }),
            })
            .await
            .expect("submit");
        orchestrator
            .ingest_provider_event(ProviderEvent::TurnSettled {
                thread_id: child,
                run_id: run.clone(),
                native_turn_id: None,
                summary: Some("done".to_owned()),
                usage: None,
                completed_at: IsoDateTime::now(),
            })
            .await
            .expect("settle");
        orchestrator
            .record_delegated_evidence(
                &run,
                EvidenceLookup::Checked { revision: "tree_1".to_owned(), paths: vec![], commits: vec![] },
            )
            .await
            .expect("evidence");
        tasks.push((task_id, run));
    }
    let [(lead_task, lead_task_run), (user_task, user_task_run)] = tasks.try_into().unwrap();

    let mcp_env = state.mcp_registry.prepare_run(&lead, &lead_run).await.expect("mcp token");
    let mcp_token = mcp_env
        .env
        .iter()
        .find(|(k, _)| k.as_str() == CGEAR_MCP_BEARER_TOKEN_ENV)
        .map(|(_, v)| v.clone())
        .expect("mcp token env");
    let operate_token = {
        let mut db = state.orchestrator.db().lock().expect("db lock");
        let invite = create_invite(
            &mut db,
            Some("operate".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            RuntimeMode::FullAccess,
            300,
        )
        .expect("invite");
        exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: "client".to_owned(),
                device_os: None,
                device_type: None,
            },
            EnvironmentDescriptor {
                environment_id: EnvironmentId::new("env-acceptance"),
                name: "acceptance".to_owned(),
                version: env!("CARGO_PKG_VERSION").to_owned(),
                protocol_version: cgear_contracts::PROTOCOL_VERSION.to_owned(),
                listen_addr: addr.to_string(),
                requires_pairing: true,
                server_public_key: None,
                providers: vec![],
            },
        )
        .expect("session")
        .access_token
    };
    let server_state = state.clone();
    let server = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });

    let accept_via_mcp = |task: &DelegatedTaskId, run: &RunId| {
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "tool_call", "arguments": { "name": "cgear_task_accept", "arguments": {
                "taskId": task, "childRunId": run, "revision": "tree_1", "decision": "accepted"
            }}}
        })
    };
    let user_command = |task: &DelegatedTaskId, run: &RunId, actor: &str, actor_thread: Option<&ThreadId>| {
        let mut cmd = json!({
            "type": "delegatedTaskRecordAcceptance", "commandId": CommandId::generate(),
            "taskId": task, "childRunId": run, "revision": "tree_1",
            "state": "accepted", "actor": actor
        });
        if let Some(thread) = actor_thread {
            cmd["actorThreadId"] = json!(thread);
        }
        cmd
    };

    // A client cannot pose as the Lead, with or without the Lead's thread id.
    for forged in [
        user_command(&lead_task, &lead_task_run, "lead", Some(&lead)),
        user_command(&lead_task, &lead_task_run, "reviewer", None),
        user_command(&user_task, &user_task_run, "user", Some(&lead)),
    ] {
        let (status, _) = http_post_json(addr, "/api/rpc/dispatch", &operate_token, &forged).await;
        assert_eq!(status, 403, "{forged}");
    }
    // The user's own decision on a Lead-owned task is refused by policy.
    let (_, receipt) = http_post_json(
        addr,
        "/api/rpc/dispatch",
        &operate_token,
        &user_command(&lead_task, &lead_task_run, "user", None),
    )
    .await;
    assert_eq!(receipt["status"], "rejected", "{receipt}");

    // The Lead cannot accept the user's task, but can accept its own.
    let (_, refused) = http_post_json(addr, "/mcp", &mcp_token, &accept_via_mcp(&user_task, &user_task_run)).await;
    assert_eq!(refused["result"]["isError"], true, "{refused}");
    let (_, ok) = http_post_json(addr, "/mcp", &mcp_token, &accept_via_mcp(&lead_task, &lead_task_run)).await;
    assert_ne!(ok["result"]["isError"], true, "{ok}");

    let (_, user_ok) = http_post_json(
        addr,
        "/api/rpc/dispatch",
        &operate_token,
        &user_command(&user_task, &user_task_run, "user", None),
    )
    .await;
    assert_eq!(user_ok["status"], "accepted", "{user_ok}");

    for (task, actor) in [(&lead_task, DelegatedAcceptor::Lead), (&user_task, DelegatedAcceptor::User)] {
        let acceptance = orchestrator.get_delegated_task(task).unwrap().unwrap().acceptance.unwrap();
        assert_eq!(acceptance.state, DelegatedAcceptanceState::Accepted);
        assert_eq!(acceptance.decision.unwrap().actor, actor);
    }

    // Rework via MCP `delegate_task` with top-level `reworkOfTaskId` (no `acceptance` object)
    // inherits the prior task's acceptance policy and rework cap, and refuses once exhausted.
    let (capped_task, capped_child, capped_run) =
        (DelegatedTaskId::generate(), ThreadId::generate(), RunId::generate());
    orchestrator
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: capped_task.clone(),
            parent_thread_id: lead.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: capped_child.clone(),
            child_run_id: capped_run.clone(),
            title: "Capped report".to_owned(),
            task: "write report.md".to_owned(),
            role: None,
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::Silent,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            acceptance: Some(Box::new(DelegatedAcceptancePolicy {
                required_artifacts: vec!["report.md".to_owned()],
                max_rework_attempts: Some(0),
                acceptor: DelegatedAcceptor::Lead,
                ..Default::default()
            })),
            reviews_task_id: None,
            preset: None,
            from_snapshot: None,
        })
        .await
        .expect("delegate capped");
    orchestrator
        .dispatch(OrchestrationCommand::RunSubmitOutput {
            command_id: CommandId::generate(),
            thread_id: capped_child.clone(),
            run_id: capped_run.clone(),
            output: json!({ "evidence": {} }),
        })
        .await
        .expect("submit capped");
    orchestrator
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: capped_child,
            run_id: capped_run.clone(),
            native_turn_id: None,
            summary: Some("done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .expect("settle capped");
    orchestrator
        .record_delegated_evidence(
            &capped_run,
            EvidenceLookup::Checked {
                revision: "tree_cap".to_owned(),
                paths: vec![false],
                commits: vec![],
            },
        )
        .await
        .expect("evidence capped");
    let (_, rework_refused) = http_post_json(
        addr,
        "/mcp",
        &mcp_token,
        &json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": "tool_call", "arguments": { "name": "delegate_task", "arguments": {
                "task": "retry report",
                "reworkOfTaskId": capped_task
            }}}
        }),
    )
    .await;
    assert_eq!(rework_refused["result"]["isError"], true, "{rework_refused}");
    let refused_text = rework_refused["result"].to_string();
    assert!(refused_text.contains("Rework budget exhausted"), "{refused_text}");
    let (_, lead_escalation_refused) = http_post_json(
        addr,
        "/mcp",
        &mcp_token,
        &json!({
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": { "name": "tool_call", "arguments": { "name": "cgear_task_accept", "arguments": {
                "taskId": capped_task, "childRunId": capped_run, "revision": "tree_cap", "decision": "blocked"
            }}}
        }),
    )
    .await;
    assert_eq!(lead_escalation_refused["result"]["isError"], true, "{lead_escalation_refused}");
    // User records the escalation decision; Lead must still be unable to overwrite it afterwards.
    let mut user_escalation = user_command(&capped_task, &capped_run, "user", None);
    user_escalation["revision"] = json!("tree_cap");
    user_escalation["state"] = json!("blocked");
    let (_, user_escalation_ok) =
        http_post_json(addr, "/api/rpc/dispatch", &operate_token, &user_escalation).await;
    assert_eq!(user_escalation_ok["status"], "accepted", "{user_escalation_ok}");
    let (_, lead_overwrite_refused) = http_post_json(
        addr,
        "/mcp",
        &mcp_token,
        &json!({
            "jsonrpc": "2.0", "id": 4, "method": "tools/call",
            "params": { "name": "tool_call", "arguments": { "name": "cgear_task_accept", "arguments": {
                "taskId": capped_task, "childRunId": capped_run, "revision": "tree_cap", "decision": "changes_requested"
            }}}
        }),
    )
    .await;
    assert_eq!(lead_overwrite_refused["result"]["isError"], true, "{lead_overwrite_refused}");
    server.abort();
}

#[tokio::test]
async fn mcp_top_level_rework_preserves_original_request_provenance() {
    let dir = TempDir::new();
    let orchestrator = Orchestrator::new(
        Database::open(dir.path().join("cgear.db")).expect("open db"),
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "acceptance-provenance".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(PiProviderAdapter::new(
            PiAdapterConfig::new(ProviderInstanceId::new("pi"))
                .with_binary_path("/bin/false".to_owned()),
        )),
        "Pi",
        true,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        dir.path().join("wt"),
    )
    .with_data_dir(dir.path().to_path_buf());

    let project_id = ProjectId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Provenance".to_owned(),
            workspace_root: dir.path().to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .expect("project");

    let topic_id = cgear_contracts::TopicId::generate();
    let lead = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id,
            slug: "provenance-topic".to_owned(),
            title: "Provenance".to_owned(),
            brief_md: String::new(),
            lead_thread_id: lead.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model_selection(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: Some(3),
            projects: vec![cgear_contracts::TopicProjectLinkInput {
                project_id,
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .expect("topic");

    // Turn 1: user message with a labeled requirement.
    let lead_run_1 = RunId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            run_id: lead_run_1.clone(),
            text: "Fix importer.\n\nDone: keep output deterministic".to_owned(),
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
        .expect("turn 1");

    let grant_run = |run_id: &RunId| {
        let mut db = orchestrator.db().lock().unwrap();
        let mut run = cgear_core::ProjectionStore::get_run(db.connection(), run_id)
            .unwrap()
            .unwrap();
        run.delegation_grant = Some(cgear_contracts::DelegationGrant {
            runtime_ceiling: RuntimeMode::FullAccess,
            granted_by_session_id: None,
            peer_ceiling: None,
            topic_revision: Some(1),
        });
        db.transaction(|tx| cgear_core::ProjectionStore::upsert_run(tx, &run))
            .unwrap();
    };
    grant_run(&lead_run_1);

    let (task_1, child_1, run_1) = (
        DelegatedTaskId::generate(),
        ThreadId::generate(),
        RunId::generate(),
    );
    let receipt = orchestrator
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_1.clone(),
            parent_thread_id: lead.clone(),
            parent_run_id: lead_run_1.clone(),
            child_thread_id: child_1.clone(),
            child_run_id: run_1.clone(),
            title: "Fix importer".to_owned(),
            task: "fix importer".to_owned(),
            role: None,
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::Silent,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            acceptance: Some(Box::new(DelegatedAcceptancePolicy {
                from_request: vec![cgear_contracts::DelegatedRequestCriterion {
                    quote: "keep output deterministic".to_owned(),
                    source: None,
                }],
                acceptor: DelegatedAcceptor::Lead,
                ..Default::default()
            })),
            reviews_task_id: None,
            preset: None,
            from_snapshot: None,
        })
        .await
        .expect("delegate task 1");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let orig_from_request = orchestrator
        .get_delegated_task(&task_1)
        .unwrap()
        .unwrap()
        .acceptance
        .unwrap()
        .policy
        .from_request;
    assert_eq!(orig_from_request.len(), 1);
    assert!(orig_from_request[0].source.is_some());

    // Finish task 1 and record its verification evidence so the rework chain can advance.
    orchestrator
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: child_1,
            run_id: run_1.clone(),
            native_turn_id: None,
            summary: Some("done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .expect("settle task 1");
    orchestrator
        .record_delegated_evidence(
            &run_1,
            EvidenceLookup::Checked {
                revision: "tree_1".to_owned(),
                paths: vec![],
                commits: vec![],
            },
        )
        .await
        .expect("record task 1 evidence");

    // Settle turn 1 and start turn 2 with unrelated text that does not repeat the quote.
    orchestrator
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead.clone(),
            run_id: lead_run_1,
            native_turn_id: None,
            summary: Some("delegated".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .expect("settle turn 1");
    let lead_run_2 = RunId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            run_id: lead_run_2.clone(),
            text: "Please retry the task now.".to_owned(),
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
        .expect("turn 2");
    grant_run(&lead_run_2);

    let mcp_env = state
        .mcp_registry
        .prepare_run(&lead, &lead_run_2)
        .await
        .expect("mcp token");
    let mcp_token = mcp_env
        .env
        .iter()
        .find(|(k, _)| k.as_str() == CGEAR_MCP_BEARER_TOKEN_ENV)
        .map(|(_, v)| v.clone())
        .expect("mcp token env");

    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let (_, rework_resp) = http_post_json(
        addr,
        "/mcp",
        &mcp_token,
        &json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "tool_call", "arguments": { "name": "delegate_task", "arguments": {
                "task": "retry importer",
                "reworkOfTaskId": task_1
            }}}
        }),
    )
    .await;
    assert_ne!(rework_resp["result"]["isError"], true, "{rework_resp}");
    let payload_text = rework_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool output text");
    let payload: Value = serde_json::from_str(payload_text).expect("tool json");
    let task_2_id = DelegatedTaskId::new(
        payload["taskId"]
            .as_str()
            .expect("taskId in delegate_task response")
            .to_owned(),
    );
    let task_2 = orchestrator
        .get_delegated_task(&task_2_id)
        .unwrap()
        .expect("task 2 stored");
    let inherited_from_request = task_2.acceptance.unwrap().policy.from_request;
    assert_eq!(inherited_from_request, orig_from_request);
    server.abort();
}
