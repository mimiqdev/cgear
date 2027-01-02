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
                summary: None,
                injection_scope: None,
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

    // A grant to ask B never expands A's searchable corpus.
    let (_, found) = h
        .mcp_call(&token_a, "cgear_topic_thread_find", json!({}))
        .await;
    let cards = &found["result"]["structuredContent"]["threads"];
    assert_eq!(cards.as_array().unwrap().len(), 1);
    assert_eq!(cards[0]["threadId"], json!(lead_a));
    let (_, memory) = h
        .mcp_call(
            &token_a,
            "cgear_topic_memory_list",
            json!({"query":"INTERNAL_MEMORY_TOKEN_98765"}),
        )
        .await;
    assert_eq!(memory["result"]["structuredContent"]["entries"], json!([]));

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
        .mcp_call(&token_b, "cgear_topic_memory_list", json!({"query":"INTERNAL_MEMORY_TOKEN_98765"}))
        .await;
    assert!(!is_mcp_error(&b_mem), "target must read its own memory: {b_mem}");

    assert_eq!(b_mem["result"]["structuredContent"]["total"], 1);
    let (_, b_find) = h
        .mcp_call(&token_b, "cgear_topic_thread_find", json!({}))
        .await;
    assert_eq!(
        b_find["result"]["structuredContent"]["threads"][0]["threadId"],
        json!(lead_b)
    );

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
                auto_dream_enabled: None,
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
                auto_dream_enabled: None,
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

#[derive(Clone)]
struct RecordingAskAdapter {
    instance_id: ProviderInstanceId,
    enforcement: cgear_contracts::LeadEnforcementLevel,
    opens: std::sync::Arc<tokio::sync::Mutex<Vec<cgear_contracts::ProviderOpenSessionInput>>>,
}

#[async_trait::async_trait]
impl cgear_contracts::ProviderAdapter for RecordingAskAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }
    fn driver(&self) -> cgear_contracts::ProviderDriverKind {
        cgear_contracts::ProviderDriverKind::Codex
    }
    fn capabilities(&self) -> cgear_contracts::ProviderCapabilities {
        cgear_contracts::ProviderCapabilities {
            sessions: cgear_contracts::ProviderSessionCapabilities {
                supports_model_switch_in_session: true,
                supports_runtime_mode_switch_in_session: true,
                can_resume_after_restart: true,
            },
            turns: cgear_contracts::ProviderTurnCapabilities {
                supports_interrupt: true,
                supports_active_steering: true,
                steering_applied_ack: false,
                supports_queued_messages: true,
                emits_turn_started: true,
                emits_turn_completed: true,
            },
            streaming: cgear_contracts::ProviderStreamingCapabilities {
                streams_assistant_text: true,
                streams_reasoning: false,
                streams_tool_output: false,
            },
            tools: cgear_contracts::ProviderToolCapabilities {
                emits_tool_started: true,
                emits_tool_completed: true,
                supports_mcp_tools: true,
            },
            approvals: cgear_contracts::ProviderApprovalCapabilities {
                supports_command_approval: true,
                supports_file_change_approval: true,
                supports_structured_questions: true,
            },
            runtime_policy_enforcement: cgear_contracts::RuntimePolicyEnforcement::Native,
            lead_enforcement: self.enforcement,
            emits_compaction_signal: false,
            supports_checkpoint_rewind: false,
            session_activity: false,
            structured_usage: false,
            rate_limits: false,
            subagent_events: false,
            native_fork_at_turn: false,
            source: None,
        }
    }
    async fn list_models(
        &self,
    ) -> Result<Vec<cgear_contracts::ProviderModelInfo>, cgear_contracts::ProviderAdapterError> {
        Ok(Vec::new())
    }
    async fn open_session(
        &self,
        input: cgear_contracts::ProviderOpenSessionInput,
        events: tokio::sync::mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, cgear_contracts::ProviderAdapterError> {
        self.opens.lock().await.push(input.clone());
        drop(events);
        Ok(cgear_contracts::ProviderOpenSessionOutput {
            native_thread_id: format!("native-{}", input.session_id),
            disposition: cgear_contracts::SessionOpenDisposition::Created,
        })
    }
    async fn start_turn(
        &self,
        _input: cgear_contracts::ProviderStartTurnInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        Ok(())
    }
    async fn steer_turn(
        &self,
        _input: cgear_contracts::ProviderSteerTurnInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        Ok(())
    }
    async fn interrupt_turn(
        &self,
        _input: cgear_contracts::ProviderInterruptTurnInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        Ok(())
    }
    async fn respond_to_request(
        &self,
        _input: cgear_contracts::ProviderRespondRequestInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        Ok(())
    }
    async fn close_session(
        &self,
        _session_id: &cgear_contracts::SessionId,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        Ok(())
    }
}

