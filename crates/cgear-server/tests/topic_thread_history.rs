//! `cgear_topic_thread_read`: paging the whole history of a Topic thread in bounded reads.

use axum::body::Body;
use axum::http::Request;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedWakePolicy,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId, ProviderEvent,
    ProviderInstanceId, RunId, RuntimeMode, SecretDeliveryMode, SecretRequestStatus, ThreadId,
    ToolCallStatus, TopicId, TopicProjectLinkInput, TurnItem, TurnItemId, WorkspaceMode,
};
use cgear_core::{
    Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProjectionStore,
    ProviderRegistry,
};
use cgear_server::{AppState, build_router};
use serde_json::{Value, json};
use tower::ServiceExt;

const TOOL: &str = "cgear_topic_thread_read";

struct Fixture {
    orch: Orchestrator,
    app: axum::Router,
    lead_token: String,
    lead: ThreadId,
    worker: ThreadId,
    worker_run: RunId,
    task_id: DelegatedTaskId,
    scratch: std::path::PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.scratch);
    }
}

/// An in-memory server with a Topic Lead and one Worker whose history starts empty.
async fn fixture() -> Fixture {
    let scratch =
        std::env::temp_dir().join(format!("cgear-topic-history-{}", uuid::Uuid::new_v4()));
    let repo = scratch.join("repo");
    std::fs::create_dir_all(&repo).unwrap();

    let orch = Orchestrator::new(
        Database::open_in_memory().unwrap(),
        OrchestratorConfig::default(),
    );
    orch.set_topic_cwd_root(scratch.join("topic-scratch"));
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
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    };

    let project = ProjectId::new("proj_history");
    let accepted = |status| assert_eq!(status, CommandReceiptStatus::Accepted);
    accepted(
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project.clone(),
            title: "History".to_owned(),
            workspace_root: repo.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap()
        .status,
    );
    let lead = ThreadId::new("th_history_lead");
    accepted(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: TopicId::new("topic_history"),
            slug: "history".to_owned(),
            title: "History".to_owned(),
            brief_md: "Brief".to_owned(),
            lead_thread_id: lead.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model.clone(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: project.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap()
        .status,
    );
    let lead_run = RunId::generate();
    accepted(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead.clone(),
                run_id: lead_run.clone(),
                text: "Delegate work".to_owned(),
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
    );
    let worker = ThreadId::new("th_history_worker");
    let worker_run = RunId::generate();
    let task_id = DelegatedTaskId::generate();
    accepted(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: lead.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker.clone(),
            child_run_id: worker_run.clone(),
            title: "Worker".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model,
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project),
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
    );
    orch.db()
        .lock()
        .unwrap()
        .connection()
        .execute(
            "DELETE FROM turn_items WHERE thread_id = ?1",
            [worker.as_str()],
        )
        .unwrap();
    let lead_token = state
        .mcp_registry
        .prepare_run(&lead, &lead_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();

    Fixture {
        orch,
        app,
        lead_token,
        lead,
        worker,
        worker_run,
        task_id,
        scratch,
    }
}

impl Fixture {
    fn seed(&self, items: impl IntoIterator<Item = TurnItem>) {
        let db = self.orch.db().lock().unwrap();
        let tx = db.connection().unchecked_transaction().unwrap();
        for item in items {
            ProjectionStore::upsert_turn_item(&tx, &item).unwrap();
        }
        tx.commit().unwrap();
    }

    fn user(&self, id: &str, text: impl Into<String>) -> TurnItem {
        TurnItem::UserMessage {
            id: TurnItemId::new(id),
            thread_id: self.worker.clone(),
            run_id: None,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            notification: None,
            text: text.into(),
            attachments: Vec::new(),
            created_at: IsoDateTime::now(),
        }
    }

    fn assistant(&self, id: &str, run_id: Option<RunId>, text: impl Into<String>) -> TurnItem {
        TurnItem::AssistantMessage {
            id: TurnItemId::new(id),
            thread_id: self.worker.clone(),
            run_id,
            text: text.into(),
            streaming: false,
            created_at: IsoDateTime::now(),
            updated_at: IsoDateTime::now(),
        }
    }

    fn tool_call(&self, id: &str, secret: &str) -> TurnItem {
        TurnItem::ToolCall {
            id: TurnItemId::new(id),
            thread_id: self.worker.clone(),
            run_id: None,
            native_item_id: None,
            tool_name: "bash".to_owned(),
            input: json!({ "command": format!("echo {secret}") }),
            output: Some(json!({ "value": secret })),
            status: ToolCallStatus::Completed,
            exit_code: Some(0),
            details_truncated: false,
            started_at: None,
            completed_at: None,
            updated_at: IsoDateTime::now(),
        }
    }

    /// `m001..` alternating user and assistant messages; `text` is given the 1-based index.
    fn seed_dialog(&self, count: usize, text: impl Fn(usize) -> String) -> Vec<String> {
        let ids: Vec<String> = (1..=count).map(|n| format!("m{n:04}")).collect();
        self.seed(ids.iter().enumerate().map(|(index, id)| {
            if index % 2 == 0 {
                self.user(id, text(index + 1))
            } else {
                self.assistant(id, None, text(index + 1))
            }
        }));
        ids
    }

    async fn call(&self, mut arguments: Value) -> Value {
        if arguments.get("threadId").is_none() {
            arguments["threadId"] = json!(self.worker);
        }
        self.invoke(TOOL, arguments).await
    }

