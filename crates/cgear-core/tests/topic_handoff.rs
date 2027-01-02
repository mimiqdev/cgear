use cgear_contracts::{
    Actor, AttentionRequestKind, AutomationPauseReason, CommandId, CommandReceiptStatus,
    CreationSource, DelegatedNotification, DelegatedTaskId, DelegatedWakePolicy, DelegationGrant,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId, ProviderEvent,
    ProviderInstanceId, RunId, RunStatus, RuntimeMode, ThreadId, TopicAskGrantScope,
    TopicHandoffApprovalDecision, TopicHandoffDeliverable, TopicHandoffGrantScope,
    TopicHandoffStatus, TopicId, TopicLeadMode, TopicProjectLinkInput, TurnItem, TurnItemId,
    WorkspaceMode,
};
use cgear_core::orchestrator::{SubmitTopicHandoffInput, TopicHandoffSubmitOutcome};
use cgear_core::{
    Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRuntimeRecoveryService,
};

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

#[tokio::test]
async fn handoff_target_lead_receives_bounded_grant_and_can_delegate_in_bound_project() {
    let dir = std::env::temp_dir().join(format!("cgear-handoff-grant-{}", uuid::Uuid::new_v4()));
    let proj_a_root = dir.join("proj_a");
    let proj_b_root = dir.join("proj_b");
    std::fs::create_dir_all(&proj_a_root).unwrap();
    std::fs::create_dir_all(&proj_b_root).unwrap();

    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let proj_a = ProjectId::new("proj_a_handoff");
    let proj_b = ProjectId::new("proj_b_handoff");
    for (pid, title, root) in [
        (&proj_a, "Proj A", &proj_a_root),
        (&proj_b, "Proj B", &proj_b_root),
    ] {
        let receipt = orch
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: pid.clone(),
                title: title.to_owned(),
                workspace_root: root.to_string_lossy().to_string(),
                default_model_selection: None,
            })
            .await
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    }

    let create_bound_topic = |title: &str,
                              slug: &str,
                              pid: ProjectId,
                              ceiling: RuntimeMode| {
        let orch = orch.clone();
        let title = title.to_owned();
        let slug = slug.to_owned();
        async move {
            let tid = TopicId::generate();
            let lead_id = ThreadId::generate();
            let receipt = orch
                .dispatch(OrchestrationCommand::TopicCreate {
                    command_id: CommandId::generate(),
                    topic_id: tid.clone(),
                    slug,
                    title,
                    brief_md: "Brief".to_owned(),
                    lead_thread_id: lead_id,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: test_model(),
                    lead_mode: TopicLeadMode::ReadOnly,
                    strict_enforcement: true,
                    worker_runtime_ceiling: Some(ceiling),
                    max_auto_turns_per_human_turn: Some(10),
                    projects: vec![TopicProjectLinkInput {
                        project_id: pid,
                        is_primary: true,
                        note: String::new(),
                    }],
                })
                .await
                .unwrap();
            assert_eq!(
                receipt.status,
                CommandReceiptStatus::Accepted,
                "{:?}",
                receipt.error
            );
            let shell = orch.get_topic_shell(&tid).unwrap().unwrap();
            (shell.id, shell.lead_thread_id, shell.revision)
        }
    };

    let (topic_a, lead_a, rev_a) =
        create_bound_topic("Alpha", "alpha-bound", proj_a.clone(), RuntimeMode::AutoAcceptEdits)
            .await;
    let (topic_b, lead_b, rev_b) =
        create_bound_topic("Beta", "beta-bound", proj_b.clone(), RuntimeMode::FullAccess).await;

    // Seed an active auth session with `auto` max_runtime_mode (broader than A's ceiling)
    // and a source run whose grant carries `auto-accept-edits`.
    let session_id = "sess_handoff_grant";
    let run_a = RunId::generate();
    {
        let now = IsoDateTime::now();
        let expires = (chrono::Utc::now() + chrono::Duration::hours(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            tx.execute(
                "INSERT INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
                 VALUES (?1, 'hash', 'test', '[\"orchestration:operate\"]', 'auto', ?2, ?3, NULL)",
                rusqlite::params![session_id, now.as_str(), expires],
            )?;
            let ordinal = ProjectionStore::next_run_ordinal(tx, &lead_a)?;
            let run = cgear_contracts::RunRecord {
                id: run_a.clone(),
                thread_id: lead_a.clone(),
                ordinal,
                status: RunStatus::Running,
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: test_model(),
                runtime_mode: RuntimeMode::ApprovalRequired,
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
                delegation_grant: Some(DelegationGrant {
                    runtime_ceiling: RuntimeMode::AutoAcceptEdits,
                    granted_by_session_id: Some(session_id.to_owned()),
                    peer_ceiling: None,
                    topic_revision: Some(rev_a),
                }),
            };
            ProjectionStore::upsert_run(tx, &run)?;
            let item = TurnItem::UserMessage {
                id: TurnItemId::generate(),
                thread_id: lead_a.clone(),
                run_id: Some(run_a.clone()),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                notification: None,
                text: "Delegate work to Beta".to_owned(),
                attachments: Vec::new(),
                created_at: now,
            };
            ProjectionStore::upsert_turn_item(tx, &item)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    let handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Run worker inside Beta".to_owned(),
            expected_output: "Worker summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let target_run_id = handoff.target_run_id.clone().expect("target run id");

    // Verify target Lead's handoff run received a bounded delegation_grant that does not
    // escalate past the source grant / source Topic ceiling.
    let target_run = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::get_run(db.connection(), &target_run_id)
            .unwrap()
            .expect("target run")
    };
    let grant = target_run
        .delegation_grant
        .expect("target Lead handoff run must receive a bounded delegation_grant");
    assert_eq!(grant.runtime_ceiling, RuntimeMode::AutoAcceptEdits);
    assert_eq!(grant.granted_by_session_id.as_deref(), Some(session_id));
    assert_eq!(grant.topic_revision, Some(rev_b));

    // Target Lead can dispatch a Worker in Topic B's bound project, narrowed to grant ceiling.
    let child_run_id = RunId::generate();
    let ok_receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_b.clone(),
            parent_run_id: target_run_id.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: child_run_id.clone(),
            title: "Beta worker".to_owned(),
            task: "Execute handoff work".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_b.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(
        ok_receipt.status,
        CommandReceiptStatus::Accepted,
        "expected target Lead handoff run to delegate in bound project: {:?}",
        ok_receipt.error
    );
    let child_run = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::get_run(db.connection(), &child_run_id)
            .unwrap()
            .expect("child run")
    };
    assert_eq!(child_run.runtime_mode, RuntimeMode::AutoAcceptEdits);

    // Target Lead MUST NOT delegate into a project not bound to Topic B.
    let cross_proj_reject = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_b,
            parent_run_id: target_run_id,
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Forbidden worker".to_owned(),
            task: "Escape project scope".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::AutoAcceptEdits,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_a),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(cross_proj_reject.status, CommandReceiptStatus::Rejected);

    // Revoking the granting session fails closed: a subsequent handoff mints no delegation grant.
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            tx.execute(
                "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id = ?2",
                rusqlite::params![now.as_str(), session_id],
            )?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }
    let revoked_handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a,
            source_thread_id: lead_a,
            source_run_id: run_a,
            target_topic_id: topic_b,
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Should fail closed".to_owned(),
            expected_output: "No grant".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let revoked_target_run = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::get_run(
            db.connection(),
            revoked_handoff.target_run_id.as_ref().unwrap(),
        )
        .unwrap()
        .unwrap()
    };
    assert!(
        revoked_target_run.delegation_grant.is_none(),
        "revoked source session must fail closed and mint no delegation_grant"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn handoff_and_reply_runs_excluded_from_restart_auto_resume() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    // Ensure restart continuation is enabled so the test actually exercises the exclusion.
    {
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let mut settings = cgear_core::SettingsStore::get_server_settings(tx)?;
            settings.continue_threads_after_server_update = true;
            cgear_core::SettingsStore::save_server_settings(tx, &settings)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    let (topic_a, lead_a) = create_topic(&orch, "Alpha", "alpha-restart", 10).await;
    let (topic_b, lead_b) = create_topic(&orch, "Beta", "beta-restart", 10).await;
    let run_a = seed_human_run(&orch, &lead_a);
    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    // 1. Incoming handoff run interrupted by restart MUST NOT auto-resume.
    let handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Interrupted task".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let runs_b_before = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::list_runs(db.connection(), &lead_b)
            .unwrap()
            .len()
    };

    let summary = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .unwrap();
    assert_eq!(
        summary.continued_threads, 0,
        "incoming handoff run must be excluded from restart auto-resume"
    );
    let settled = orch.get_topic_handoff(&handoff.id).unwrap().unwrap();
    assert_eq!(settled.status, TopicHandoffStatus::Failed);
    let runs_b_after = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::list_runs(db.connection(), &lead_b)
            .unwrap()
            .len()
    };
    assert_eq!(runs_b_after, runs_b_before);

    // 2. Automatic handoff reply wake run interrupted by restart MUST NOT auto-resume.
    let reply_run_id = RunId::generate();
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let ordinal = ProjectionStore::next_run_ordinal(tx, &lead_a)?;
            let run = cgear_contracts::RunRecord {
                id: reply_run_id.clone(),
                thread_id: lead_a.clone(),
                ordinal,
                status: RunStatus::Running,
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: test_model(),
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::Agent,
                creation_source: CreationSource::Server,
                parent_run_id: Some(run_a.clone()),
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
                thread_id: lead_a.clone(),
                run_id: Some(reply_run_id.clone()),
                created_by: Actor::Agent,
                creation_source: CreationSource::Server,
                sender_thread_id: Some(lead_b.clone()),
                notification: Some(DelegatedNotification::TopicHandoffReply {
                    handoff_id: handoff.id.clone(),
                    source_topic_id: topic_a.clone(),
                    source_topic_title: "Alpha".to_owned(),
                    target_topic_id: topic_b.clone(),
                    target_topic_title: "Beta".to_owned(),
                    reply_summary: "Done".to_owned(),
                    deliverables: vec![],
                    truncated: false,
                    total_bytes: Some(4),
                    reply_item_id: None,
                    replied_at: now.clone(),
                    acceptance_required: true,
                }),
                text: "From Beta : Replied".to_owned(),
                attachments: Vec::new(),
                created_at: now.clone(),
            };
            ProjectionStore::upsert_turn_item(tx, &item)?;
            let mut shell = ProjectionStore::get_thread_shell(tx, &lead_a)?.unwrap();
            shell.status = cgear_contracts::ThreadStatus::Running;
            shell.active_run_id = Some(reply_run_id.clone());
            shell.latest_run_id = Some(reply_run_id.clone());
            shell.updated_at = now;
            ProjectionStore::upsert_thread(tx, &shell)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }
    let runs_a_before = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::list_runs(db.connection(), &lead_a)
            .unwrap()
            .len()
    };
    let summary_reply = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .unwrap();
    assert_eq!(
        summary_reply.continued_threads, 0,
        "handoff reply wake run must be excluded from restart auto-resume"
    );
    let runs_a_after = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::list_runs(db.connection(), &lead_a)
            .unwrap()
            .len()
    };
    assert_eq!(runs_a_after, runs_a_before);
}

