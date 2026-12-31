use cgear_contracts::{
    Actor, AttentionRequestKind, CommandId, CommandReceiptStatus, CreationSource,
    DelegatedNotification, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProviderEvent, ProviderInstanceId, RunId, RuntimeMode, ThreadId, TopicAskGrantScope,
    TopicHandoffApprovalDecision, TopicHandoffDeliverable, TopicHandoffGrantScope,
    TopicHandoffStatus, TopicId, TopicLeadMode, TopicProjectLinkInput, TurnItem, TurnItemId,
};
use cgear_core::orchestrator::{SubmitTopicHandoffInput, TopicHandoffSubmitOutcome};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProjectionStore};

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

async fn create_topic(
    orch: &Orchestrator,
    title: &str,
    slug: &str,
    max_auto_turns: u32,
) -> (TopicId, ThreadId) {
    let tid = TopicId::generate();
    let lead_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: tid.clone(),
            slug: slug.to_owned(),
            title: title.to_owned(),
            brief_md: format!("# {title}\nBrief"),
            lead_thread_id: lead_id,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(max_auto_turns),
            projects: Vec::<TopicProjectLinkInput>::new(),
        })
        .await
        .expect("dispatch topicCreate");
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "topicCreate rejected: {:?}",
        receipt.error
    );
    let shell = orch.get_topic_shell(&tid).unwrap().expect("topic shell");
    (shell.id, shell.lead_thread_id)
}

fn seed_human_run(orch: &Orchestrator, thread_id: &ThreadId) -> RunId {
    let run_id = RunId::generate();
    let now = IsoDateTime::now();
    let db = orch.db();
    let mut db = db.lock().unwrap();
    db.transaction(|tx| {
        let ordinal = ProjectionStore::next_run_ordinal(tx, thread_id)?;
        let run = cgear_contracts::RunRecord {
            id: run_id.clone(),
            thread_id: thread_id.clone(),
            ordinal,
            status: cgear_contracts::RunStatus::Running,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            parent_run_id: None,
            delegated_task_id: None,
            requested_at: now.clone(),
            started_at: Some(now.clone()),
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
        ProjectionStore::upsert_run(tx, &run)?;
        let item = TurnItem::UserMessage {
            id: TurnItemId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(run_id.clone()),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            notification: None,
            text: "Please coordinate cross-topic handoff".to_owned(),
            attachments: Vec::new(),
            created_at: now,
        };
        ProjectionStore::upsert_turn_item(tx, &item)?;
        Ok::<(), anyhow::Error>(())
    })
    .expect("seed human run");
    run_id
}

fn items_for_thread(orch: &Orchestrator, thread_id: &ThreadId) -> Vec<TurnItem> {
    let db = orch.db();
    let db = db.lock().unwrap();
    ProjectionStore::get_thread_detail(db.connection(), thread_id)
        .unwrap()
        .expect("thread detail")
        .items
}

fn pending_attention(orch: &Orchestrator) -> Vec<cgear_contracts::PendingAttentionItem> {
    let db = orch.db();
    let db = db.lock().unwrap();
    ProjectionStore::list_pending_attention(db.connection()).unwrap()
}

#[tokio::test]
async fn handoff_requires_distinct_write_approval_and_supports_reject_and_allow() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Alpha", "alpha", 15).await;
    let (topic_b, _lead_b) = create_topic(&orch, "Beta", "beta", 15).await;
    let run_a = seed_human_run(&orch, &lead_a);

    // Read-only topic_ask grant MUST NOT authorize cross-Topic handoff writes.
    orch.create_topic_ask_grant(&topic_a, &topic_b, TopicAskGrantScope::Always)
        .unwrap();

    // First handoff waits in Needs You as pending_approval.
    let outcome = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Coordinator".to_owned()),
            task_brief: "Publish sanitized release notes".to_owned(),
            expected_output: "Draft doc link".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    let pending = match outcome {
        TopicHandoffSubmitOutcome::ApprovalRequired(h) => h,
        other => panic!("expected ApprovalRequired, got {other:?}"),
    };
    assert_eq!(pending.status, TopicHandoffStatus::PendingApproval);

    let attention = pending_attention(&orch);
    assert!(
        attention.iter().any(|item| {
            item.request_kind == AttentionRequestKind::TopicHandoffApproval
                && item.request_id == pending.id.as_str()
                && item.topic_handoff.is_some()
        }),
        "pending handoff approval must appear in Needs You: {attention:?}"
    );

    // Deny rejects without dispatching and updates the source outgoing card to Rejected.
    let denied = orch
        .respond_topic_handoff_approval(&topic_a, &pending.id, TopicHandoffApprovalDecision::Deny)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(denied.status, TopicHandoffStatus::Rejected);
    assert!(denied.target_run_id.is_none());

    let src_items = items_for_thread(&orch, &lead_a);
    let outgoing = src_items.iter().find_map(|item| match item {
        TurnItem::UserMessage {
            notification: Some(DelegatedNotification::TopicHandoffOutgoing { handoff_id, status, .. }),
            ..
        } if handoff_id == &pending.id => Some(*status),
        _ => None,
    });
    assert_eq!(outgoing, Some(TopicHandoffStatus::Rejected));

    // AllowOnce dispatches once and consumes the grant.
    let second = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Coordinator".to_owned()),
            task_brief: "Second handoff".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::ApprovalRequired(h) => h,
        other => panic!("expected ApprovalRequired, got {other:?}"),
    };
    let approved = orch
        .respond_topic_handoff_approval(
            &topic_a,
            &second.id,
            TopicHandoffApprovalDecision::AllowOnce,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(approved.status, TopicHandoffStatus::Dispatched);
    assert!(approved.target_run_id.is_some());

    // Third handoff must ask for approval again because AllowOnce was consumed.
    let third = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a,
            source_thread_id: lead_a,
            source_run_id: run_a,
            target_topic_id: topic_b,
            sender_agent: None,
            task_brief: "Third handoff".to_owned(),
            expected_output: "Link".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(matches!(third, TopicHandoffSubmitOutcome::ApprovalRequired(_)));
}