    async fn invoke(&self, tool: &str, arguments: Value) -> Value {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": tool, "arguments": arguments }
        });
        let response = self
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/mcp")
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bearer {}", self.lead_token))
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()["result"].clone()
    }

    async fn find(&self, args: Value) -> Value {
        let result = self.invoke("cgear_topic_thread_find", args).await;
        assert_eq!(
            result["structuredContent"]["topicId"], "topic_history",
            "{result}"
        );
        result["structuredContent"]["threads"].clone()
    }

    async fn read(&self, arguments: Value) -> Value {
        let result = self.call(arguments.clone()).await;
        assert_ne!(result["isError"], json!(true), "{arguments} -> {result}");
        result["structuredContent"].clone()
    }

    async fn rejected(&self, arguments: Value) {
        let result = self.call(arguments.clone()).await;
        assert_eq!(result["isError"], json!(true), "{arguments} -> {result}");
    }

    /// Follows `nextCursor` to exhaustion and returns every page.
    async fn pages(&self, mut arguments: Value) -> Vec<Value> {
        let mut pages = Vec::new();
        loop {
            let page = self.read(arguments.clone()).await;
            let next = page["nextCursor"].clone();
            assert_eq!(page["hasMore"], json!(!next.is_null()), "{page}");
            pages.push(page);
            if next.is_null() {
                return pages;
            }
            arguments["cursor"] = next;
            assert!(pages.len() < 2_000, "pagination did not terminate");
        }
    }
}