#[tokio::test]
async fn incoming_ask_on_full_mode_target_forces_enforced_readonly_and_isolates_mcp() {
    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.path().join("topic-scratch"));

    // Seed an enabled external MCP server that MUST be stripped on incoming ask runs.
    {
        let db = orch.db().lock().unwrap();
        cgear_core::SettingsStore::upsert_mcp_server(
            db.connection(),
            &cgear_contracts::McpServerConfig {
                id: "ext_srv".to_owned(),
                name: "External".to_owned(),
                transport: cgear_contracts::McpTransport::Http {
                    url: "http://127.0.0.1:9/mcp".to_owned(),
                    headers: std::collections::BTreeMap::new(),
                },
                enabled: true,
                created_at: IsoDateTime::now(),
                updated_at: IsoDateTime::now(),
            },
        )
        .unwrap();
    }

    let registry = ProviderRegistry::new();
    let enforced = RecordingAskAdapter {
        instance_id: ProviderInstanceId::new("enforced"),
        enforcement: cgear_contracts::LeadEnforcementLevel::Enforced,
        opens: std::sync::Arc::new(tokio::sync::Mutex::new(Vec::new())),
    };
    registry.register(std::sync::Arc::new(enforced.clone()), "Enforced", true);

    let proj_root = tmp.path().join("repo");
    std::fs::create_dir_all(&proj_root).unwrap();
    let proj_id = ProjectId::new("proj_full");
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: proj_id.clone(),
        title: "Full Repo".to_owned(),
        workspace_root: proj_root.to_string_lossy().into_owned(),
        default_model_selection: None,
    })
    .await
    .unwrap();

    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("enforced"),
        model: "m".to_owned(),
        options: Vec::new(),
    };
    let topic_a = TopicId::new("topic_src");
    let lead_a = ThreadId::new("lead_src");
    let topic_b = TopicId::new("topic_full");
    let lead_b = ThreadId::new("lead_full");

    for (tid, lid, mode, projects) in [
        (
            topic_a.clone(),
            lead_a.clone(),
            TopicLeadMode::ReadOnly,
            Vec::new(),
        ),
        (
            topic_b.clone(),
            lead_b.clone(),
            TopicLeadMode::Full,
            vec![TopicProjectLinkInput {
                project_id: proj_id.clone(),
                is_primary: true,
                note: String::new(),
            }],
        ),
    ] {
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: tid.clone(),
            slug: tid.to_string(),
            title: tid.to_string(),
            brief_md: String::new(),
            lead_thread_id: lid,
            provider_instance_id: ProviderInstanceId::new("enforced"),
            model_selection: model.clone(),
            lead_mode: mode,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects,
        })
        .await
        .unwrap();
    }

    orch.create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    let run_a = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_a.clone(),
        run_id: run_a.clone(),
        text: "Ask full target".to_owned(),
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
    .unwrap();

    let outcome = orch
        .submit_topic_ask(&topic_a, &lead_a, &run_a, &topic_b, "What is the API?")
        .await
        .unwrap();
    assert!(matches!(
        outcome,
        cgear_core::orchestrator::TopicAskSubmitOutcome::Dispatched { .. }
    ));

    let worker = cgear_core::EffectWorker::start(orch.clone(), registry);
    // Wait for the real EffectWorker loop to open target B's session.
    let mut b_open_opt = None;
    for _ in 0..100 {
        let opens = enforced.opens.lock().await;
        if let Some(found) = opens.iter().find(|o| o.thread_id == lead_b).cloned() {
            b_open_opt = Some(found);
            break;
        }
        drop(opens);
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let b_open = b_open_opt.expect("target B open_session must be recorded");
    assert_eq!(
        b_open.runtime_policy.lead_gating,
        Some(cgear_contracts::LeadGatingPolicy::CoordinatorReadOnly)
    );
    assert!(b_open.runtime_policy.isolate_external_mcp);
    assert!(b_open.extra_mcp_servers.is_empty());
    let expected_cwd = orch.topic_runtime_cwd(&topic_b);
    assert_eq!(
        b_open.runtime_policy.cwd.as_deref(),
        Some(expected_cwd.to_string_lossy().as_ref())
    );
    worker.shutdown().await;
}

