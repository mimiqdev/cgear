use axum::body::Body;
use axum::http::{Request, StatusCode};
use cgear_contracts::{
    Actor, AttentionRequestKind, CommandId, CommandReceiptStatus, CreationSource,
    EnvironmentDescriptor, EnvironmentId, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationCommand, PairingExchangeRequest, ProjectId, ProviderEvent, ProviderInstanceId,
    RunId, RuntimeMode, ThreadId, TopicAskApprovalDecision, TopicAskGrantScope, TopicAskStatus,
    TopicId, TopicLeadMode, TopicMemoryAuthor, TopicMemoryKind, TopicProjectLinkInput, TopicStatus,
    TurnItem, TurnItemId,
};
use cgear_core::{
    Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProjectionStore,
    ProviderRegistry,
};
use cgear_server::{AppState, build_router};
use serde_json::{Value, json};
use tower::ServiceExt;

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-cross-ask-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TestTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

struct TestHarness {
    _tmp: TestTempDir,
    orch: Orchestrator,
    state: AppState,
    app: axum::Router,
    auth_token: String,
}

impl TestHarness {
    async fn new() -> Self {
        let tmp = TestTempDir::new();
        let db = Database::open_in_memory().expect("db");
        let orch = Orchestrator::new(db, OrchestratorConfig::default());
        orch.set_topic_scratch_root(tmp.path().join("topic-scratch"));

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

        let token = {
            let mut db = orch.db().lock().unwrap();
            let invite = cgear_server::create_invite(
                &mut db,
                Some("Test Device".to_owned()),
                cgear_server::default_scopes(),
                RuntimeMode::FullAccess,
                300,
            )
            .expect("invite");
            let env_desc = EnvironmentDescriptor {
                environment_id: EnvironmentId::new("env_test"),
                name: "Test Env".to_owned(),
                version: "0.1.0".to_owned(),
                protocol_version: 1,
                listen_addr: "127.0.0.1:0".to_owned(),
                requires_pairing: true,
                server_public_key: None,
                providers: Vec::new(),
            };
            let exchanged = cgear_server::exchange_invite(
                &mut db,
                &PairingExchangeRequest {
                    code: invite.code,
                    device_label: "Test Device".to_owned(),
                    device_os: None,
                    device_type: None,
                },
                env_desc,
            )
            .expect("exchange");
            exchanged.access_token
        };

        Self {
            _tmp: tmp,
            orch,
            state,
            app,
            auth_token: token,
        }
    }