fn ids(response: &Value) -> Vec<String> {
    response["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["itemId"].as_str().unwrap().to_owned())
        .collect()
}

/// Pages arrive newest first and each is chronological.
fn chronological_ids(pages: &[Value]) -> Vec<String> {
    pages.iter().rev().flat_map(ids).collect()
}

fn items_bytes(response: &Value) -> usize {
    response["items"].to_string().len()
}

#[tokio::test]
async fn query_and_browsing_reach_items_older_than_one_scan() {
    let fx = fixture().await;
    let all = fx.seed_dialog(502, |n| {
        if n == 1 {
            "Keep the NEEDLE constraint".to_owned()
        } else {
            format!("message {n}")
        }
    });

    let first = fx.read(json!({ "query": "needle" })).await;
    assert_eq!(first["items"], json!([]));
    assert_eq!(first["hasMore"], json!(true));
    assert!(first["nextCursor"].is_string());
    assert_eq!(
        first["scanned"],
        json!({ "itemCount": 500, "oldestPosition": 3, "newestPosition": 502 })
    );
    assert!(first.get("totalMatched").is_none());

    let pages = fx.pages(json!({ "query": "needle" })).await;
    assert_eq!(pages.len(), 2);
    assert_eq!(chronological_ids(&pages), ["m0001"]);
    assert_eq!(pages[1]["scanned"]["itemCount"], json!(2));

    let browsed = fx.pages(json!({ "maxBytes": 24000 })).await;
    assert!(browsed.iter().all(|page| items_bytes(page) <= 24000));
    assert_eq!(chronological_ids(&browsed), all);
}

#[tokio::test]
async fn tool_calls_do_not_consume_the_scan_and_matching_stays_unicode_aware() {
    let fx = fixture().await;
    fx.seed([fx.user("keyword", "Never use the ÉCLAIR cache")]);
    fx.seed((0..500).map(|n| fx.tool_call(&format!("tool{n}"), "output")));

    let page = fx.read(json!({ "query": "éclair" })).await;
    assert_eq!(ids(&page), ["keyword"]);
    assert_eq!(page["hasMore"], json!(false));
    assert_eq!(page["scanned"]["itemCount"], json!(1));
}

#[tokio::test]
async fn one_call_loads_a_bounded_amount_of_payload() {
    let fx = fixture().await;
    let filler = "x".repeat(100_000);
    fx.seed_dialog(30, |n| {
        if n == 1 {
            format!("NEEDLE {filler}")
        } else {
            filler.clone()
        }
    });

    let first = fx.read(json!({ "query": "needle" })).await;
    assert_eq!(first["items"], json!([]));
    assert_eq!(first["hasMore"], json!(true));
    assert!(first["scanned"]["itemCount"].as_u64().unwrap() < 30);

    let pages = fx.pages(json!({ "query": "needle" })).await;
    assert_eq!(chronological_ids(&pages), ["m0001"]);
    let hit = &pages.last().unwrap()["items"][0];
    assert_eq!(hit["truncated"], json!(true));
}

#[tokio::test]
async fn appends_during_pagination_neither_duplicate_nor_skip_items() {
    let fx = fixture().await;
    let original = fx.seed_dialog(40, |n| format!("message {n}"));
    let append = |prefix: &str| {
        fx.seed((0..5).map(|n| fx.user(&format!("{prefix}{n}"), "message appended")));
    };

    // Older direction.
    let mut arguments = json!({ "query": "message", "maxBytes": 700 });
    let mut pages = vec![fx.read(arguments.clone()).await];
    while let Some(cursor) = pages.last().unwrap()["nextCursor"].as_str() {
        arguments["cursor"] = json!(cursor);
        append(&format!("older-{}-", pages.len()));
        pages.push(fx.read(arguments.clone()).await);
    }
    assert!(pages.len() > 3);
    assert_eq!(chronological_ids(&pages), original);
    assert!(pages.iter().all(|page| page["snapshotPosition"] == 40));

    // Newer direction, continuing from a window around an early item.
    let snapshot_ids = chronological_ids(&fx.pages(json!({ "maxBytes": 24000 })).await);
    let window = fx.read(json!({ "itemId": "m0003" })).await;
    let mut arguments = json!({ "cursor": window["newerCursor"], "maxBytes": 700 });
    let mut seen = ids(&window);
    loop {
        let page = fx.read(arguments.clone()).await;
        assert_eq!(page["direction"], json!("newer"));
        seen.extend(ids(&page));
        append(&format!("newer-{}-", seen.len()));
        let Some(cursor) = page["nextCursor"].as_str() else {
            break;
        };
        arguments["cursor"] = json!(cursor);
    }
    assert_eq!(seen, snapshot_ids[2..]);
}

#[tokio::test]
async fn an_exact_item_returns_its_adjacent_correction_within_the_budget() {
    let fx = fixture().await;
    let proposal = "提案：\"quoted\"\n".repeat(2_000);
    fx.seed([
        fx.user("ask", "What should we do?"),
        fx.assistant("proposal", None, proposal.clone()),
        fx.tool_call("tool", "output"),
        fx.user("rejection", "不，不要这样做。Use the queue instead."),
        fx.assistant("ack", None, "Understood."),
    ]);

    let exact = fx.read(json!({ "itemId": "rejection" })).await;
    assert_eq!(ids(&exact), ["rejection"]);
    assert!(exact["olderCursor"].is_string());
    assert!(exact["newerCursor"].is_string());

    let pair = fx
        .read(json!({ "itemId": "proposal", "after": 1, "maxBytes": 2000 }))
        .await;
    assert_eq!(ids(&pair), ["proposal", "rejection"]);
    assert_eq!(pair["items"][0]["truncated"], json!(true));
    assert_eq!(
        pair["items"][1]["text"],
        json!("不，不要这样做。Use the queue instead.")
    );
    assert!(items_bytes(&pair) <= 2000, "{}", items_bytes(&pair));

    let around = fx
        .read(json!({ "itemId": "rejection", "before": 10, "after": 10 }))
        .await;
    assert_eq!(ids(&around), ["ask", "proposal", "rejection", "ack"]);
    assert!(around["olderCursor"].is_null());
    assert!(around["newerCursor"].is_null());
    assert!(items_bytes(&around) <= 16_000);

    // Too small for both: the neighbor is left to the continuation cursor.
    let narrow = fx
        .read(json!({ "itemId": "proposal", "after": 1, "maxBytes": 256 }))
        .await;
    assert_eq!(ids(&narrow), ["proposal"]);
    assert!(items_bytes(&narrow) <= 256);
    let next = fx.read(json!({ "cursor": narrow["newerCursor"] })).await;
    assert_eq!(ids(&next), ["rejection", "ack"]);

    for max_bytes in [256, 257, 301, 512, 999, 4096, 24_000] {
        for arguments in [
            json!({ "maxBytes": max_bytes }),
            json!({ "itemId": "proposal", "before": 3, "after": 3, "maxBytes": max_bytes }),
        ] {
            let response = fx.read(arguments).await;
            assert!(
                items_bytes(&response) <= max_bytes,
                "{max_bytes}: {response}"
            );
        }
    }
}

#[tokio::test]
async fn rewound_items_tool_output_and_secret_values_are_never_returned() {
    let fx = fixture().await;
    fx.seed([
        fx.user("kept-before", "kept before"),
        fx.assistant("rewound", Some(fx.worker_run.clone()), "rewound RETRACTED"),
        fx.tool_call("tool", "sk-super-secret-123"),
        TurnItem::SecretRequest {
            id: TurnItemId::new("secret"),
            thread_id: fx.worker.clone(),
            run_id: None,
            request_id: "secret-1".to_owned(),
            label: "API key".to_owned(),
            reason: "deploy".to_owned(),
            kind: None,
            delivery: SecretDeliveryMode::File,
            placeholder: None,
            url: None,
            fields: Vec::new(),
            ttl_seconds: 60,
            status: SecretRequestStatus::Saved,
            created_at: IsoDateTime::now(),
            resolved_at: None,
        },
        fx.user("kept-after", "kept after"),
    ]);
    {
        let db = fx.orch.db().lock().unwrap();
        let conn = db.connection();
        conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO provider_turn_bindings (run_id, session_id, rewound_to)
             VALUES (?1, 'session-history', 'run-earlier')",
            [fx.worker_run.as_str()],
        )
        .unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON").unwrap();
    }

    let browsed = fx.read(json!({})).await;
    assert_eq!(ids(&browsed), ["kept-before", "secret", "kept-after"]);
    assert_eq!(browsed["items"][1]["kind"], json!("secret_request"));
    assert!(!browsed.to_string().contains("sk-super-secret-123"));

    for query in ["sk-super-secret", "retracted"] {
        assert_eq!(fx.find(json!({ "query": query })).await, json!([]));
        assert_eq!(fx.read(json!({ "query": query })).await["items"], json!([]));
    }
    for hidden in ["rewound", "tool", "missing"] {
        let response = fx
            .read(json!({ "itemId": hidden, "before": 2, "after": 2 }))
            .await;
        assert_eq!(response["items"], json!([]), "{hidden}");
        assert!(response["olderCursor"].is_null() && response["newerCursor"].is_null());
    }
    let window = fx
        .read(json!({ "itemId": "secret", "before": 1, "after": 1 }))
        .await;
    assert_eq!(ids(&window), ["kept-before", "secret", "kept-after"]);
}

