use cgear_contracts::*;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, topic_dream::*};
use serde_json::{Value, json};

const EMPTY: &str = r#"{"extract":[],"consolidate":[],"prune":[],"promote":[]}"#;

fn id() -> TopicId {
    TopicId::new("topic")
}

async fn send(orch: &Orchestrator, mut cmd: Value) -> CommandReceiptStatus {
    cmd["topicId"] = json!("topic");
    cmd["commandId"] = json!(CommandId::generate());
    orch.dispatch(serde_json::from_value(cmd).unwrap())
        .await
        .unwrap()
        .status
}

async fn setup() -> Orchestrator {
    let orch = Orchestrator::new(
        Database::open_in_memory().unwrap(),
        OrchestratorConfig::default(),
    );
    assert_eq!(
        send(
            &orch,
            json!({"type":"topicCreate","title":"Demo","slug":"demo","leadThreadId":"lead",
        "providerInstanceId":"pi","modelSelection":{"instanceId":"pi","model":"test","options":[]}})
        )
        .await,
        CommandReceiptStatus::Accepted
    );
    orch
}

fn sql(orch: &Orchestrator, query: &str) {
    orch.db()
        .lock()
        .unwrap()
        .connection()
        .execute_batch(query)
        .unwrap();
}

fn seed_turns(orch: &Orchestrator, n: usize) {
    sql(
        orch,
        &format!(
            r#"
        WITH RECURSIVE turns(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM turns WHERE i<{n})
        INSERT INTO runs(id,thread_id,ordinal,status,provider_instance_id,model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,requested_at)
        SELECT 'r'||i,'lead',i,'completed','pi','{{}}','approval-required','default','user','client','2026-01-01T01:00:00Z' FROM turns;
        INSERT INTO turn_items(id,thread_id,run_id,ordinal,history_seq,item_type,payload_json,created_at,updated_at)
        SELECT 'm'||ordinal,'lead',id,ordinal,ordinal,'user_message',json_object('createdBy','user','text','turn '||ordinal),requested_at,requested_at FROM runs;"#
        ),
    );
}

fn seed_workers(orch: &Orchestrator) {
    sql(
        orch,
        r#"INSERT INTO threads (id,title,created_by,creation_source,provider_instance_id,model_selection_json,runtime_mode,interaction_mode,root_thread_id,parent_thread_id,status,created_at,updated_at)
        SELECT 'worker','worker','agent','mcp',provider_instance_id,model_selection_json,runtime_mode,interaction_mode,'lead','lead','idle',created_at,updated_at FROM threads WHERE id='lead';
        WITH RECURSIVE tasks(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM tasks WHERE i<5)
        INSERT INTO delegated_tasks(task_id,parent_thread_id,parent_run_id,child_thread_id,title,model_selection_json,runtime_mode,interaction_mode,work_state,status,summary,created_at,updated_at,completed_at)
        SELECT 'task'||i,'lead','r1','worker','Work','{}','approval-required','default','completed','completed','Result '||i,'2026-01-01','2026-01-02','2026-01-02T12:34:56Z' FROM tasks;"#,
    );
}

async fn manual(orch: &Orchestrator) -> Dream {
    assert_eq!(
        send(orch, json!({"type":"topicDreamNow"})).await,
        CommandReceiptStatus::Accepted
    );
    claim(orch, &id()).unwrap().unwrap()
}