#[tokio::test]
async fn full_handoff_lifecycle_emits_provenance_and_auto_reply_without_auto_acceptance() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Source Alpha", "source-alpha", 15).await;
    let (topic_b, lead_b) = create_topic(&orch, "Target Beta", "target-beta", 15).await;
    let run_a = seed_human_run(&orch, &lead_a);

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    let handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Release Lead".to_owned()),
            task_brief: "Cross-post v0.1 highlights".to_owned(),
            expected_output: "PR URL and summary".to_owned(),
            deliverables: vec![TopicHandoffDeliverable {
                label: "Draft notes".to_owned(),
                reference: "docs/release-v0.1.md".to_owned(),
                source_topic_id: None,
                source_topic_title: None,
            }],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let target_run_id = handoff.target_run_id.clone().expect("target run id");

    // Incoming card on target Topic preserves full provenance.
    let target_items = items_for_thread(&orch, &lead_b);
    let incoming_ok = target_items.iter().any(|item| {
        matches!(
            item,
            TurnItem::UserMessage {
                notification: Some(DelegatedNotification::TopicHandoffIncoming {
                    handoff_id,
                    source_topic_id,
                    source_topic_title,
                    sender_agent,
                    hop_depth,
                    ..
                }),
                ..
            } if handoff_id == &handoff.id
                && source_topic_id == &topic_a
                && source_topic_title == "Source Alpha"
                && sender_agent == "Release Lead"
                && *hop_depth == 1
        )
    });
    assert!(incoming_ok, "expected TopicHandoffIncoming card with provenance");

    // Record source Lead last_activity_at before target completes.
    let before_activity = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &lead_a)
            .unwrap()
            .unwrap()
            .last_activity_at
    };

    // Target completes with a reply message.
    {
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let now = IsoDateTime::now();
            let item = TurnItem::AssistantMessage {
                id: TurnItemId::generate(),
                thread_id: lead_b.clone(),
                run_id: Some(target_run_id.clone()),
                text: "Published PR #999 with sanitized highlights.".to_owned(),
                streaming: false,
                created_at: now.clone(),
                updated_at: now,
            };
            ProjectionStore::upsert_turn_item(tx, &item)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: target_run_id,
        native_turn_id: None,
        summary: Some("Published PR #999 with sanitized highlights.".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Handoff row transitioned to Replied.
    let settled = orch.get_topic_handoff(&handoff.id).unwrap().unwrap();
    assert_eq!(settled.status, TopicHandoffStatus::Replied);
    assert!(
        settled
            .reply_summary
            .as_deref()
            .unwrap_or_default()
            .contains("Published PR #999")
    );
    assert_eq!(settled.deliverables.len(), 1);
    assert_eq!(
        settled.deliverables[0].source_topic_title.as_deref(),
        Some("Source Alpha")
    );

    // Source Topic received the auto-reply card with acceptance_required=true (#125)
    // and outgoing card updated to Replied.
    let src_items = items_for_thread(&orch, &lead_a);
    let reply_found = src_items.iter().any(|item| {
        matches!(
            item,
            TurnItem::UserMessage {
                notification: Some(DelegatedNotification::TopicHandoffReply {
                    handoff_id,
                    target_topic_id,
                    target_topic_title,
                    reply_summary,
                    deliverables,
                    acceptance_required,
                    ..
                }),
                ..
            } if handoff_id == &handoff.id
                && target_topic_id == &topic_b
                && target_topic_title == "Target Beta"
                && reply_summary.contains("Published PR #999")
                && deliverables.len() == 1
                && *acceptance_required
        )
    });
    assert!(reply_found, "expected TopicHandoffReply with acceptance_required=true");

    let outgoing_replied = src_items.iter().any(|item| {
        matches!(
            item,
            TurnItem::UserMessage {
                notification: Some(DelegatedNotification::TopicHandoffOutgoing {
                    handoff_id,
                    status: TopicHandoffStatus::Replied,
                    ..
                }),
                ..
            } if handoff_id == &handoff.id
        )
    });
    assert!(outgoing_replied, "expected outgoing card updated to Replied");

    // Source Lead `last_activity_at` is set / bumped for background unread dot (#418).
    let after_activity = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &lead_a)
            .unwrap()
            .unwrap()
            .last_activity_at
    };
    assert!(after_activity.is_some());
    if let (Some(before), Some(after)) = (before_activity, after_activity) {
        assert!(after >= before);
    }

    // Reply wake run on Source Alpha must NOT kick off another handoff (anti-ping-pong).
    let reply_run_id = src_items.iter().find_map(|item| match item {
        TurnItem::UserMessage {
            run_id: Some(rid),
            notification: Some(DelegatedNotification::TopicHandoffReply { .. }),
            ..
        } => Some(rid.clone()),
        _ => None,
    });
    if let Some(reply_rid) = reply_run_id {
        let ping_pong = orch
            .submit_topic_handoff(SubmitTopicHandoffInput {
                source_topic_id: topic_a,
                source_thread_id: lead_a,
                source_run_id: reply_rid,
                target_topic_id: topic_b,
                sender_agent: None,
                task_brief: "Echo back".to_owned(),
                expected_output: "Nothing".to_owned(),
                deliverables: vec![],
            })
            .await
            .unwrap();
        assert!(matches!(
            ping_pong,
            TopicHandoffSubmitOutcome::Rejected {
                code: "loop_prevented",
                ..
            }
        ));
    }
}