#[tokio::test]
async fn invalid_arguments_and_cursors_are_rejected_rather_than_adjusted() {
    let fx = fixture().await;
    fx.seed_dialog(10, |n| format!("message {n}"));
    let cursor = fx.read(json!({ "maxBytes": 256 })).await["nextCursor"].clone();
    assert!(cursor.is_string());
    let forged = |position: &str| json!({ "cursor": format!("{position}:{}", fx.worker) });

    for arguments in [
        json!({ "cursor": 3 }),
        json!({ "cursor": "3" }),
        json!({ "cursor": "" }),
        forged("older:0:-1"),
        forged("older:0:10"),
        forged("older:-1:10"),
        forged("older:11:10"),
        forged("older:5:11"),
        forged("older:+5:10"),
        forged("sideways:5:10"),
        json!({ "cursor": cursor, "threadId": fx.lead }),
        json!({ "cursor": cursor, "itemId": "m0001" }),
        json!({ "query": "message", "itemId": "m0001" }),
        json!({ "query": "  " }),
        json!({ "query": 5 }),
        json!({ "itemId": "" }),
        json!({ "itemId": "   " }),
        json!({ "itemId": null }),
        json!({ "before": 1 }),
        json!({ "itemId": "m0001", "before": 11 }),
        json!({ "itemId": "m0001", "after": 11 }),
        json!({ "itemId": "m0001", "after": -1 }),
        json!({ "itemId": "m0001", "after": "1" }),
        json!({ "maxBytes": "700" }),
        json!({ "maxBytes": -1 }),
        json!({ "maxBytes": 700.5 }),
        json!({ "maxBytes": 255 }),
        json!({ "maxBytes": 24001 }),
        json!({ "maxBytes": null }),
        json!({ "maxbytes": 700 }),
        json!({ "item_id": "m0001" }),
        json!({ "threadId": " " }),
        json!({ "threadId": "th_not_in_topic" }),
    ] {
        fx.rejected(arguments).await;
    }

    // Server-issued cursors and the display-only field Antigravity adds stay valid.
    let next = fx
        .read(json!({ "cursor": cursor, "toolSummary": "reading history" }))
        .await;
    assert!(!ids(&next).is_empty());
    let window = fx
        .read(json!({ "itemId": "m0005", "before": 10, "after": 0, "maxBytes": 24000 }))
        .await;
    fx.read(json!({ "cursor": window["newerCursor"] })).await;
    let oldest = fx.read(json!({ "itemId": "m0002" })).await;
    let older = fx.read(json!({ "cursor": oldest["olderCursor"] })).await;
    assert_eq!(ids(&older), ["m0001"]);
}

/// The returned item with `id`, which must be present.
fn item<'a>(response: &'a Value, id: &str) -> &'a Value {
    response["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["itemId"] == id)
        .unwrap_or_else(|| panic!("{id} missing: {response}"))
}

/// The excerpt keeps both ends of the original and fills the budget it was given.
fn assert_keeps_both_ends(response: &Value, id: &str, max_bytes: usize) {
    let item = item(response, id);
    let text = item["text"].as_str().unwrap();
    assert!(text.starts_with("NO"), "{max_bytes}: {response}");
    assert!(text.ends_with("STOP"), "{max_bytes}: {response}");
    assert_eq!(item["truncated"], json!(true));
    assert!(
        items_bytes(response) <= max_bytes,
        "{max_bytes}: {response}"
    );
}

#[tokio::test]
async fn escape_heavy_text_keeps_both_ends_within_the_budget() {
    let fx = fixture().await;
    let proposal = TurnItemId::generate().to_string();
    let correction = TurnItemId::generate().to_string();
    fx.seed([
        fx.assistant(&proposal, None, "do it"),
        fx.user(&correction, format!("NO{}STOP", "\n".repeat(30_000))),
    ]);

    for (arguments, max_bytes) in [
        (
            json!({ "itemId": proposal, "after": 1, "maxBytes": 700 }),
            700,
        ),
        (json!({ "query": "STOP", "maxBytes": 256 }), 256),
        (json!({ "itemId": correction, "maxBytes": 24_000 }), 24_000),
    ] {
        let response = fx.read(arguments).await;
        assert_keeps_both_ends(&response, &correction, max_bytes);
        assert!(items_bytes(&response) + 16 >= max_bytes, "{response}");
    }
}

#[tokio::test]
async fn excerpts_of_any_text_respect_the_budget() {
    let units = [
        "\n",
        "\\",
        "\"",
        "\u{1}\u{1f}\u{8}\u{c}\r\t",
        "中文内容",
        "🙂👩‍👩‍👧",
        "\u{7f}\u{2028}/é",
        "a中🙂\\\"\u{0}\n",
    ];
    for unit in units {
        let fx = fixture().await;
        let text = format!("NO{}STOP", unit.repeat(40_000 / unit.len()));
        fx.seed([fx.user("long", text)]);
        for max_bytes in [256, 257, 258, 259, 300, 401, 997, 4096, 24_000] {
            for arguments in [
                json!({ "maxBytes": max_bytes }),
                json!({ "query": "stop", "maxBytes": max_bytes }),
                json!({ "itemId": "long", "maxBytes": max_bytes }),
            ] {
                let response = fx.read(arguments).await;
                assert_keeps_both_ends(&response, "long", max_bytes);
                assert!(items_bytes(&response) + 16 >= max_bytes, "{response}");
            }
        }
    }
}