    async fn create_topic(
        &self,
        id: &str,
        slug: &str,
        title: &str,
        brief: &str,
        max_auto_turns: u32,
    ) -> (TopicId, ThreadId, ProjectId) {
        let topic_id = TopicId::new(id);
        let lead_thread_id = ThreadId::new(format!("lead_{id}"));
        let scratch_project_id = ProjectId::new(format!("scratch_{id}"));
        let receipt = self
            .orch
            .dispatch(OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id: topic_id.clone(),
                slug: slug.to_owned(),
                title: title.to_owned(),
                brief_md: brief.to_owned(),
                lead_thread_id: lead_thread_id.clone(),
                scratch_project_id: scratch_project_id.clone(),
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: test_model(),
                lead_mode: TopicLeadMode::ReadOnly,
                strict_enforcement: false,
                worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
                max_auto_turns_per_human_turn: Some(max_auto_turns),
                projects: Vec::<TopicProjectLinkInput>::new(),
            })
            .await
            .expect("create topic");
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
        (topic_id, lead_thread_id, scratch_project_id)
    }

    async fn mcp_token(&self, thread_id: &ThreadId, run_id: &RunId) -> String {
        let inj = self
            .state
            .mcp_registry
            .prepare_run(thread_id, run_id)
            .await
            .expect("prepare_run");
        inj.env
            .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
            .expect("mcp token")
            .clone()
    }

    async fn start_human_turn(&self, thread_id: &ThreadId, text: &str) -> (RunId, String) {
        let run_id = RunId::generate();
        let receipt = self
            .orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                text: text.to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            })
            .await
            .expect("send message");
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
        let token = self.mcp_token(thread_id, &run_id).await;
        (run_id, token)
    }

    async fn mcp_call(&self, token: &str, name: &str, args: Value) -> (StatusCode, Value) {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": name,
                "arguments": args,
            }
        });
        let resp = self
            .app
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

    async fn http_get(&self, uri: &str) -> (StatusCode, Value) {
        let resp = self
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(uri)
                    .header("authorization", format!("Bearer {}", self.auth_token))
                    .body(Body::empty())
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

    async fn http_post(&self, uri: &str, body: Value) -> (StatusCode, Value) {
        let resp = self
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(uri)
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bearer {}", self.auth_token))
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
}

fn is_mcp_error(payload: &Value) -> bool {
    payload.get("error").is_some()
        || payload
            .pointer("/result/isError")
            .and_then(Value::as_bool)
            .unwrap_or(false)
}

fn mcp_text(payload: &Value) -> String {
    payload
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

#[tokio::test]
async fn cross_topic_ask_approval_flow_revocation_and_once_grant_consumption() {
    let h = TestHarness::new().await;
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 15).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 15).await;
    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Check Beta's API contract").await;

    // 1. Unapproved ask is rejected and creates a Needs You approval request.
    let (status, resp) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "What API contract did you finalize?"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(is_mcp_error(&resp), "unapproved ask must be rejected: {resp}");
    assert!(mcp_text(&resp).contains("approval"));

    // Verify Needs You projects the pending TopicAskApproval item.
    let pending = {
        let db = h.orch.db().lock().unwrap();
        ProjectionStore::list_pending_attention(db.connection()).expect("attention")
    };
    let approval_item = pending
        .iter()
        .find(|i| i.request_kind == AttentionRequestKind::TopicAskApproval)
        .expect("TopicAskApproval must be in pending attention");
    assert_eq!(approval_item.topic_id.as_ref(), Some(&topic_a));
    let ask_id = approval_item.request_id.clone();

    // Target B received zero runs while unapproved.
    {
        let db = h.orch.db().lock().unwrap();
        assert!(ProjectionStore::list_runs(db.connection(), &lead_b).unwrap().is_empty());
    }

    // 2. Deny via HTTP API -> status denied, attention clears, B still untouched.
    let (deny_status, denied) = h
        .http_post(
            &format!("/api/topics/{topic_a}/asks/{ask_id}/respond"),
            json!({ "decision": "deny" }),
        )
        .await;
    assert_eq!(deny_status, StatusCode::OK);
    assert_eq!(denied["status"], "denied");
    {
        let db = h.orch.db().lock().unwrap();
        let pending_after_deny = ProjectionStore::list_pending_attention(db.connection()).unwrap();
        assert!(!pending_after_deny
            .iter()
            .any(|i| i.request_kind == AttentionRequestKind::TopicAskApproval));
        assert!(ProjectionStore::list_runs(db.connection(), &lead_b).unwrap().is_empty());
    }

    // 3. Re-asking still requires approval; approving AllowOnce dispatches once and consumes grant.
    let (_, resp2) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "Second attempt?"
            }),
        )
        .await;
    assert!(is_mcp_error(&resp2));
    let ask2_id = {
        let db = h.orch.db().lock().unwrap();
        let pending2 = ProjectionStore::list_pending_attention(db.connection()).unwrap();
        pending2
            .iter()
            .find(|i| i.request_kind == AttentionRequestKind::TopicAskApproval)
            .unwrap()
            .request_id
            .clone()
    };
    let (allow_status, allowed) = h
        .http_post(
            &format!("/api/topics/{topic_a}/asks/{ask2_id}/respond"),
            json!({ "decision": "allow_once" }),
        )
        .await;
    assert_eq!(allow_status, StatusCode::OK);
    assert_eq!(allowed["status"], "running");

    // Once grant is consumed -> next ask is rejected again.
    let (_, resp3) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "Third attempt after once grant?"
            }),
        )
        .await;
    assert!(is_mcp_error(&resp3), "once grant must be single-use: {resp3}");

    // 4. Create persistent Always grant, verify ask succeeds, then revoke and verify rejection.
    let (grant_status, grant) = h
        .http_post(
            &format!("/api/topics/{topic_a}/ask-grants"),
            json!({ "targetTopicId": topic_b, "scope": "always" }),
        )
        .await;
    assert_eq!(grant_status, StatusCode::OK);
    let grant_id = grant["id"].as_str().unwrap().to_owned();

    // Finish B's previous run so B is idle for the next ask.
    let b_first_run = {
        let db = h.orch.db().lock().unwrap();
        ProjectionStore::list_runs(db.connection(), &lead_b).unwrap()[0].id.clone()
    };
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead_b.clone(),
            run_id: b_first_run,
            native_turn_id: None,
            summary: Some("Done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let (_, resp4) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "Allowed via always grant"
            }),
        )
        .await;
    assert!(!is_mcp_error(&resp4), "always grant should permit ask: {resp4}");

    // Revoke the always grant -> subsequent asks are immediately rejected.
    let (rev_status, revoked) = h
        .http_post(
            &format!("/api/topics/{topic_a}/ask-grants/{grant_id}/revoke"),
            json!({}),
        )
        .await;
    assert_eq!(rev_status, StatusCode::OK);
    assert!(revoked["revokedAt"].is_string());

    let (_, resp5) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "Should be blocked after revoke"
            }),
        )
        .await;
    assert!(is_mcp_error(&resp5), "revoked grant must block subsequent asks: {resp5}");

    let _ = (
        TopicAskApprovalDecision::Deny,
        TopicAskGrantScope::Always,
        TopicAskStatus::Denied,
        InteractionMode::Default,
    );
}