#[tokio::test]
async fn paused_source_topic_rejects_handoff_without_charging_budget_or_dispatching() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Paused Source", "paused-src", 1).await;
    let (topic_b, lead_b) = create_topic(&orch, "Target Beta", "paused-dst", 5).await;
    let run_a = seed_human_run(&orch, &lead_a);

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    let pause = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_a.clone(),
            expected_revision: None,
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
    assert_eq!(pause.status, CommandReceiptStatus::Accepted);

    let rejected = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Coordinator".to_owned()),
            task_brief: "Should be blocked while paused".to_owned(),
            expected_output: "Nothing".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(
        matches!(
            rejected,
            TopicHandoffSubmitOutcome::Rejected {
                code: "source_paused",
                ..
            }
        ),
        "expected source_paused rejection, got {rejected:?}"
    );

    let shell_a = orch.get_topic_shell(&topic_a).unwrap().unwrap();
    assert!(shell_a.automation_paused);
    assert_eq!(shell_a.automation_pause_reason, Some(AutomationPauseReason::Manual));

    let (budget_used, handoff_count, target_runs) = {
        let db = orch.db();
        let db = db.lock().unwrap();
        let key = format!("topic_auto_turns_used:{topic_a}");
        let used: Option<String> = db
            .connection()
            .query_row(
                "SELECT value FROM environment_meta WHERE key = ?1",
                [key.as_str()],
                |row| row.get(0),
            )
            .ok();
        let count: i64 = db
            .connection()
            .query_row("SELECT COUNT(*) FROM topic_handoffs", [], |row| row.get(0))
            .unwrap();
        let runs = ProjectionStore::list_runs(db.connection(), &lead_b)
            .unwrap()
            .len();
        (used.and_then(|v| v.parse::<u64>().ok()).unwrap_or(0), count, runs)
    };
    assert_eq!(budget_used, 0, "paused rejection must not charge auto-turn budget");
    assert_eq!(handoff_count, 0, "paused rejection must not create handoff records");
    assert_eq!(target_runs, 0, "paused rejection must not dispatch target runs");

    // Resume Topic A and verify the pre-authorized Always grant still dispatches normally.
    let resume = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_a.clone(),
            expected_revision: None,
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
    assert_eq!(resume.status, CommandReceiptStatus::Accepted);

    let dispatched = orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a,
            source_thread_id: lead_a,
            source_run_id: run_a,
            target_topic_id: topic_b,
            sender_agent: Some("Coordinator".to_owned()),
            task_brief: "Now allowed after resume".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap();
    assert!(matches!(dispatched, TopicHandoffSubmitOutcome::Dispatched { .. }));
}