#[tokio::test]
async fn cross_topic_ask_resuming_multiple_queued_asks_starts_only_one_and_preserves_budgets() {
    let h = TestHarness::new().await;
    // Budget=1 on BOTH A and B:
    // - A's single ask uses A's 1 slot; when A's answer wakes A later, it must NOT double-charge.
    // - B's multiple incoming asks must NOT exhaust B's budget or pause B.
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 1).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 1).await;
    let (topic_c, lead_c, _) = h.create_topic("topic_c", "gamma", "Gamma", "Brief C", 15).await;

    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();
    h.orch
        .create_topic_ask_grant(&topic_c, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    // Pause B so two asks queue up together.
    h.orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            expected_revision: Some(1),
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(true),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();

    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Ask Beta once").await;
    let (_run_c, token_c) = h.start_human_turn(&lead_c, "Ask Beta too").await;

    let (_, r1) = h
        .mcp_call(&token_a, "cgear_topic_ask", json!({ "targetTopicId": topic_b, "question": "Q1" }))
        .await;
    assert!(!is_mcp_error(&r1));
    let (_, r2) = h
        .mcp_call(&token_c, "cgear_topic_ask", json!({ "targetTopicId": topic_b, "question": "Q2" }))
        .await;
    assert!(!is_mcp_error(&r2));

    // Resume B -> exactly ONE run may be Running and the other MUST be Queued.
    let b_rev = h.orch.get_topic_shell(&topic_b).unwrap().unwrap().revision;
    h.orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            expected_revision: Some(b_rev),
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(false),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();

    let (running, queued, first_run, second_run) = {
        let db = h.orch.db().lock().unwrap();
        let runs = ProjectionStore::list_runs(db.connection(), &lead_b).unwrap();
        let running: Vec<_> = runs.iter().filter(|r| r.status == cgear_contracts::RunStatus::Running).collect();
        let queued: Vec<_> = runs.iter().filter(|r| r.status == cgear_contracts::RunStatus::Queued).collect();
        (running.len(), queued.len(), running[0].id.clone(), queued[0].id.clone())
    };
    assert_eq!(running, 1, "must never spawn two simultaneous Running runs on resume");
    assert_eq!(queued, 1, "second resumed ask must remain Queued");

    // Settle first run with a huge provider failure? Wait: settle with success and check second promotes queued -> running!
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead_b.clone(),
            run_id: first_run.clone(),
            native_turn_id: None,
            summary: Some("Answer 1".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    // Asking Topic A (budget=1) must NOT be paused when Answer 1 wakes A!
    assert!(!h.orch.get_topic_shell(&topic_a).unwrap().unwrap().automation_paused);
    // Target Topic B (budget=1) must NOT be paused after promoting second incoming ask!
    assert!(!h.orch.get_topic_shell(&topic_b).unwrap().unwrap().automation_paused);
    let second_ask = h
        .orch
        .list_topic_asks(&topic_c, 10)
        .unwrap()
        .into_iter()
        .find(|a| a.target_run_id.as_ref() == Some(&second_run))
        .expect("second ask must link to second_run");
    assert_eq!(second_ask.status, TopicAskStatus::Running, "promoted ask must transition queued -> running");

    // Fail the second run with a 10,250-byte provider diagnostic; Topic A/C must only see a bounded generic message.
    let huge_diag = "SENSITIVE_DIAG_".repeat(700);
    assert!(huge_diag.len() > 10_000);
    h.orch
        .ingest_provider_event(ProviderEvent::TurnFailed {
            thread_id: lead_b.clone(),
            run_id: second_run.clone(),
            native_turn_id: None,
            message: huge_diag.clone(),
            code: None,
            retryable: false,
            failed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    let failed_ask = h.orch.get_topic_ask(&second_ask.id).unwrap().unwrap();
    assert_eq!(failed_ask.status, TopicAskStatus::Failed);
    let err_msg = failed_ask.error.unwrap();
    assert!(!err_msg.contains("SENSITIVE_DIAG_"));
    assert!(err_msg.len() < 200);
    let c_items = {
        let db = h.orch.db().lock().unwrap();
        ProjectionStore::list_context_items(db.connection(), &lead_c).unwrap()
    };
    assert!(!c_items.iter().any(|item| format!("{item:?}").contains("SENSITIVE_DIAG_")));
}

#[tokio::test]
async fn cross_topic_ask_interruption_settles_failed_and_result_recovery_blocks_ask_tool() {
    let h = TestHarness::new().await;
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 15).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 15).await;
    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Ask Beta").await;
    let (_, resp) = h
        .mcp_call(&token_a, "cgear_topic_ask", json!({ "targetTopicId": topic_b, "question": "Interrupt test" }))
        .await;
    assert!(!is_mcp_error(&resp));
    let ask_id_str = serde_json::from_str::<Value>(&mcp_text(&resp)).unwrap()["askId"]
        .as_str()
        .unwrap()
        .to_owned();
    let ask_id = cgear_contracts::TopicAskId::new(ask_id_str);
    let b_run = h.orch.get_topic_ask(&ask_id).unwrap().unwrap().target_run_id.unwrap();

    // Interrupt target run -> ask settles to Failed immediately (not stuck Running).
    let int_receipt = h
        .orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: lead_b.clone(),
            run_id: Some(b_run.clone()),
            reason: Some("secret internal stop reason".to_owned()),
            hold_queue: Some(false),
        })
        .await
        .unwrap();
    assert_eq!(int_receipt.status, CommandReceiptStatus::Accepted);
    let after_interrupt = h.orch.get_topic_ask(&ask_id).unwrap().unwrap();
    assert_eq!(after_interrupt.status, TopicAskStatus::Failed);
    assert!(!after_interrupt.error.unwrap_or_default().contains("secret internal stop reason"));

    // Verify ResultRecovery run blocks cgear_topic_ask via MCP allowlist.
    let rec_run = RunId::generate();
    {
        let mut db = h.orch.db().lock().unwrap();
        let rec = cgear_contracts::RunRecord {
            id: rec_run.clone(),
            thread_id: lead_a.clone(),
            ordinal: 99,
            status: cgear_contracts::RunStatus::Running,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            parent_run_id: None,
            delegated_task_id: None,
            requested_at: IsoDateTime::now(),
            started_at: Some(IsoDateTime::now()),
            completed_at: None,
            error: None,
            attachments: Vec::new(),
            usage: None,
            queue_order: None,
            follows_thread_selection: true,
            fresh_context: false,
            output_schema: None,
            structured_output: None,
            delegation_grant: None,
        };
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_run(tx, &rec)?;
            let mut lead_shell = ProjectionStore::get_thread_shell(tx, &lead_a)?.unwrap();
            lead_shell.active_run_id = Some(rec_run.clone());
            ProjectionStore::upsert_thread(tx, &lead_shell)?;
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: lead_a.clone(),
                    run_id: Some(rec_run.clone()),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    sender_thread_id: None,
                    notification: Some(cgear_contracts::DelegatedNotification::ResultRecovery {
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
    let rec_token = h.mcp_token(&lead_a, &rec_run).await;
    let (_, rec_ask) = h
        .mcp_call(
            &rec_token,
            "cgear_topic_ask",
            json!({ "targetTopicId": topic_b, "question": "Must be blocked in result recovery" }),
        )
        .await;
    assert!(is_mcp_error(&rec_ask), "ResultRecovery must block cgear_topic_ask: {rec_ask}");
    assert!(mcp_text(&rec_ask).contains("re-summarizing"));
}

#[tokio::test]
async fn worker_completion_during_topic_ask_is_queued_not_steered() {
    let h = TestHarness::new().await;
    let proj_root = h._tmp.path().join("repo-b");
    std::fs::create_dir_all(&proj_root).unwrap();
    let proj_b = ProjectId::new("proj_b");
    h.orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: proj_b.clone(),
            title: "Repo B".to_owned(),
            workspace_root: proj_root.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .unwrap();

    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 15).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 15).await;
    h.orch
        .dispatch(OrchestrationCommand::TopicLinkProject {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            project_id: proj_b.clone(),
            is_primary: true,
            note: String::new(),
        })
        .await
        .unwrap();
    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    // Seed active session for human turn on B so B can delegate a Worker.
    {
        let db = h.orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
                 VALUES ('sess_b', 'hash_b', 'test', '[\"orchestration:read\",\"orchestration:operate\"]', 'full-access', '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', NULL)",
                [],
            )
            .unwrap();
    }
    let run_b = RunId::generate();
    h.orch
        .dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_b.clone(),
                run_id: run_b.clone(),
                text: "Start worker".to_owned(),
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
            Some("sess_b".to_owned()),
        )
        .await
        .unwrap();

    let task_id = cgear_contracts::DelegatedTaskId::generate();
    let worker_tid = ThreadId::generate();
    let worker_run = RunId::generate();
    h.orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: lead_b.clone(),
            parent_run_id: run_b.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: worker_run.clone(),
            title: "Worker B".to_owned(),
            task: "Finish work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();

    // Finish B's human turn so A's incoming TopicAsk becomes B's active run.
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead_b.clone(),
            run_id: run_b,
            native_turn_id: None,
            summary: Some("Dispatched".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Ask Beta").await;
    let (_, ask_resp) = h
        .mcp_call(&token_a, "cgear_topic_ask", json!({ "targetTopicId": topic_b, "question": "Status?" }))
        .await;
    assert!(!is_mcp_error(&ask_resp));
    let ask_id = cgear_contracts::TopicAskId::new(
        serde_json::from_str::<Value>(&mcp_text(&ask_resp)).unwrap()["askId"]
            .as_str()
            .unwrap()
            .to_owned(),
    );
    let b_ask_run = h.orch.get_topic_ask(&ask_id).unwrap().unwrap().target_run_id.unwrap();

    // Record an active steerable provider session on B to prove deliver_delegated_result
    // explicitly refuses to steer into the active TopicAsk turn.
    let sid = cgear_contracts::SessionId::generate();
    {
        let db = h.orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO provider_sessions (session_id, thread_id, session_epoch, provider_instance_id, driver, native_thread_id, status, runtime_mode, interaction_mode, lead_gating, created_at, updated_at)
                 VALUES (?1, ?2, 1, 'pi', 'pi', 'native-b', 'running', 'full-access', 'default', 'coordinator-read-only', ?3, ?3)",
                rusqlite::params![sid.as_str(), lead_b.as_str(), IsoDateTime::now().as_str()],
            )
            .unwrap();
    }

    // Complete Worker B while TopicAsk run is active on B.
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: worker_tid.clone(),
            run_id: worker_run,
            native_turn_id: None,
            summary: Some("WORKER_SECRET_RESULT".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let outcome = h
        .orch
        .deliver_delegated_result(&lead_b, &task_id, Some(&sid))
        .await
        .unwrap();
    assert_eq!(outcome, cgear_core::orchestrator::DelegatedResultDeliveryOutcome::Delivered);

    // Must NOT have steered into b_ask_run; must have queued a separate wake run.
    let (steer_count, b_ask_items, queued_wakes) = {
        let db = h.orch.db().lock().unwrap();
        let steer_count: i64 = db
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM effect_outbox WHERE thread_id = ?1 AND payload_json LIKE '%steerTurn%'",
                [lead_b.as_str()],
                |r| r.get(0),
            )
            .unwrap();
        let items = ProjectionStore::list_context_items(db.connection(), &lead_b).unwrap();
        let ask_items: Vec<_> = items
            .into_iter()
            .filter(|i| matches!(i, TurnItem::UserMessage { run_id: Some(rid), text, .. } if rid == &b_ask_run && text.contains("WORKER_SECRET_RESULT")))
            .collect();
        let runs = ProjectionStore::list_runs(db.connection(), &lead_b).unwrap();
        let queued: Vec<_> = runs
            .into_iter()
            .filter(|r| r.status == cgear_contracts::RunStatus::Queued && r.id != b_ask_run)
            .collect();
        (steer_count, ask_items.len(), queued)
    };
    assert_eq!(steer_count, 0, "must never steer Worker completion into TopicAsk turn");
    assert_eq!(b_ask_items, 0, "Worker result must not enter TopicAsk turn");
    assert_eq!(queued_wakes.len(), 1, "Worker completion must be queued for B after TopicAsk");
    let wake_run_id = queued_wakes[0].id.clone();

    // Settling the TopicAsk turn promotes B's queued Worker wakeup.
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead_b.clone(),
            run_id: b_ask_run,
            native_turn_id: None,
            summary: Some("Ask answer".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    let active_after = h.orch.get_thread_shell(&lead_b).unwrap().unwrap().active_run_id;
    assert_eq!(active_after.as_ref(), Some(&wake_run_id));
}