#[tokio::test]
async fn cross_topic_ask_bounded_answer_attribution_isolation_and_loop_prevention() {
    let h = TestHarness::new().await;
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 15).await;
    let (topic_b, lead_b, scratch_b) =
        h.create_topic("topic_b", "beta", "Beta", "Secret Brief B", 15).await;
    let (topic_c, _, _) = h.create_topic("topic_c", "gamma", "Gamma", "Brief C", 15).await;

    // Seed secret Memory entry in Topic B.
    assert_eq!(
        h.orch
            .dispatch(OrchestrationCommand::TopicMemoryUpsert {
                command_id: CommandId::generate(),
                topic_id: topic_b.clone(),
                slug: "secret-internal-decision".to_owned(),
                kind: TopicMemoryKind::Decision,
                content: "INTERNAL_MEMORY_TOKEN_98765".to_owned(),
                author: TopicMemoryAuthor::User,
                locked: Some(false),
                expected_revision: None,
                source_anchors: Vec::new(),
                event_date: None,
                review_after: None,
                project_id: None,
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );

    // Pre-grant A -> B and B -> C.
    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();
    h.orch
        .create_topic_ask_grant(&topic_b, &topic_c, TopicAskGrantScope::Always)
        .unwrap();

    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Ask Beta about pagination").await;

    // A cannot directly read B's Topic, Memory, Lead thread, or Scratch project.
    let (_, get_b) = h
        .mcp_call(&token_a, "cgear_topic_get", json!({ "topicId": topic_b }))
        .await;
    assert!(is_mcp_error(&get_b));
    let (_, read_b_thread) = h
        .mcp_call(&token_a, "cgear_topic_thread_read", json!({ "threadId": lead_b }))
        .await;
    assert!(is_mcp_error(&read_b_thread));
    let (_, read_b_thread_std) = h
        .mcp_call(&token_a, "cgear_thread_read", json!({ "threadId": lead_b }))
        .await;
    assert!(is_mcp_error(&read_b_thread_std));
    let (_, read_b_scratch) = h
        .mcp_call(&token_a, "cgear_project_read", json!({ "projectId": scratch_b }))
        .await;
    assert!(is_mcp_error(&read_b_scratch));

    // A asks B.
    let (_, ask_resp) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "How is pagination configured?"
            }),
        )
        .await;
    assert!(!is_mcp_error(&ask_resp), "ask failed: {ask_resp}");
    let ask_text = mcp_text(&ask_resp);
    let ask_json: Value = serde_json::from_str(&ask_text).unwrap();
    // Response must never leak targetThreadId, scratchProjectId, or raw Memory content.
    assert!(ask_json.get("targetThreadId").is_none());
    assert!(ask_json.get("scratchProjectId").is_none());
    assert!(!ask_text.contains("INTERNAL_MEMORY_TOKEN_98765"));
    assert!(!ask_text.contains(scratch_b.as_str()));

    let b_ask_run = {
        let db = h.orch.db().lock().unwrap();
        let b_runs = ProjectionStore::list_runs(db.connection(), &lead_b).unwrap();
        assert_eq!(b_runs.len(), 1);
        b_runs[0].id.clone()
    };
    let token_b = h.mcp_token(&lead_b, &b_ask_run).await;

    // While B is answering A's cross-Topic ask:
    // - B CAN read its own Topic state and Memory.
    let (_, b_get) = h.mcp_call(&token_b, "cgear_topic_get", json!({})).await;
    assert!(!is_mcp_error(&b_get), "target must read its own topic: {b_get}");
    let (_, b_mem) = h
        .mcp_call(&token_b, "cgear_topic_memory_list", json!({}))
        .await;
    assert!(!is_mcp_error(&b_mem), "target must read its own memory: {b_mem}");

    // - B CANNOT modify its own Memory.
    let (_, b_upsert) = h
        .mcp_call(
            &token_b,
            "cgear_topic_memory_upsert",
            json!({
                "slug": "mutated-during-ask",
                "kind": "fact",
                "content": "should fail"
            }),
        )
        .await;
    assert!(is_mcp_error(&b_upsert), "target must not mutate memory during ask: {b_upsert}");

    // - B CANNOT delegate Workers.
    let (_, b_delegate) = h
        .mcp_call(
            &token_b,
            "delegate_task",
            json!({
                "title": "Spawn worker",
                "task": "Should be blocked"
            }),
        )
        .await;
    assert!(is_mcp_error(&b_delegate), "target must not delegate during ask: {b_delegate}");

    // - B CANNOT issue another cross-Topic ask (loop prevention even with B->C grant!).
    let (_, b_ask_c) = h
        .mcp_call(
            &token_b,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_c,
                "question": "Nested ask should be blocked"
            }),
        )
        .await;
    assert!(is_mcp_error(&b_ask_c), "target must not chain asks: {b_ask_c}");

    // Complete B's run with an oversized (> 4000 bytes) UTF-8 answer.
    let answer_item_id = TurnItemId::generate();
    let long_answer = "分页方案采用游标分页。".repeat(250); // > 8000 bytes
    assert!(long_answer.len() > 4_000);
    h.orch
        .ingest_provider_event(ProviderEvent::TextDelta {
            thread_id: lead_b.clone(),
            run_id: b_ask_run.clone(),
            item_id: answer_item_id.clone(),
            delta: long_answer.clone(),
        })
        .await
        .unwrap();
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead_b.clone(),
            run_id: b_ask_run.clone(),
            native_turn_id: None,
            summary: Some(long_answer.clone()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    // Check topic_asks record: answered, truncated, bounded, attributed.
    let (asks_status, asks_json) = h.http_get(&format!("/api/topics/{topic_a}/asks")).await;
    assert_eq!(asks_status, StatusCode::OK);
    let asks = asks_json.as_array().unwrap();
    assert_eq!(asks.len(), 1);
    assert_eq!(asks[0]["status"], "answered");
    assert_eq!(asks[0]["answerTruncated"], true);
    let summary = asks[0]["answerSummary"].as_str().unwrap();
    assert!(summary.contains("truncated from"));
    assert!(summary.contains(topic_b.as_str()));
    assert!(summary.contains(answer_item_id.as_str()));
    assert!(summary.len() < long_answer.len());

    // Visibility in BOTH threads:
    let (b_items, a_items) = {
        let db = h.orch.db().lock().unwrap();
        (
            ProjectionStore::list_context_items(db.connection(), &lead_b).unwrap(),
            ProjectionStore::list_context_items(db.connection(), &lead_a).unwrap(),
        )
    };
    assert!(b_items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage {
            text,
            notification: Some(cgear_contracts::DelegatedNotification::TopicAsk { source_topic_id, .. }),
            ..
        } if source_topic_id == &topic_a && text.contains("How is pagination configured?")
    )));
    assert!(a_items.iter().any(|item| matches!(
        item,
        TurnItem::SystemNote { message, .. } if message.contains("Beta") && message.contains("How is pagination configured?")
    )));
    assert!(a_items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage {
            text,
            notification: Some(cgear_contracts::DelegatedNotification::TopicAskAnswer {
                target_topic_id,
                truncated: true,
                ..
            }),
            ..
        } if target_topic_id == &topic_b && text.contains("Beta")
    )));
}