#[tokio::test]
async fn queued_handoff_cancelled_for_revoked_grant_settles_source_card_failed() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Alpha", "alpha-revoked-queue", 10).await;
    let (topic_b, lead_b) = create_topic(&orch, "Beta", "beta-revoked-queue", 10).await;
    let rev_a = orch.get_topic_shell(&topic_a).unwrap().unwrap().revision;

    let session_id = "sess_queued_handoff_revoke";
    let run_a = RunId::generate();
    let active_run_b = RunId::generate();
    {
        let now = IsoDateTime::now();
        let expires = (chrono::Utc::now() + chrono::Duration::hours(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            tx.execute(
                "INSERT INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
                 VALUES (?1, 'hash', 'test', '[\"orchestration:operate\"]', 'auto', ?2, ?3, NULL)",
                rusqlite::params![session_id, now.as_str(), expires],
            )?;
            let ord_a = ProjectionStore::next_run_ordinal(tx, &lead_a)?;
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: run_a.clone(),
                    thread_id: lead_a.clone(),
                    ordinal: ord_a,
                    status: RunStatus::Running,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: test_model(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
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
                    delegation_grant: Some(DelegationGrant {
                        runtime_ceiling: RuntimeMode::AutoAcceptEdits,
                        granted_by_session_id: Some(session_id.to_owned()),
                        peer_ceiling: None,
                        topic_revision: Some(rev_a),
                    }),
                },
            )?;
            let ord_b = ProjectionStore::next_run_ordinal(tx, &lead_b)?;
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: active_run_b.clone(),
                    thread_id: lead_b.clone(),
                    ordinal: ord_b,
                    status: RunStatus::Running,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: test_model(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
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
                },
            )?;
            let mut shell_b = ProjectionStore::get_thread_shell(tx, &lead_b)?.unwrap();
            shell_b.status = cgear_contracts::ThreadStatus::Running;
            shell_b.active_run_id = Some(active_run_b.clone());
            shell_b.latest_run_id = Some(active_run_b.clone());
            shell_b.updated_at = now;
            ProjectionStore::upsert_thread(tx, &shell_b)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    let handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a,
            source_thread_id: lead_a.clone(),
            source_run_id: run_a,
            target_topic_id: topic_b,
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Queued task whose grant will be revoked".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let queued_target_run_id = handoff.target_run_id.clone().expect("target run id");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let queued = ProjectionStore::get_run(db.connection(), &queued_target_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(queued.status, RunStatus::Queued);
    }

    // Revoke the granting session before the queued handoff run is promoted.
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            tx.execute(
                "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id = ?2",
                rusqlite::params![now.as_str(), session_id],
            )?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b,
        run_id: active_run_b,
        native_turn_id: None,
        summary: Some("Active turn finished".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let cancelled_run = {
        let db = orch.db();
        let db = db.lock().unwrap();
        ProjectionStore::get_run(db.connection(), &queued_target_run_id)
            .unwrap()
            .unwrap()
    };
    assert_eq!(cancelled_run.status, RunStatus::Cancelled);

    let settled = orch.get_topic_handoff(&handoff.id).unwrap().unwrap();
    assert_eq!(settled.status, TopicHandoffStatus::Failed);

    let src_items = items_for_thread(&orch, &lead_a);
    let outgoing_status = src_items.iter().find_map(|item| match item {
        TurnItem::UserMessage {
            notification:
                Some(DelegatedNotification::TopicHandoffOutgoing {
                    handoff_id,
                    status,
                    ..
                }),
            ..
        } if handoff_id == &handoff.id => Some(*status),
        _ => None,
    });
    assert_eq!(outgoing_status, Some(TopicHandoffStatus::Failed));
}