#[tokio::test]
async fn archiving_target_topic_cancels_queued_asks_and_blocks_promotion() {
    let h = TestHarness::new().await;
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 15).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 15).await;
    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    // Make B busy with an active human run so A's ask queues behind it.
    let (b_human_run, _) = h.start_human_turn(&lead_b, "Busy on B").await;
    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Ask busy B").await;
    let (_, ask_resp) = h
        .mcp_call(&token_a, "cgear_topic_ask", json!({ "targetTopicId": topic_b, "question": "Queued ask" }))
        .await;
    assert!(!is_mcp_error(&ask_resp));
    let ask_id = cgear_contracts::TopicAskId::new(
        serde_json::from_str::<Value>(&mcp_text(&ask_resp)).unwrap()["askId"]
            .as_str()
            .unwrap()
            .to_owned(),
    );
    let ask_before = h.orch.get_topic_ask(&ask_id).unwrap().unwrap();
    assert_eq!(ask_before.status, TopicAskStatus::Queued);
    let queued_run_id = ask_before.target_run_id.unwrap();

    // Archive B -> queued ask must settle Failed (archived) and its queued run must be Cancelled.
    assert_eq!(
        h.orch
            .dispatch(OrchestrationCommand::TopicArchive {
                command_id: CommandId::generate(),
                topic_id: topic_b.clone(),
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let ask_after = h.orch.get_topic_ask(&ask_id).unwrap().unwrap();
    assert_eq!(ask_after.status, TopicAskStatus::Failed);
    assert_eq!(ask_after.error.as_deref(), Some("Target Topic is archived."));
    let queued_run_status = {
        let db = h.orch.db().lock().unwrap();
        ProjectionStore::get_run(db.connection(), &queued_run_id).unwrap().unwrap().status
    };
    assert_eq!(queued_run_status, cgear_contracts::RunStatus::Cancelled);

    // Settling B's active run must NOT promote anything on the archived Topic.
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead_b.clone(),
            run_id: b_human_run,
            native_turn_id: None,
            summary: Some("Done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    assert!(h.orch.get_thread_shell(&lead_b).unwrap().unwrap().active_run_id.is_none());
}

#[tokio::test]
async fn goal_continuation_resumes_after_topic_ask_settles() {
    let h = TestHarness::new().await;
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 15).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 15).await;
    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    // Give B an active goal at iteration 2.
    {
        let mut db = h.orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut b_shell = ProjectionStore::get_thread_shell(tx, &lead_b)?.unwrap();
            b_shell.goal = Some(cgear_contracts::ThreadGoal {
                objective: "Ship feature B".to_owned(),
                status: cgear_contracts::ThreadGoalStatus::Active,
                iterations: 2,
                updated_at: IsoDateTime::now(),
            });
            ProjectionStore::upsert_thread(tx, &b_shell)?;
            Ok(())
        })
        .unwrap();
    }

    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Ask Beta").await;
    let (_, ask_resp) = h
        .mcp_call(&token_a, "cgear_topic_ask", json!({ "targetTopicId": topic_b, "question": "How goes it?" }))
        .await;
    assert!(!is_mcp_error(&ask_resp));
    let ask_id = cgear_contracts::TopicAskId::new(
        serde_json::from_str::<Value>(&mcp_text(&ask_resp)).unwrap()["askId"]
            .as_str()
            .unwrap()
            .to_owned(),
    );
    let b_ask_run = h.orch.get_topic_ask(&ask_id).unwrap().unwrap().target_run_id.unwrap();

    // Even if the ask reply contains GOAL_COMPLETE, B's goal stays Active at iteration 2
    // AND schedules its next continuation run immediately instead of stalling Idle.
    h.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: lead_b.clone(),
            run_id: b_ask_run.clone(),
            native_turn_id: None,
            summary: Some("All good <!-- GOAL_COMPLETE -->".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let b_shell = h.orch.get_thread_shell(&lead_b).unwrap().unwrap();
    let goal = b_shell.goal.expect("B goal must remain present");
    assert_eq!(goal.status, cgear_contracts::ThreadGoalStatus::Active);
    assert_eq!(goal.iterations, 2, "TopicAsk must not burn a goal iteration");
    assert!(
        b_shell.active_run_id.is_some() && b_shell.active_run_id.as_ref() != Some(&b_ask_run),
        "B must schedule a goal continuation run after TopicAsk settles"
    );
}