#[tokio::test]
async fn anti_loop_blocks_self_cycles_hop_limit_and_exhausted_budget() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "A", "topic-a", 2).await;
    let (topic_b, lead_b) = create_topic(&orch, "B", "topic-b", 5).await;
    let (topic_c, lead_c) = create_topic(&orch, "C", "topic-c", 5).await;
    let (topic_d, _lead_d) = create_topic(&orch, "D", "topic-d", 5).await;

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();
    orch.create_topic_handoff_grant(&topic_b, &topic_a, TopicHandoffGrantScope::Always)
        .unwrap();
    orch.create_topic_handoff_grant(&topic_b, &topic_c, TopicHandoffGrantScope::Always)
        .unwrap();
    orch.create_topic_handoff_grant(&topic_c, &topic_d, TopicHandoffGrantScope::Always)
        .unwrap();

    let run_a = seed_human_run(&orch, &lead_a);

    // Self-handoff rejected.
    let self_res = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_a.clone(),
            sender_agent: None,
            task_brief: "Do it myself".to_owned(),
            expected_output: "Done".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(matches!(
        self_res,
        TopicHandoffSubmitOutcome::Rejected {
            code: "invalid_arguments",
            ..
        }
    ));

    // Hop 1: A -> B.
    let hop1 = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: None,
            task_brief: "Hop 1".to_owned(),
            expected_output: "Next".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched hop 1, got {other:?}"),
    };
    let run_b = hop1.target_run_id.clone().unwrap();

    // Cycle A -> B -> A rejected.
    let cycle = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_b.clone(),
            source_thread_id: lead_b.clone(),
            source_run_id: run_b.clone(),
            target_topic_id: topic_a.clone(),
            sender_agent: None,
            task_brief: "Bounce back".to_owned(),
            expected_output: "Loop".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(matches!(
        cycle,
        TopicHandoffSubmitOutcome::Rejected {
            code: "loop_prevented",
            ..
        }
    ));

    // Hop 2: B -> C allowed.
    let hop2 = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_b.clone(),
            source_thread_id: lead_b,
            source_run_id: run_b,
            target_topic_id: topic_c.clone(),
            sender_agent: None,
            task_brief: "Hop 2".to_owned(),
            expected_output: "Result".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched hop 2, got {other:?}"),
    };
    assert_eq!(hop2.hop_depth, 2);
    assert_eq!(hop2.root_handoff_id, hop1.id);
    let run_c = hop2.target_run_id.clone().unwrap();

    // Hop 3: C -> D rejected by hop limit.
    let hop3 = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_c,
            source_thread_id: lead_c,
            source_run_id: run_c,
            target_topic_id: topic_d,
            sender_agent: None,
            task_brief: "Hop 3".to_owned(),
            expected_output: "Too deep".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(matches!(
        hop3,
        TopicHandoffSubmitOutcome::Rejected {
            code: "loop_prevented",
            ..
        }
    ));

    // Auto-turn budget on Topic A (max 2): 2nd succeeds, 3rd rejected & pauses A.
    let second = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: None,
            task_brief: "Budget 2".to_owned(),
            expected_output: "Ok".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(matches!(second, TopicHandoffSubmitOutcome::Dispatched { .. }));

    let third = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a,
            source_run_id: run_a,
            target_topic_id: topic_b,
            sender_agent: None,
            task_brief: "Budget 3".to_owned(),
            expected_output: "Blocked".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(matches!(
        third,
        TopicHandoffSubmitOutcome::Rejected {
            code: "auto_turn_budget_exhausted",
            ..
        }
    ));
    assert!(orch.get_topic_shell(&topic_a).unwrap().unwrap().automation_paused);
}