#[tokio::test]
async fn approval_required_handoff_narrows_full_coordinator_target_run_runtime_mode() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Approval Source", "approval-src", 10).await;
    let rev_a = orch.get_topic_shell(&topic_a).unwrap().unwrap().revision;

    let topic_b = TopicId::generate();
    let lead_b = ThreadId::generate();
    let create_b = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            slug: "full-target".to_owned(),
            title: "Full Target".to_owned(),
            brief_md: "# Full Target\nBrief".to_owned(),
            lead_thread_id: lead_b.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::Full,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(10),
            projects: Vec::<TopicProjectLinkInput>::new(),
        })
        .await
        .unwrap();
    assert_eq!(create_b.status, CommandReceiptStatus::Accepted);

    let session_id = "sess_approval_only";
    let run_a_granted = RunId::generate();
    let run_a_direct = RunId::generate();
    {
        let now = IsoDateTime::now();
        let expires = (chrono::Utc::now() + chrono::Duration::hours(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let mut shell_b = ProjectionStore::get_thread_shell(tx, &lead_b)?.unwrap();
            shell_b.runtime_mode = RuntimeMode::FullAccess;
            shell_b.updated_at = now.clone();
            ProjectionStore::upsert_thread(tx, &shell_b)?;

            tx.execute(
                "INSERT INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
                 VALUES (?1, 'hash', 'approval-device', '[\"orchestration:operate\"]', 'approval-required', ?2, ?3, NULL)",
                rusqlite::params![session_id, now.as_str(), expires],
            )?;

            for (run_id, grant) in [
                (
                    &run_a_granted,
                    Some(DelegationGrant {
                        runtime_ceiling: RuntimeMode::ApprovalRequired,
                        granted_by_session_id: Some(session_id.to_owned()),
                        peer_ceiling: None,
                        topic_revision: Some(rev_a),
                    }),
                ),
                (&run_a_direct, None),
            ] {
                let ord = ProjectionStore::next_run_ordinal(tx, &lead_a)?;
                ProjectionStore::upsert_run(
                    tx,
                    &cgear_contracts::RunRecord {
                        id: run_id.clone(),
                        thread_id: lead_a.clone(),
                        ordinal: ord,
                        status: RunStatus::Running,
                        provider_instance_id: ProviderInstanceId::new("pi"),
                        model_selection: test_model(),
                        runtime_mode: RuntimeMode::ApprovalRequired,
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
                        delegation_grant: grant,
                    },
                )?;
            }
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    // 1. Immediate dispatch from approval-required session grant narrows target run mode.
    let immediate = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a_granted.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Immediate granted handoff".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let immediate_run_id = immediate.target_run_id.clone().expect("target run id");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &immediate_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(run.status, RunStatus::Running);
        assert_eq!(run.runtime_mode, RuntimeMode::ApprovalRequired);
        assert_eq!(
            run.delegation_grant.unwrap().runtime_ceiling,
            RuntimeMode::ApprovalRequired
        );
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: immediate_run_id,
        native_turn_id: None,
        summary: Some("Done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // 2. Immediate dispatch from ungranted approval-required human run also narrows target run mode.
    let direct = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a_direct,
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Immediate direct human handoff".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let direct_run_id = direct.target_run_id.clone().expect("target run id");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &direct_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(run.runtime_mode, RuntimeMode::ApprovalRequired);
        assert_eq!(
            run.delegation_grant.unwrap().runtime_ceiling,
            RuntimeMode::ApprovalRequired
        );
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: direct_run_id,
        native_turn_id: None,
        summary: Some("Done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // 3. Paused-target resume dispatches with narrowed ApprovalRequired runtime_mode.
    let pause = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            expected_revision: None,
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
    assert_eq!(pause.status, CommandReceiptStatus::Accepted);

    let paused_handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a_granted.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Paused target handoff".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched {
            handoff,
            target_paused,
        } => {
            assert!(target_paused);
            handoff
        }
        other => panic!("expected Dispatched while paused, got {other:?}"),
    };
    assert!(paused_handoff.target_run_id.is_none());

    let resume = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            expected_revision: None,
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
    assert_eq!(resume.status, CommandReceiptStatus::Accepted);

    let resumed = orch.get_topic_handoff(&paused_handoff.id).unwrap().unwrap();
    let resumed_run_id = resumed
        .target_run_id
        .clone()
        .expect("resumed handoff should create target run");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &resumed_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(run.runtime_mode, RuntimeMode::ApprovalRequired);
        assert_eq!(
            run.delegation_grant.unwrap().runtime_ceiling,
            RuntimeMode::ApprovalRequired
        );
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: resumed_run_id,
        native_turn_id: None,
        summary: Some("Done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // 4. Busy-target queued promotion preserves narrowed ApprovalRequired runtime_mode
    //    and keeps target Lead's configured FullAccess mode intact.
    let busy_run_b = RunId::generate();
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let ord = ProjectionStore::next_run_ordinal(tx, &lead_b)?;
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: busy_run_b.clone(),
                    thread_id: lead_b.clone(),
                    ordinal: ord,
                    status: RunStatus::Running,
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
                },
            )?;
            let mut shell_b = ProjectionStore::get_thread_shell(tx, &lead_b)?.unwrap();
            shell_b.status = cgear_contracts::ThreadStatus::Running;
            shell_b.active_run_id = Some(busy_run_b.clone());
            shell_b.latest_run_id = Some(busy_run_b.clone());
            shell_b.runtime_mode = RuntimeMode::FullAccess;
            shell_b.updated_at = now;
            ProjectionStore::upsert_thread(tx, &shell_b)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    let queued_handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a_granted.clone(),
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Queued while target busy".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched (queued), got {other:?}"),
    };
    let queued_run_id = queued_handoff.target_run_id.clone().expect("queued run id");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &queued_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(run.status, RunStatus::Queued);
        assert_eq!(run.runtime_mode, RuntimeMode::ApprovalRequired);
    }

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: busy_run_b,
        native_turn_id: None,
        summary: Some("Busy turn done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let promoted = ProjectionStore::get_run(db.connection(), &queued_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(promoted.runtime_mode, RuntimeMode::ApprovalRequired);
        let shell_b = ProjectionStore::get_thread_shell(db.connection(), &lead_b)
            .unwrap()
            .unwrap();
        assert_eq!(shell_b.active_run_id.as_ref(), Some(&queued_run_id));
        assert_eq!(shell_b.status, cgear_contracts::ThreadStatus::Running);
        assert_eq!(
            shell_b.runtime_mode,
            RuntimeMode::FullAccess,
            "promoting a narrower handoff run must not downgrade target Lead runtime_mode"
        );
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: queued_run_id,
        native_turn_id: None,
        summary: Some("Done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // 5. Revoked source session fails closed with no grant AND ApprovalRequired runtime_mode.
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            tx.execute(
                "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id = ?2",
                rusqlite::params![now.as_str(), session_id],
            )?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }
    let revoked = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a,
            source_thread_id: lead_a,
            source_run_id: run_a_granted,
            target_topic_id: topic_b,
            sender_agent: Some("Alpha Lead".to_owned()),
            task_brief: "Revoked session handoff".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched, got {other:?}"),
    };
    let revoked_run_id = revoked.target_run_id.clone().expect("revoked run id");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &revoked_run_id)
            .unwrap()
            .unwrap();
        assert!(run.delegation_grant.is_none());
        assert_eq!(run.runtime_mode, RuntimeMode::ApprovalRequired);
    }
}