#[tokio::test]
async fn gates_and_single_flight_cover_manual_and_automatic_claims() {
    let orch = setup().await;
    seed_turns(&orch, 10);
    let blocked = || assert!(claim(&orch, &id()).unwrap().is_none());
    blocked();
    sql(
        &orch,
        "UPDATE topics SET created_at='2020-01-01T00:00:00Z'; UPDATE runs SET created_by='agent' WHERE ordinal=10",
    );
    blocked();
    sql(
        &orch,
        "UPDATE runs SET created_by='user'; UPDATE threads SET status='running'",
    );
    blocked();
    sql(
        &orch,
        "UPDATE threads SET status='idle'; UPDATE topics SET automation_paused=1",
    );
    blocked();
    assert_eq!(
        send(
            &orch,
            json!({"type":"topicUpdate","automationPaused":false,"autoDreamEnabled":false})
        )
        .await,
        CommandReceiptStatus::Accepted
    );
    blocked();
    assert!(candidates(&orch, true).unwrap().is_empty());
    let job = manual(&orch).await;
    assert_eq!(
        send(&orch, json!({"type":"topicDreamNow"})).await,
        CommandReceiptStatus::Rejected
    );
    blocked();
    assert!(complete(&orch, job, "{}", |_| None).is_err());
    mark_failed(&orch, None).unwrap();
    let topic = orch.get_topic_shell(&id()).unwrap().unwrap();
    assert_eq!(topic.last_dream_run_ordinal, 0);
    assert_eq!(topic.last_dream_at, None);
    assert_eq!(topic.dream_state, Some(TopicDreamState::Failed));
    sql(
        &orch,
        "UPDATE topics SET auto_dream_enabled=1,dream_state=NULL",
    );
    assert_eq!(candidates(&orch, true).unwrap(), vec![id()]);
    let job = claim(&orch, &id()).unwrap().unwrap();
    blocked();
    complete(&orch, job, EMPTY, |_| None).unwrap();
    let topic = orch.get_topic_shell(&id()).unwrap().unwrap();
    assert_eq!(topic.last_dream_run_ordinal, 10);
    assert!(topic.last_dream_at.is_some());
    blocked();
    sql(
        &orch,
        "UPDATE topics SET last_dream_at='2020-01-02T00:00:00Z'",
    );
    blocked();
    seed_workers(&orch);
    sql(
        &orch,
        "UPDATE delegated_tasks SET status='running',completed_at=NULL WHERE task_id='task5'",
    );
    blocked();
    sql(
        &orch,
        "UPDATE delegated_tasks SET status='completed',completed_at='2026-01-03T00:00:00Z'; UPDATE threads SET status='running' WHERE id='worker'",
    );
    blocked();
    sql(&orch, "UPDATE threads SET status='idle'");
    let job = claim(&orch, &id()).unwrap().unwrap();
    let data: Value = serde_json::from_str(&job.input().unwrap()).unwrap();
    assert_eq!(data["sources"].as_array().unwrap().len(), 5);
    assert_eq!(data["sources"][0]["outcome"], "completed");
    complete(&orch, job, EMPTY, |_| None).unwrap();
    sql(
        &orch,
        "UPDATE topics SET last_dream_at='2020-01-02T00:00:00Z'",
    );
    blocked();
}