#[tokio::test]
async fn pre_start_pause_requeues_topic_ask_without_decrementing_budget() {
    let h = TestHarness::new().await;
    let (topic_a, lead_a, _) = h.create_topic("topic_a", "alpha", "Alpha", "Brief A", 15).await;
    let (topic_b, lead_b, _) = h.create_topic("topic_b", "beta", "Beta", "Brief B", 15).await;
    h.orch
        .create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    let (_run_a, token_a) = h.start_human_turn(&lead_a, "Ask Beta").await;
    let (_, ask_resp) = h
        .mcp_call(&token_a, "cgear_topic_ask", json!({ "targetTopicId": topic_b, "question": "Pause race?" }))
        .await;
    assert!(!is_mcp_error(&ask_resp));
    let ask_id = cgear_contracts::TopicAskId::new(
        serde_json::from_str::<Value>(&mcp_text(&ask_resp)).unwrap()["askId"]
            .as_str()
            .unwrap()
            .to_owned(),
    );
    let b_ask_run = h.orch.get_topic_ask(&ask_id).unwrap().unwrap().target_run_id.unwrap();

    // Seed B's own auto_turns_used = 1, then pause B before provider starts the ask turn.
    let used_key = format!("topic_auto_turns_used:{topic_b}");
    {
        let db = h.orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO environment_meta (key, value, updated_at) VALUES (?1, '1', ?2)
                 ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at",
                rusqlite::params![used_key, IsoDateTime::now().as_str()],
            )
            .unwrap();
    }
    h.orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            expected_revision: Some(1),
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(true),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();

    let requeued = h
        .orch
        .requeue_paused_auto_run(&lead_b, &b_ask_run)
        .await
        .unwrap();
    assert!(requeued);

    // Ask record must sync back to Queued, and B's auto_turns_used must remain 1.
    assert_eq!(h.orch.get_topic_ask(&ask_id).unwrap().unwrap().status, TopicAskStatus::Queued);
    let used_after: String = {
        let db = h.orch.db().lock().unwrap();
        db.connection()
            .query_row("SELECT value FROM environment_meta WHERE key = ?1", [&used_key], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(used_after, "1", "re-queueing budget-exempt TopicAsk must not decrement B's budget");
}