#[tokio::test]
async fn chained_handoff_reply_preserves_originating_ceiling_and_fails_closed_on_revoked_session() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Origin A", "reply-origin-a", 10).await;
    let rev_a = orch.get_topic_shell(&topic_a).unwrap().unwrap().revision;

    let create_full_topic = |title: &str, slug: &str| {
        let orch = orch.clone();
        let title = title.to_owned();
        let slug = slug.to_owned();
        async move {
            let tid = TopicId::generate();
            let lead_id = ThreadId::generate();
            let receipt = orch
                .dispatch(OrchestrationCommand::TopicCreate {
                    command_id: CommandId::generate(),
                    topic_id: tid.clone(),
                    slug,
                    title: title.clone(),
                    brief_md: format!("# {title}\nBrief"),
                    lead_thread_id: lead_id.clone(),
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: test_model(),
                    lead_mode: TopicLeadMode::Full,
                    strict_enforcement: true,
                    worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
                    max_auto_turns_per_human_turn: Some(10),
                    projects: Vec::<TopicProjectLinkInput>::new(),
                })
                .await
                .unwrap();
            assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
            let db = orch.db();
            let mut db = db.lock().unwrap();
            db.transaction(|tx| {
                let mut shell = ProjectionStore::get_thread_shell(tx, &lead_id)?.unwrap();
                shell.runtime_mode = RuntimeMode::FullAccess;
                shell.updated_at = IsoDateTime::now();
                ProjectionStore::upsert_thread(tx, &shell)?;
                Ok::<(), anyhow::Error>(())
            })
            .unwrap();
            (tid, lead_id)
        }
    };

    let (topic_b, lead_b) = create_full_topic("Relay B", "reply-relay-b").await;
    let (topic_c, lead_c) = create_full_topic("Leaf C", "reply-leaf-c").await;

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();
    orch.create_topic_handoff_grant(&topic_b, &topic_c, TopicHandoffGrantScope::Always)
        .unwrap();

    let session_id = "sess_chain_approval_only";
    let run_a = RunId::generate();
    {
        let now = IsoDateTime::now();
        let expires = (chrono::Utc::now() + chrono::Duration::hours(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            tx.execute(
                "INSERT INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
                 VALUES (?1, 'hash', 'approval-chain', '[\"orchestration:operate\"]', 'approval-required', ?2, ?3, NULL)",
                rusqlite::params![session_id, now.as_str(), expires],
            )?;
            let ord = ProjectionStore::next_run_ordinal(tx, &lead_a)?;
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: run_a.clone(),
                    thread_id: lead_a.clone(),
                    ordinal: ord,
                    status: RunStatus::Running,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: test_model(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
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
                    delegation_grant: Some(DelegationGrant {
                        runtime_ceiling: RuntimeMode::ApprovalRequired,
                        granted_by_session_id: Some(session_id.to_owned()),
                        peer_ceiling: None,
                        topic_revision: Some(rev_a),
                    }),
                },
            )?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    // A (ApprovalRequired) -> B (FullAccess) -> C (FullAccess).
    let hop_ab = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a.clone(),
            source_thread_id: lead_a.clone(),
            source_run_id: run_a,
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Origin A".to_owned()),
            task_brief: "Delegate via B".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched A->B, got {other:?}"),
    };
    let run_b = hop_ab.target_run_id.clone().expect("run_b");

    let hop_bc = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_b.clone(),
            source_thread_id: lead_b.clone(),
            source_run_id: run_b.clone(),
            target_topic_id: topic_c.clone(),
            sender_agent: Some("Relay B".to_owned()),
            task_brief: "Work in C".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched B->C, got {other:?}"),
    };
    let run_c = hop_bc.target_run_id.clone().expect("run_c");

    // Settle B's initial turn so C's reply wakes B immediately.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: run_b.clone(),
        native_turn_id: None,
        summary: Some("Handed off to C".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // C completes -> reply wake run on B MUST preserve ApprovalRequired (not B's FullAccess).
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_c.clone(),
        run_id: run_c,
        native_turn_id: None,
        summary: Some("C finished".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let reply_run_id = items_for_thread(&orch, &lead_b)
        .into_iter()
        .find_map(|item| match item {
            TurnItem::UserMessage {
                run_id: Some(rid),
                notification:
                    Some(DelegatedNotification::TopicHandoffReply { handoff_id, .. }),
                ..
            } if handoff_id == hop_bc.id => Some(rid),
            _ => None,
        })
        .expect("reply wake run on B");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let reply_run = ProjectionStore::get_run(db.connection(), &reply_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(reply_run.runtime_mode, RuntimeMode::ApprovalRequired);
        let grant = reply_run
            .delegation_grant
            .expect("active originating session should preserve narrowed grant");
        assert_eq!(grant.runtime_ceiling, RuntimeMode::ApprovalRequired);
        assert_eq!(grant.granted_by_session_id.as_deref(), Some(session_id));
        let shell_b = ProjectionStore::get_thread_shell(db.connection(), &lead_b)
            .unwrap()
            .unwrap();
        assert_eq!(shell_b.runtime_mode, RuntimeMode::FullAccess);
    }

    // Settle reply run on B, then verify a second reply after session revocation fails closed
    // to ApprovalRequired with delegation_grant: None (even when queued behind a busy turn).
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: reply_run_id,
        native_turn_id: None,
        summary: Some("Processed C reply".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let hop_bc_revoked = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_b.clone(),
            source_thread_id: lead_b.clone(),
            source_run_id: run_b.clone(),
            target_topic_id: topic_c,
            sender_agent: Some("Relay B".to_owned()),
            task_brief: "Work in C before revoke".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched second B->C, got {other:?}"),
    };
    let run_c_revoked = hop_bc_revoked.target_run_id.clone().expect("run_c_revoked");

    let busy_run_b = seed_human_run(&orch, &lead_b);
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let mut shell_b = ProjectionStore::get_thread_shell(tx, &lead_b)?.unwrap();
            shell_b.status = cgear_contracts::ThreadStatus::Running;
            shell_b.active_run_id = Some(busy_run_b.clone());
            shell_b.latest_run_id = Some(busy_run_b.clone());
            shell_b.runtime_mode = RuntimeMode::FullAccess;
            shell_b.updated_at = now.clone();
            ProjectionStore::upsert_thread(tx, &shell_b)?;
            tx.execute(
                "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id = ?2",
                rusqlite::params![now.as_str(), session_id],
            )?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_c,
        run_id: run_c_revoked,
        native_turn_id: None,
        summary: Some("C finished after revoke".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let revoked_reply_run_id = items_for_thread(&orch, &lead_b)
        .into_iter()
        .find_map(|item| match item {
            TurnItem::UserMessage {
                run_id: Some(rid),
                notification:
                    Some(DelegatedNotification::TopicHandoffReply { handoff_id, .. }),
                ..
            } if handoff_id == hop_bc_revoked.id => Some(rid),
            _ => None,
        })
        .expect("queued revoked reply wake run on B");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let queued = ProjectionStore::get_run(db.connection(), &revoked_reply_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(queued.status, RunStatus::Queued);
        assert_eq!(queued.runtime_mode, RuntimeMode::ApprovalRequired);
        assert!(
            queued.delegation_grant.is_none(),
            "revoked originating session must fail closed with no delegation grant"
        );
    }

    // Promoting the queued revoked reply keeps ApprovalRequired and does not downgrade Lead B.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: busy_run_b,
        native_turn_id: None,
        summary: Some("Busy done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let promoted = ProjectionStore::get_run(db.connection(), &revoked_reply_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(promoted.runtime_mode, RuntimeMode::ApprovalRequired);
        assert!(promoted.delegation_grant.is_none());
        let shell_b = ProjectionStore::get_thread_shell(db.connection(), &lead_b)
            .unwrap()
            .unwrap();
        assert_eq!(shell_b.active_run_id.as_ref(), Some(&revoked_reply_run_id));
        assert_eq!(shell_b.runtime_mode, RuntimeMode::FullAccess);
    }
}

#[tokio::test]
async fn queued_handoff_reapplies_lowered_target_topic_worker_runtime_ceiling_on_promotion() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Full Source", "lower-ceiling-src", 10).await;
    let topic_b = TopicId::generate();
    let lead_b = ThreadId::generate();
    let create_b = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            slug: "lower-ceiling-target".to_owned(),
            title: "Lower Ceiling Target".to_owned(),
            brief_md: "# Lower Ceiling Target\nBrief".to_owned(),
            lead_thread_id: lead_b.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::Full,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(10),
            projects: Vec::<TopicProjectLinkInput>::new(),
        })
        .await
        .unwrap();
    assert_eq!(create_b.status, CommandReceiptStatus::Accepted);

    let run_a = seed_human_run(&orch, &lead_a);
    let busy_run_b = seed_human_run(&orch, &lead_b);
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let mut shell_b = ProjectionStore::get_thread_shell(tx, &lead_b)?.unwrap();
            shell_b.runtime_mode = RuntimeMode::FullAccess;
            shell_b.status = cgear_contracts::ThreadStatus::Running;
            shell_b.active_run_id = Some(busy_run_b.clone());
            shell_b.latest_run_id = Some(busy_run_b.clone());
            shell_b.updated_at = now;
            ProjectionStore::upsert_thread(tx, &shell_b)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    let queued_handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a,
            source_thread_id: lead_a,
            source_run_id: run_a,
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Full Source".to_owned()),
            task_brief: "FullAccess handoff queued before ceiling drop".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched (queued), got {other:?}"),
    };
    let queued_run_id = queued_handoff.target_run_id.clone().expect("queued run id");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &queued_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(run.status, RunStatus::Queued);
        assert_eq!(run.runtime_mode, RuntimeMode::FullAccess);
        assert_eq!(
            run.delegation_grant.unwrap().runtime_ceiling,
            RuntimeMode::FullAccess
        );
    }

    // Lower target Topic B's worker_runtime_ceiling while the handoff is still queued.
    let lower = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b,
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
        .unwrap();
    assert_eq!(lower.status, CommandReceiptStatus::Accepted);

    // Promote the queued handoff run; it must start with ApprovalRequired.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: busy_run_b,
        native_turn_id: None,
        summary: Some("Busy turn done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let promoted = ProjectionStore::get_run(db.connection(), &queued_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(promoted.runtime_mode, RuntimeMode::ApprovalRequired);
        assert_eq!(
            promoted.delegation_grant.unwrap().runtime_ceiling,
            RuntimeMode::ApprovalRequired
        );
        let shell_b = ProjectionStore::get_thread_shell(db.connection(), &lead_b)
            .unwrap()
            .unwrap();
        assert_eq!(shell_b.active_run_id.as_ref(), Some(&queued_run_id));
        assert_eq!(shell_b.status, cgear_contracts::ThreadStatus::Running);
        assert_eq!(shell_b.runtime_mode, RuntimeMode::FullAccess);
    }
}