#[tokio::test]
async fn consolidation_anchors_changes_and_audits_human_promotions() {
    let orch = setup().await;
    seed_turns(&orch, 1);
    seed_workers(&orch);
    for slug in [
        "locked",
        "keep",
        "duplicate",
        "expired",
        "accept",
        "dismiss",
        "fresh",
        "closed",
    ] {
        assert_eq!(send(&orch,json!({"type":"topicMemoryUpsert","slug":slug,"kind":"constraint",
            "author":"user","locked":slug=="locked","content":if slug=="closed" {"Rule org/repo#19"} else {"Unrelated rule"},
            "reviewAfter":if ["expired","locked"].contains(&slug) {"2020-01-01"} else {"2100-01-01"}})).await,CommandReceiptStatus::Accepted);
    }
    sql(
        &orch,
        r#"INSERT INTO delegated_task_contexts
        SELECT task_id,child_thread_id,parent_thread_id,json_object('constraints',json((SELECT json_group_array(json_object('entryId',id,'injected',1)) FROM topic_memory_entries))),updated_at FROM delegated_tasks;
        INSERT INTO thread_issues VALUES ('worker','github','github.com','org/repo',19,'https://github.com/org/repo/issues/19','#19','Fix','closed','agent','2026-01-01');
"#,
    );
    let edit = |slug: &str| json!({"slug":slug,"kind":"constraint","summary":"Short","content":"New 2026-01-01","sources":[0]});
    let mut merge = edit("keep");
    merge["merge"] = json!(["duplicate", "locked"]);
    let plan = json!({"extract":[edit("new"),edit("locked")],"consolidate":[merge],
        "prune":["expired","locked","fresh","closed"],"promote":["locked","accept","dismiss"]});
    complete(&orch, manual(&orch).await, &plan.to_string(), |_| None).unwrap();
    let detail = orch.get_topic_detail(&id()).unwrap().unwrap();
    let entry = |slug: &str| {
        detail
            .memory_entries
            .iter()
            .find(|e| e.slug == slug)
            .unwrap()
    };
    assert_eq!(
        entry("new").source_anchors[0].message_id.as_deref(),
        Some("m1")
    );
    assert_eq!(entry("keep").summary, "Short");
    assert_eq!(entry("locked").revision, 1);
    assert_eq!(entry("locked").status, TopicMemoryStatus::Active);
    assert_eq!(entry("fresh").status, TopicMemoryStatus::Active);
    for slug in ["expired", "duplicate", "closed"] {
        assert_eq!(entry(slug).status, TopicMemoryStatus::Superseded);
        assert_eq!(
            orch.list_topic_memory_history(&entry(slug).id)
                .unwrap()
                .len(),
            2
        );
    }
    assert_eq!(detail.memory_promotion_ids.len(), 2);
    for slug in ["dismiss", "accept"] {
        let e = entry(slug);
        assert!(!e.locked);
        let cmd = json!({"type":"topicMemoryPromotionReview","entryId":e.id,"expectedRevision":e.revision,"accept":slug=="accept"});
        assert_eq!(
            send(&orch, cmd.clone()).await,
            CommandReceiptStatus::Accepted
        );
        assert_eq!(send(&orch, cmd).await, CommandReceiptStatus::Rejected);
    }
    complete(
        &orch,
        manual(&orch).await,
        r#"{"extract":[],"consolidate":[],"prune":[],"promote":["dismiss"]}"#,
        |_| None,
    )
    .unwrap();
    let detail = orch.get_topic_detail(&id()).unwrap().unwrap();
    assert!(detail.memory_promotion_ids.is_empty());
    let accepted = detail
        .memory_entries
        .iter()
        .find(|e| e.slug == "accept")
        .unwrap();
    assert!(accepted.locked);
    assert_eq!(accepted.injection_scope, TopicMemoryInjectionScope::Always);
    assert_eq!(accepted.author, TopicMemoryAuthor::User);
    assert_eq!(
        orch.list_topic_memory_history(&accepted.id).unwrap().len(),
        2
    );
}

#[tokio::test]
async fn incremental_batches_do_not_advance_past_unseen_turns_or_concurrent_edits() {
    let orch = setup().await;
    seed_turns(&orch, 40);
    let job = manual(&orch).await;
    assert_eq!(send(&orch,json!({"type":"topicMemoryUpsert","slug":"changed","kind":"fact","content":"Human edit","author":"user","locked":true})).await,CommandReceiptStatus::Accepted);
    assert!(complete(&orch, job, EMPTY, |_| None).is_err());
    mark_failed(&orch, Some(&id())).unwrap();
    let job = manual(&orch).await;
    assert!(job.input().unwrap().contains("turn 1\""));
    complete(&orch, job, EMPTY, |_| None).unwrap();
    assert_eq!(
        orch.get_topic_shell(&id())
            .unwrap()
            .unwrap()
            .last_dream_run_ordinal,
        32
    );
    let job = manual(&orch).await;
    let input = job.input().unwrap();
    assert!(input.contains("turn 33\"") && !input.contains("turn 32\""));
    complete(&orch, job, EMPTY, |_| None).unwrap();
    assert_eq!(
        orch.get_topic_shell(&id())
            .unwrap()
            .unwrap()
            .last_dream_run_ordinal,
        40
    );
}