#[tokio::test]
async fn every_neighbor_is_either_shown_or_left_to_a_cursor() {
    let fx = fixture().await;
    let all: Vec<String> = (0..5).map(|_| TurnItemId::generate().to_string()).collect();
    fx.seed(
        all.iter()
            .map(|id| fx.user(id, format!("NO{}STOP", "\u{1}\n".repeat(2_000)))),
    );

    for max_bytes in (256..2_000).step_by(37) {
        let window = fx
            .read(json!({ "itemId": all[2], "before": 2, "after": 2, "maxBytes": max_bytes }))
            .await;
        let shown = ids(&window);
        for id in &shown {
            assert_keeps_both_ends(&window, id, max_bytes);
        }
        let mut covered = shown;
        if let Some(cursor) = window["olderCursor"].as_str() {
            let mut rest = chronological_ids(&fx.pages(json!({ "cursor": cursor })).await);
            rest.append(&mut covered);
            covered = rest;
        }
        if let Some(cursor) = window["newerCursor"].as_str() {
            let pages = fx.pages(json!({ "cursor": cursor })).await;
            covered.extend(pages.iter().flat_map(ids));
        }
        assert_eq!(covered, all, "{max_bytes}");
    }
}

#[tokio::test]
async fn an_oversized_item_is_loaded_alone_and_never_stalls_pagination() {
    let fx = fixture().await;
    let huge = format!("NO{}STOP", "x".repeat(3_000_000));
    fx.seed([
        fx.user("first", "NEEDLE before"),
        fx.assistant("huge", None, huge),
        fx.user("last", "after"),
    ]);

    let pages = fx.pages(json!({})).await;
    assert_eq!(pages.len(), 3);
    for (page, id) in pages.iter().zip(["last", "huge", "first"]) {
        assert_eq!(ids(page), [id]);
        assert_eq!(page["scanned"]["itemCount"], json!(1));
    }
    let found = fx.pages(json!({ "query": "needle" })).await;
    assert_eq!(chronological_ids(&found), ["first"]);

    // Exact lookup still works, and short neighbors are not crowded out by the anchor.
    let exact = fx
        .read(json!({ "itemId": "huge", "before": 1, "after": 1, "maxBytes": 2000 }))
        .await;
    assert_eq!(ids(&exact), ["first", "huge", "last"]);
    assert_keeps_both_ends(&exact, "huge", 2000);

    // An oversized neighbor is left to the cursor, which returns it.
    let window = fx.read(json!({ "itemId": "last", "before": 2 })).await;
    assert_eq!(ids(&window), ["last"]);
    let older = fx.read(json!({ "cursor": window["olderCursor"] })).await;
    assert_eq!(ids(&older), ["huge"]);
}

#[tokio::test]
async fn neighbors_share_a_bounded_payload_allowance() {
    let fx = fixture().await;
    let all: Vec<String> = (0..21).map(|n| format!("big{n:02}")).collect();
    fx.seed(all.iter().map(|id| fx.user(id, "y".repeat(500_000))));

    let window = fx
        .read(json!({ "itemId": "big10", "before": 10, "after": 10, "maxBytes": 24000 }))
        .await;
    // Four 500 kB neighbors fit the 2 MiB allowance, the following side first.
    assert_eq!(ids(&window), all[8..13]);
    let older = fx.read(json!({ "cursor": window["olderCursor"] })).await;
    assert_eq!(ids(&older), ["big07"]);
    let newer = fx.read(json!({ "cursor": window["newerCursor"] })).await;
    assert_eq!(ids(&newer), ["big13"]);
}

#[tokio::test]
async fn a_neighbor_too_long_for_the_output_still_spends_the_payload_allowance() {
    let fx = fixture().await;
    // Large to load but short to show: `code` is stored and never rendered.
    let bulky_metadata = TurnItem::Error {
        id: TurnItemId::new("before"),
        thread_id: fx.worker.clone(),
        run_id: None,
        message: "short".to_owned(),
        code: Some("c".repeat(1_000_000)),
        retryable: false,
        created_at: IsoDateTime::now(),
    };
    fx.seed([
        bulky_metadata,
        fx.user("anchor", "do it"),
        fx.user("after", "z".repeat(1_500_000)),
    ]);

    // The preceding neighbor would fit the output, but loading the following one has
    // already used too much of the allowance to load it as well.
    for max_bytes in [256, 400] {
        let window = fx
            .read(json!({ "itemId": "anchor", "before": 1, "after": 1, "maxBytes": max_bytes }))
            .await;
        assert_eq!(ids(&window), ["anchor"], "{max_bytes}");
        for (cursor, id) in [("olderCursor", "before"), ("newerCursor", "after")] {
            let page = fx.read(json!({ "cursor": window[cursor] })).await;
            assert_eq!(ids(&page), [id]);
        }
    }
}