#[tokio::test]
async fn resume_and_lower_ceiling_in_single_topic_update_applies_to_promoted_handoff() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let (topic_a, lead_a) = create_topic(&orch, "Full Source", "resume-lower-src", 10).await;
    let topic_b = TopicId::generate();
    let lead_b = ThreadId::generate();
    let create_b = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            slug: "resume-lower-target".to_owned(),
            title: "Resume Lower Target".to_owned(),
            brief_md: "# Resume Lower Target\nBrief".to_owned(),
            lead_thread_id: lead_b.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::Full,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(10),
            projects: Vec::<TopicProjectLinkInput>::new(),
        })
        .await
        .unwrap();
    assert_eq!(create_b.status, CommandReceiptStatus::Accepted);

    let run_a = seed_human_run(&orch, &lead_a);
    let busy_run_b = seed_human_run(&orch, &lead_b);
    {
        let now = IsoDateTime::now();
        let db = orch.db();
        let mut db = db.lock().unwrap();
        db.transaction(|tx| {
            let mut shell_b = ProjectionStore::get_thread_shell(tx, &lead_b)?.unwrap();
            shell_b.runtime_mode = RuntimeMode::FullAccess;
            shell_b.status = cgear_contracts::ThreadStatus::Running;
            shell_b.active_run_id = Some(busy_run_b.clone());
            shell_b.latest_run_id = Some(busy_run_b.clone());
            shell_b.updated_at = now;
            ProjectionStore::upsert_thread(tx, &shell_b)?;
            Ok::<(), anyhow::Error>(())
        })
        .unwrap();
    }

    orch.create_topic_handoff_grant(&topic_a, &topic_b, TopicHandoffGrantScope::Always)
        .unwrap();

    // Queue a FullAccess handoff while target Topic B Lead is busy.
    let queued_handoff = match orch
        .submit_topic_handoff(SubmitTopicHandoffInput {
            source_topic_id: topic_a,
            source_thread_id: lead_a,
            source_run_id: run_a,
            target_topic_id: topic_b.clone(),
            sender_agent: Some("Full Source".to_owned()),
            task_brief: "FullAccess handoff queued before pause and ceiling drop".to_owned(),
            expected_output: "Summary".to_owned(),
            deliverables: vec![],
        })
        .await
        .unwrap()
    {
        TopicHandoffSubmitOutcome::Dispatched { handoff, .. } => handoff,
        other => panic!("expected Dispatched (queued), got {other:?}"),
    };
    let queued_run_id = queued_handoff.target_run_id.clone().expect("queued run id");
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &queued_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(run.status, RunStatus::Queued);
        assert_eq!(run.runtime_mode, RuntimeMode::FullAccess);
        assert_eq!(
            run.delegation_grant.unwrap().runtime_ceiling,
            RuntimeMode::FullAccess
        );
    }

    // Pause target Topic B before its busy Lead run settles.
    let pause = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            expected_revision: None,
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
    assert_eq!(pause.status, CommandReceiptStatus::Accepted);

    // Finish the busy Lead run while paused; the handoff remains queued.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_b.clone(),
        run_id: busy_run_b,
        native_turn_id: None,
        summary: Some("Busy turn done while paused".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    {
        let db = orch.db();
        let db = db.lock().unwrap();
        let run = ProjectionStore::get_run(db.connection(), &queued_run_id)
            .unwrap()
            .unwrap();
        assert_eq!(run.status, RunStatus::Queued);
    }

    // Single combined TopicUpdate: resume automation AND lower worker_runtime_ceiling.
    let resume_and_lower = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_b.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: Some(RuntimeMode::ApprovalRequired),
            auto_dream_enabled: None,
            automation_paused: Some(false),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();
    assert_eq!(resume_and_lower.status, CommandReceiptStatus::Accepted);

    let updated_topic = orch.get_topic_shell(&topic_b).unwrap().expect("topic B");
    assert!(!updated_topic.automation_paused);
    assert_eq!(
        updated_topic.worker_runtime_ceiling,
        RuntimeMode::ApprovalRequired
    );

    // The promoted handoff run MUST use the updated ceiling and revision from that same TopicUpdate.
    let db = orch.db();
    let db = db.lock().unwrap();
    let promoted = ProjectionStore::get_run(db.connection(), &queued_run_id)
        .unwrap()
        .unwrap();
    assert_eq!(promoted.runtime_mode, RuntimeMode::ApprovalRequired);
    let grant = promoted.delegation_grant.expect("delegation grant");
    assert_eq!(grant.runtime_ceiling, RuntimeMode::ApprovalRequired);
    assert_eq!(grant.topic_revision, Some(updated_topic.revision));
    let shell_b = ProjectionStore::get_thread_shell(db.connection(), &lead_b)
        .unwrap()
        .unwrap();
    assert_eq!(shell_b.active_run_id.as_ref(), Some(&queued_run_id));
    assert_eq!(shell_b.status, cgear_contracts::ThreadStatus::Running);
    assert_eq!(shell_b.runtime_mode, RuntimeMode::FullAccess);
}