#[tokio::test]
async fn failed_history_write_rolls_back_memory_settlements_and_cursor() {
    let orch = setup().await;
    seed_turns(&orch, 1);
    seed_workers(&orch);
    let job = manual(&orch).await;
    sql(
        &orch,
        "CREATE TRIGGER reject_history BEFORE INSERT ON topic_memory_history
                BEGIN SELECT RAISE(ABORT, 'simulated history failure'); END;",
    );
    let plan = r#"{"extract":[{"slug":"preference","kind":"constraint","summary":"User preference",
        "content":"Use local fixtures","sources":[0]}],"consolidate":[],"prune":[],"promote":[]}"#;
    let error = complete(&orch, job, plan, |_| None).unwrap_err();
    assert!(format!("{error:#}").contains("simulated history failure"));
    mark_failed(&orch, Some(&id())).unwrap();
    let detail = orch.get_topic_detail(&id()).unwrap().unwrap();
    assert!(detail.memory_entries.is_empty());
    assert_eq!(detail.topic.last_dream_run_ordinal, 0);
    assert_eq!(detail.topic.last_dream_at, None);
    let retry = manual(&orch).await;
    assert!(retry.input().unwrap().contains("Result 5"));
    sql(&orch, "DROP TRIGGER reject_history");
    complete(&orch, retry, plan, |_| None).unwrap();
    let detail = orch.get_topic_detail(&id()).unwrap().unwrap();
    assert_eq!(detail.memory_entries.len(), 1);
    assert_eq!(detail.topic.last_dream_run_ordinal, 1);
}

#[tokio::test]
async fn topic_dream_pruning_resolves_bare_numbers_against_the_bound_repository() {
    let orch = setup().await;
    sql(
        &orch,
        r#"
        INSERT INTO projects(id,title,workspace_root,created_at,updated_at)
            VALUES('project-a','A','/fixture/a','2026-01-01','2026-01-01');
        INSERT INTO topic_projects(topic_id,project_id,is_primary,added_at)
            VALUES('topic','project-a',1,'2026-01-01');
        INSERT INTO thread_issues VALUES
            ('lead','github','github.com','org/A',19,'https://github.com/org/A/issues/19','#19','Open','open','agent','2026-01-01'),
            ('lead','github','github.com','org/B',19,'https://github.com/org/B/issues/19','#19','Closed','closed','agent','2026-01-01'),
            ('lead','github','elsewhere.test','org/A',19,'https://elsewhere.test/org/A/issues/19','#19','Other host','closed','agent','2026-01-01');
        INSERT INTO thread_pull_requests(thread_id,host,repository,number,url,source,linked_at,snapshot_json)
            VALUES('lead','github.com','org/A',20,'https://github.com/org/A/pull/20','manual','2026-01-01','{"pullRequest":{"state":"merged"}}');
    "#,
    );
    for (slug, reference) in [
        ("open", "issue #19"),
        ("qualified-open", "org/A#19"),
        ("external", "org/B#19"),
        ("merged", "PR #20"),
        ("full-url", "https://github.com/org/B/issues/19"),
    ] {
        let cmd = json!({"type":"topicMemoryUpsert","slug":slug,"kind":"fact","author":"user","content":reference});
        assert_eq!(send(&orch, cmd).await, CommandReceiptStatus::Accepted);
    }
    let plan = r#"{"extract":[],"consolidate":[],"prune":["open","qualified-open","external","merged","full-url"],"promote":[]}"#;
    complete(&orch, manual(&orch).await, plan, |root| {
        assert_eq!(root, "/fixture/a");
        Some(Repository {
            host: "github.com".into(),
            slug: "org/A".into(),
        })
    })
    .unwrap();
    let detail = orch.get_topic_detail(&id()).unwrap().unwrap();
    for entry in detail.memory_entries {
        let expected = match entry.slug.as_str() {
            "open" | "qualified-open" => TopicMemoryStatus::Active,
            _ => TopicMemoryStatus::Superseded,
        };
        assert_eq!(entry.status, expected, "{}", entry.slug);
    }
}