#[tokio::test]
async fn cross_topic_ask_archived_rejected_paused_queued_and_budget_enforced() {
    let h = TestHarness::new().await;
    // Give Topic A an auto-turn budget of 2.
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 2).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 15).await;
    let (topic_c, _, _) = h.create_topic("topic_c", "gamma", "Gamma", "Brief C", 15).await;

    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();
    h.orch
        .create_topic_ask_grant(&topic_a, &topic_c, TopicAskGrantScope::Always)
        .unwrap();

    // Archive Topic C -> asking C must be explicitly rejected.
    assert_eq!(
        h.orch
            .dispatch(OrchestrationCommand::TopicArchive {
                command_id: CommandId::generate(),
                topic_id: topic_c.clone(),
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Check C and B").await;
    let (_, archived_resp) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_c,
                "question": "Are you archived?"
            }),
        )
        .await;
    assert!(is_mcp_error(&archived_resp));
    assert!(mcp_text(&archived_resp).contains("archived"));

    // Pause Topic B -> asking B queues the ask without unpausing B or starting a run.
    assert_eq!(
        h.orch
            .dispatch(OrchestrationCommand::TopicUpdate {
                command_id: CommandId::generate(),
                topic_id: topic_b.clone(),
                expected_revision: Some(1),
                title: None,
                lead_mode: None,
                strict_enforcement: None,
                worker_runtime_ceiling: None,
                automation_paused: Some(true),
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

    let (_, paused_resp) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "Queued while paused"
            }),
        )
        .await;
    assert!(!is_mcp_error(&paused_resp), "paused target should queue cleanly: {paused_resp}");
    let paused_json: Value = serde_json::from_str(&mcp_text(&paused_resp)).unwrap();
    assert_eq!(paused_json["status"], "target_paused");
    assert_eq!(paused_json["targetPaused"], true);

    // B remains paused and has zero runs started.
    let b_shell = h.orch.get_topic_shell(&topic_b).unwrap().unwrap();
    assert!(b_shell.automation_paused);
    {
        let db = h.orch.db().lock().unwrap();
        assert!(ProjectionStore::list_runs(db.connection(), &lead_b).unwrap().is_empty());
    }

    // Second ask consumes A's 2nd budget slot (still queued on paused B).
    let (_, second_resp) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "Second queued ask"
            }),
        )
        .await;
    assert!(!is_mcp_error(&second_resp));

    // Third ask exhausts A's max_auto_turns_per_human_turn budget (2) and pauses A.
    let (_, third_resp) = h
        .mcp_call(
            &token_a,
            "cgear_topic_ask",
            json!({
                "targetTopicId": topic_b,
                "question": "Third ask over budget"
            }),
        )
        .await;
    assert!(is_mcp_error(&third_resp), "3rd ask must hit budget: {third_resp}");
    assert!(mcp_text(&third_resp).contains("budget"));
    let a_shell = h.orch.get_topic_shell(&topic_a).unwrap().unwrap();
    assert!(a_shell.automation_paused);

    // Resuming B dispatches the queued asks on B!
    assert_eq!(
        h.orch
            .dispatch(OrchestrationCommand::TopicUpdate {
                command_id: CommandId::generate(),
                topic_id: topic_b.clone(),
                expected_revision: Some(b_shell.revision),
                title: None,
                lead_mode: None,
                strict_enforcement: None,
                worker_runtime_ceiling: None,
                automation_paused: Some(false),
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
    let b_runs_after_resume = {
        let db = h.orch.db().lock().unwrap();
        ProjectionStore::list_runs(db.connection(), &lead_b).unwrap()
    };
    assert_eq!(b_runs_after_resume.len(), 2, "both queued asks must dispatch on resume");
    assert_eq!(TopicStatus::Archived, h.orch.get_topic_shell(&topic_c).unwrap().unwrap().status);
}