#[tokio::test]
async fn reading_a_finished_worker_result_does_not_acknowledge_it() {
    let fx = fixture().await;
    fx.seed([fx.assistant("result", Some(fx.worker_run.clone()), "All done")]);
    fx.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: fx.worker.clone(),
            run_id: fx.worker_run.clone(),
            native_turn_id: None,
            summary: Some("settled migration".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let state = || {
        let db = fx.orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT t.status, t.observed_by_parent_run_id, t.notification_disposed_at,
                        d.delivery_json, total_changes()
                 FROM delegated_tasks t
                 LEFT JOIN delegated_completion_delivery d ON d.task_id = t.task_id
                 WHERE t.task_id = ?1",
                [fx.task_id.as_str()],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .unwrap()
    };
    let before = state();
    assert_eq!(before.0, "completed");

    let cards = fx.find(json!({ "query": "migration" })).await;
    assert_eq!(cards[0]["threadId"], json!(fx.worker));
    assert_eq!(cards[0]["snippet"], "settled migration");
    assert_eq!(ids(&fx.read(json!({})).await), ["result"]);
    fx.read(json!({ "query": "done" })).await;
    fx.read(json!({ "itemId": "result", "before": 1, "after": 1 }))
        .await;

    assert_eq!(state(), before);
}

#[tokio::test]
async fn queued_message_promotion_preserves_history_cursor_coverage_and_display_order() {
    let fx = fixture().await;
    // Start the worker run so the next user message queues rather than starting immediately.
    fx.orch
        .ingest_provider_event(ProviderEvent::TurnStarted {
            thread_id: fx.worker.clone(),
            run_id: fx.worker_run.clone(),
            native_turn_id: Some("nt_worker".to_owned()),
            started_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    // Item 1 (ordinal 1, history_seq 1): opening message of the active run.
    fx.seed([fx.user("m0001", "initial task")]);

    // Item 2 (ordinal 2, history_seq 2): user message belonging to a queued run.
    let queued_run = RunId::generate();
    let accepted = fx
        .orch
        .dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: fx.worker.clone(),
                run_id: queued_run.clone(),
                text: "queued human correction".to_owned(),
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
        .status;
    assert_eq!(accepted, CommandReceiptStatus::Accepted);

    let (queued_item_id, queued_initial_ord, queued_initial_seq): (String, i64, i64) = {
        let db = fx.orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT id, ordinal, history_seq FROM turn_items
                 WHERE thread_id = ?1 AND run_id = ?2 AND item_type = 'user_message'",
                rusqlite::params![fx.worker.as_str(), queued_run.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
    };
    assert_eq!((queued_initial_ord, queued_initial_seq), (2, 2));

    // Items 3..=502: 500 filler messages matching the exact 502-item reproduction from #235.
    fx.seed((3..=502).map(|n| {
        let id = format!("m{n:04}");
        if n % 2 == 0 {
            fx.assistant(&id, Some(fx.worker_run.clone()), format!("message {n}"))
        } else {
            fx.user(&id, format!("message {n}"))
        }
    }));

    // 1. Empty first query page establishes snapshot 502 with continuation boundary 3.
    let first_query = fx.read(json!({ "query": "queued human correction" })).await;
    assert_eq!(first_query["items"], json!([]));
    assert_eq!(first_query["hasMore"], json!(true));
    assert_eq!(first_query["snapshotPosition"], json!(502));
    assert_eq!(
        first_query["scanned"],
        json!({ "itemCount": 500, "oldestPosition": 3, "newestPosition": 502 })
    );
    let query_cursor = first_query["nextCursor"].clone();
    assert!(query_cursor.is_string());

    // Capture an older-direction browse cursor and an exact-item neighbor window before promotion.
    let older_page1 = fx.read(json!({ "maxBytes": 1200 })).await;
    assert_eq!(older_page1["snapshotPosition"], json!(502));
    let older_cursor = older_page1["nextCursor"].clone();
    assert!(older_cursor.is_string());

    let window_before_promo = fx.read(json!({ "itemId": "m0003" })).await;
    assert_eq!(window_before_promo["snapshotPosition"], json!(502));
    let window_older_cursor = window_before_promo["olderCursor"].clone();
    let window_newer_cursor = window_before_promo["newerCursor"].clone();
    assert!(window_older_cursor.is_string() && window_newer_cursor.is_string());

    // 2. Promote the queued run by settling the active run (#219 moves ordinal -> 503).
    fx.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: fx.worker.clone(),
            run_id: fx.worker_run.clone(),
            native_turn_id: Some("nt_worker".to_owned()),
            summary: Some("done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let (promoted_ord, promoted_seq): (i64, i64) = {
        let db = fx.orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT ordinal, history_seq FROM turn_items WHERE id = ?1",
                [queued_item_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
    };
    assert!(
        promoted_ord > 502,
        "display ordinal must move to end on promotion (#219), got {promoted_ord}"
    );
    assert_eq!(
        promoted_seq, 2,
        "immutable history_seq must not move on promotion (#235)"
    );

    // Persisted display ordering (#219) still places the promoted user message at the end.
    {
        let db = fx.orch.db().lock().unwrap();
        let display_items = ProjectionStore::list_turn_items(db.connection(), &fx.worker).unwrap();
        let last_id = match display_items.last().unwrap() {
            TurnItem::UserMessage { id, .. } => id.as_str(),
            other => panic!("expected promoted user message last, got {other:?}"),
        };
        assert_eq!(last_id, queued_item_id);
    }

    // Also append a new message after promotion to confirm snapshot upper bounds stay enforced.
    fx.seed([fx.user("m_post_promo", "queued human correction appended later")]);

    // 3. Continuing the empty query cursor MUST find the promoted correction exactly once.
    let second_query = fx
        .read(json!({ "query": "queued human correction", "cursor": query_cursor }))
        .await;
    assert_eq!(ids(&second_query), [queued_item_id.clone()]);
    assert_eq!(second_query["items"][0]["position"], json!(2));
    assert_eq!(second_query["hasMore"], json!(false));
    assert_eq!(second_query["snapshotPosition"], json!(502));
    assert_eq!(second_query["scanned"]["itemCount"], json!(2));

    // 4. Continuing the pre-promotion older browse cursor covers all 502 snapshot items once.
    let mut expected_snapshot: Vec<String> = Vec::with_capacity(502);
    expected_snapshot.push("m0001".to_owned());
    expected_snapshot.push(queued_item_id.clone());
    expected_snapshot.extend((3..=502).map(|n| format!("m{n:04}")));

    let mut older_pages = vec![older_page1];
    let mut next_older = older_cursor;
    while !next_older.is_null() {
        let page = fx
            .read(json!({ "cursor": next_older, "maxBytes": 24_000 }))
            .await;
        assert_eq!(page["snapshotPosition"], json!(502));
        next_older = page["nextCursor"].clone();
        older_pages.push(page);
    }
    assert_eq!(chronological_ids(&older_pages), expected_snapshot);

    // 5. Continuing both cursors from the pre-promotion exact-item window covers every snapshot
    // item exactly once (promoted item appears in olderCursor, not duplicated in newerCursor,
    // and post-promotion append stays outside snapshot 502).
    let older_from_window = fx
        .pages(json!({ "cursor": window_older_cursor, "maxBytes": 24_000 }))
        .await;
    assert_eq!(
        chronological_ids(&older_from_window),
        ["m0001", queued_item_id.as_str()]
    );
    let newer_from_window = fx
        .pages(json!({ "cursor": window_newer_cursor, "maxBytes": 24_000 }))
        .await;
    let newer_ids: Vec<String> = newer_from_window.iter().flat_map(ids).collect();
    assert_eq!(newer_ids, expected_snapshot[3..]);

    // 6. Verify newer pagination when a second queued run is promoted mid-pagination.
    let second_queued_run = RunId::generate();
    assert_eq!(
        fx.orch
            .dispatch_with_session(
                OrchestrationCommand::RunSendMessage {
                    command_id: CommandId::generate(),
                    thread_id: fx.worker.clone(),
                    run_id: second_queued_run.clone(),
                    text: "second queued correction".to_owned(),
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
    let second_queued_item_id: String = {
        let db = fx.orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT id FROM turn_items
                 WHERE thread_id = ?1 AND run_id = ?2 AND item_type = 'user_message'",
                rusqlite::params![fx.worker.as_str(), second_queued_run.as_str()],
                |row| row.get(0),
            )
            .unwrap()
    };
    fx.seed((1..=4).map(|n| fx.assistant(&format!("tail{n}"), Some(queued_run.clone()), "tail")));

    // Window around m_post_promo gives a newerCursor that includes second_queued_item_id and tail1..4.
    let anchor_post = fx.read(json!({ "itemId": "m_post_promo" })).await;
    let snap2 = anchor_post["snapshotPosition"].as_i64().unwrap();
    let first_newer = fx
        .read(json!({ "cursor": anchor_post["newerCursor"], "maxBytes": 256 }))
        .await;
    assert_eq!(first_newer["direction"], json!("newer"));
    assert_eq!(first_newer["snapshotPosition"], json!(snap2));
    assert_eq!(ids(&first_newer), [second_queued_item_id.clone()]);

    // Promote second_queued_run mid-newer-pagination; rest of the snapshot continues cleanly.
    fx.orch
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: fx.worker.clone(),
            run_id: queued_run.clone(),
            native_turn_id: None,
            summary: Some("queued done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    let mut rest_newer = ids(&first_newer);
    let mut cur = first_newer["nextCursor"].clone();
    while !cur.is_null() {
        let page = fx.read(json!({ "cursor": cur, "maxBytes": 24_000 })).await;
        assert_eq!(page["direction"], json!("newer"));
        assert_eq!(page["snapshotPosition"], json!(snap2));
        rest_newer.extend(ids(&page));
        cur = page["nextCursor"].clone();
    }
    assert_eq!(
        rest_newer,
        [
            second_queued_item_id.as_str(),
            "tail1",
            "tail2",
            "tail3",
            "tail4"
        ]
    );

    // Exact lookup of the promoted item still works and neighbors follow immutable history_seq.
    let exact_promoted = fx
        .read(json!({ "itemId": queued_item_id, "before": 1, "after": 1 }))
        .await;
    assert_eq!(
        ids(&exact_promoted),
        ["m0001", queued_item_id.as_str(), "m0003"]
    );
}

#[tokio::test]
async fn thread_find_ranks_and_combines_link_path_and_archive_filters() {
    let fx = fixture().await;
    let mut change = fx.tool_call("file-change", "hidden");
    if let TurnItem::ToolCall { input, .. } = &mut change {
        *input = json!({"changes": [{"path": "/worktree/src/ui/Sidebar.tsx"}]});
    }
    let mut streaming = fx.assistant("draft", None, "unpublished");
    if let TurnItem::AssistantMessage { streaming, .. } = &mut streaming {
        *streaming = true;
    }
    fx.seed([change, streaming]);
    assert_eq!(fx.find(json!({"query":"unpublished"})).await, json!([]));
    fx.seed([fx.assistant("draft", None, "published published published")]);
    {
        let db = fx.orch.db().lock().unwrap();
        db.connection().execute_batch("
            UPDATE threads SET title='Published with much more unrelated text' WHERE id='th_history_lead';
            UPDATE threads SET archived_at='2026-12-31' WHERE id='th_history_worker';
            INSERT INTO thread_issues(thread_id,forge,host,repository,number,url,display_key,title,state,source,linked_at)
            VALUES ('th_history_worker','github','github.com','a/b',230,'url','#230','sidebar polish','open','manual','t');
            INSERT INTO thread_pull_requests(thread_id,host,repository,number,url,source,linked_at,snapshot_json)
            VALUES ('th_history_worker','github.com','a/b',199,'url','manual','t',json_object('title','Compact sidebar')),
                   ('th_history_worker','github.com','a/b',200,'url','stack-dismissed','t',NULL);
        ").unwrap();
    }
    let cards = fx.find(json!({"query":"published"})).await;
    assert_eq!(cards[0]["threadId"], json!(fx.worker), "{cards}");
    assert_eq!(cards[1]["role"], "lead");
    let query = json!({
        "query":"PR #199", "filePath":"src/ui/Sidebar.tsx",
        "issueNumber":230, "prNumber":199
    });
    let cards = fx.find(query.clone()).await;
    assert_eq!(cards.as_array().unwrap().len(), 1, "{cards}");
    assert_eq!(cards[0]["threadId"], json!(fx.worker));
    assert_eq!(cards[0]["role"], "worker");
    assert_eq!(cards[0]["prNumbers"], json!([199]));
    assert_eq!(cards[0]["issueNumbers"], json!([230]));
    assert_eq!(cards[0]["snippet"], "PR #199 Compact sidebar");
    for (field, mismatch) in [
        ("issueNumber", json!(231)),
        ("prNumber", json!(200)),
        ("filePath", json!("bar.tsx")),
        ("includeArchived", json!(false)),
        ("query", json!("NEAR( * : \"")),
    ] {
        let mut args = query.clone();
        args[field] = mismatch;
        assert_eq!(fx.find(args).await, json!([]), "{field}");
    }
    assert_eq!(
        fx.find(json!({"query":"sidebar"}))
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        fx.find(json!({"limit":1})).await.as_array().unwrap().len(),
        1
    );
    for args in [
        json!({"query":"bad\0query"}),
        json!({"query":"a".repeat(1025)}),
        json!({"prNumber":-1}),
    ] {
        let result = fx.invoke("cgear_topic_thread_find", args).await;
        assert_eq!(result["isError"], true, "{result}");
    }
}

#[tokio::test]
async fn memory_list_filters_before_ranked_pagination() {
    let fx = fixture().await;
    {
        let db = fx.orch.db().lock().unwrap();
        db.connection().execute_batch("
            INSERT INTO topic_memory_entries(id,topic_id,slug,kind,content,author,project_id,created_at,updated_at,review_after,status)
            VALUES ('1','topic_history','one','decision','compact compact compact','lead',NULL,'t','1','2000-01-01','active'),
                   ('2','topic_history','two','fact','compact with lots of other words','lead','proj_history','t','2','2099-01-01','active'),
                   ('3','topic_history','three','decision','compact','lead',NULL,'t','3',NULL,'superseded');
        ").unwrap();
    }
    for (args, total, slug) in [
        (json!({"query":"compact","limit":1}), 2, "one"),
        (json!({"query":"compact","limit":1,"offset":1}), 2, "two"),
        (
            json!({"query":"compact","scope":"topic","needsReview":true}),
            1,
            "one",
        ),
        (
            json!({"scope":"project","kind":"fact","needsReview":false}),
            1,
            "two",
        ),
        (
            json!({"status":"all","kind":"decision","needsReview":false}),
            1,
            "three",
        ),
    ] {
        let result = fx.invoke("cgear_topic_memory_list", args).await;
        let page = &result["structuredContent"];
        assert_eq!(page["total"], total, "{result}");
        assert_eq!(page["entries"][0]["slug"], slug);
    }
}

#[tokio::test]
async fn thread_find_caps_cards_after_filtering_and_deduplication() {
    let fx = fixture().await;
    fx.seed((0..30).map(|n| fx.assistant(&format!("item-{n}"), None, "unique unique unique")));
    {
        let db = fx.orch.db().lock().unwrap();
        db.connection()
            .execute_batch(
                "WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<30)
                 INSERT INTO threads(id,project_id,title,parent_thread_id,created_by,creation_source,
                                     provider_instance_id,model_selection_json,runtime_mode,interaction_mode,
                                     root_thread_id,status,created_at,updated_at)
                 SELECT 'extra-' || n,project_id,'unique match ' || n,parent_thread_id,created_by,creation_source,
                        provider_instance_id,model_selection_json,runtime_mode,interaction_mode,
                        root_thread_id,status,created_at,updated_at FROM threads,numbers WHERE id='th_history_worker';",
            )
            .unwrap();
    }
    let default = fx.find(json!({"query":"unique"})).await;
    assert_eq!(default.as_array().unwrap().len(), 10);
    assert_eq!(default[0]["threadId"], json!(fx.worker));
    let capped = fx.find(json!({"query":"unique","limit":100})).await;
    assert_eq!(capped.as_array().unwrap().len(), 25);
    assert_ne!(capped[1]["threadId"], json!(fx.worker));
}
