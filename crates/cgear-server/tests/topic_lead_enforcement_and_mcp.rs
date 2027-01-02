use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::*;
use cgear_core::persistence::Database;
use cgear_core::{
    EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry,
    ProviderRuntimeRecoveryService, USAGE_LIMIT_RETRY_NOTE_PREFIX,
};
use cgear_server::mcp::{McpRunScope, McpToolExposureMode, OrchestratorMcpService};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tokio::sync::{Mutex, mpsc};

struct TempDir(PathBuf);
impl TempDir {
    fn new(prefix: &str) -> Self {
        let p = std::env::temp_dir().join(format!("{prefix}-{}", SessionId::generate()));
        std::fs::create_dir_all(&p).expect("create temp dir");
        Self(p)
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

#[derive(Clone)]
struct RecordingLeadAdapter {
    instance_id: ProviderInstanceId,
    enforcement: LeadEnforcementLevel,
    disposition: SessionOpenDisposition,
    opens: Arc<Mutex<Vec<ProviderOpenSessionInput>>>,
    closed_sessions: Arc<Mutex<Vec<SessionId>>>,
    turns: Arc<Mutex<Vec<ProviderStartTurnInput>>>,
    event_tx: Arc<Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>>,
    compact_during_next_turn: Arc<Mutex<bool>>,
    fail_next_turn_async: Arc<Mutex<bool>>,
    rate_limit_turns_containing: Arc<Mutex<Vec<&'static str>>>,
    open_session_entered: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    open_session_release: Arc<Mutex<Option<tokio::sync::oneshot::Receiver<()>>>>,
}

impl RecordingLeadAdapter {
    fn new(
        id: &str,
        enforcement: LeadEnforcementLevel,
        disposition: SessionOpenDisposition,
    ) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(id),
            enforcement,
            disposition,
            opens: Arc::new(Mutex::new(Vec::new())),
            closed_sessions: Arc::new(Mutex::new(Vec::new())),
            turns: Arc::new(Mutex::new(Vec::new())),
            event_tx: Arc::new(Mutex::new(None)),
            compact_during_next_turn: Arc::new(Mutex::new(false)),
            fail_next_turn_async: Arc::new(Mutex::new(false)),
            rate_limit_turns_containing: Arc::new(Mutex::new(Vec::new())),
            open_session_entered: Arc::new(Mutex::new(None)),
            open_session_release: Arc::new(Mutex::new(None)),
        }
    }

    async fn emit_context_compacted(&self, session_id: SessionId, thread_id: ThreadId) {
        if let Some(tx) = self.event_tx.lock().await.as_ref() {
            let _ = tx.send(ProviderEvent::ContextCompacted {
                session_id,
                thread_id,
                run_id: None,
                reason: Some("auto_compact".into()),
                compacted_at: IsoDateTime::now(),
            });
        }
    }
}

#[async_trait]
impl ProviderAdapter for RecordingLeadAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }
    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Codex
    }
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: true,
                supports_runtime_mode_switch_in_session: true,
                can_resume_after_restart: true,
            },
            turns: ProviderTurnCapabilities {
                supports_interrupt: true,
                supports_active_steering: true,
                steering_applied_ack: false,
                supports_queued_messages: true,
                emits_turn_started: true,
                emits_turn_completed: true,
            },
            streaming: ProviderStreamingCapabilities {
                streams_assistant_text: true,
                streams_reasoning: false,
                streams_tool_output: false,
            },
            tools: ProviderToolCapabilities {
                emits_tool_started: true,
                emits_tool_completed: true,
                supports_mcp_tools: true,
            },
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: true,
                supports_file_change_approval: true,
                supports_structured_questions: true,
            },
            runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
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
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "default".into(),
            label: Some("Default".into()),
            description: None,
            options: vec![],
            context_window: None,
            is_default: Some(true),
        }])
    }
    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        self.opens.lock().await.push(input.clone());
        *self.event_tx.lock().await = Some(events);
        if let Some(tx) = self.open_session_entered.lock().await.take() {
            let _ = tx.send(());
        }
        if let Some(rx) = self.open_session_release.lock().await.take() {
            let _ = rx.await;
        }
        Ok(ProviderOpenSessionOutput {
            native_thread_id: format!("native-{}", input.session_id),
            disposition: self.disposition,
        })
    }
    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        self.turns.lock().await.push(input.clone());
        let trigger_compact = {
            let mut flag = self.compact_during_next_turn.lock().await;
            let prev = *flag;
            *flag = false;
            prev
        };
        if trigger_compact {
            if let Some(tx) = self.event_tx.lock().await.as_ref() {
                let _ = tx.send(ProviderEvent::ContextCompacted {
                    session_id: input.session_id.clone(),
                    thread_id: input.thread_id.clone(),
                    run_id: Some(input.run_id.clone()),
                    reason: Some("in_flight_compact".into()),
                    compacted_at: IsoDateTime::now(),
                });
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        let fail_async = {
            let mut flag = self.fail_next_turn_async.lock().await;
            let prev = *flag;
            *flag = false;
            prev
        };
        if fail_async {
            if let Some(tx) = self.event_tx.lock().await.as_ref() {
                let _ = tx.send(ProviderEvent::TurnFailed {
                    thread_id: input.thread_id,
                    run_id: input.run_id,
                    native_turn_id: None,
                    message: "async MCP init failed".into(),
                    code: None,
                    retryable: false,
                    failed_at: IsoDateTime::now(),
                });
            }
            // Deliberately sleep before returning Ok(()) to test the race where TurnFailed
            // is processed by ProviderEventIngestor BEFORE start_turn() returns.
            tokio::time::sleep(Duration::from_millis(80)).await;
            return Ok(());
        }
        if self
            .rate_limit_turns_containing
            .lock()
            .await
            .iter()
            .any(|marker| input.message.text.contains(marker))
        {
            if let Some(tx) = self.event_tx.lock().await.as_ref() {
                let _ = tx.send(ProviderEvent::TurnFailed {
                    thread_id: input.thread_id,
                    run_id: input.run_id,
                    native_turn_id: None,
                    message: "HTTP 429 too many requests; retry after 1s".into(),
                    code: Some("429".into()),
                    retryable: true,
                    failed_at: IsoDateTime::now(),
                });
            }
            return Ok(());
        }
        if let Some(tx) = self.event_tx.lock().await.as_ref() {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: None,
                started_at: IsoDateTime::now(),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: Some("ok".into()),
                usage: None,
                completed_at: IsoDateTime::now(),
            });
        }
        Ok(())
    }
    async fn steer_turn(&self, _: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
    async fn interrupt_turn(&self, _: ProviderInterruptTurnInput) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
    async fn respond_to_request(
        &self,
        _: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        self.closed_sessions.lock().await.push(session_id.clone());
        Ok(())
    }
}

async fn wait_for_run_terminal(orch: &Orchestrator, run_id: &RunId) -> RunRecord {
    for _ in 0..100 {
        {
            let db = orch.db().lock().unwrap();
            if let Some(run) = cgear_core::projection::ProjectionStore::get_run(db.connection(), run_id).unwrap()
                && run.status.is_terminal()
            {
                return run;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("run {run_id} did not reach terminal state");
}

#[tokio::test]
async fn strict_enforcement_refuses_advisory_and_injects_l2_on_create_update_and_compaction() {
    let dir = TempDir::new("cgear-lead-enf");
    let db = Database::open(&dir.path().join("cgear.db")).expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());

    let enforced = Arc::new(RecordingLeadAdapter::new(
        "codex-enforced",
        LeadEnforcementLevel::Enforced,
        SessionOpenDisposition::Created,
    ));
    let advisory = Arc::new(RecordingLeadAdapter::new(
        "agy-advisory",
        LeadEnforcementLevel::Advisory,
        SessionOpenDisposition::Created,
    ));

    let registry = ProviderRegistry::new();
    registry.register(enforced.clone(), "Codex Enforced", true);
    registry.register(advisory.clone(), "Agy Advisory", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    // Create a strict Topic pointing at advisory provider -> turn MUST fail (refused, no silent downgrade)
    let topic_id = TopicId::generate();
    let lead_thread_id = ThreadId::generate();
    let _scratch_project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "strict-topic".into(),
            title: "Strict Topic".into(),
            brief_md: "Initial brief v1".into(),
            lead_thread_id: lead_thread_id.clone(),
            provider_instance_id: ProviderInstanceId::new("agy-advisory"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("agy-advisory"),
                model: "default".into(),
                options: vec![],
            },
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![],
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let run_fail = RunId::generate();
    let send_rec = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_thread_id.clone(),
            run_id: run_fail.clone(),
            text: "hello advisory".into(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: Some(ModelSelection {
                instance_id: ProviderInstanceId::new("agy-advisory"),
                model: "default".into(),
                options: vec![],
            }),
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: vec![],
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(send_rec.status, CommandReceiptStatus::Accepted);
    let failed_run = wait_for_run_terminal(&orch, &run_fail).await;
    assert_eq!(failed_run.status, RunStatus::Failed);
    assert!(
        failed_run.error.as_deref().unwrap_or("").contains("strict Lead enforcement"),
        "expected strict enforcement error, got {:?}",
        failed_run.error
    );
    assert!(advisory.opens.lock().await.is_empty(), "must never open advisory session");

    // Switch to Enforced provider -> succeeds, injects L0 + L2 snapshot
    let run1 = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_thread_id.clone(),
        run_id: run1.clone(),
        text: "first turn".into(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: Some(ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        }),
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: vec![],
        output_schema: None,
    })
    .await
    .unwrap();
    let settled1 = wait_for_run_terminal(&orch, &run1).await;
    assert_eq!(settled1.status, RunStatus::Completed);

    {
        let opens = enforced.opens.lock().await;
        assert_eq!(opens.len(), 1);
        assert_eq!(
            opens[0].runtime_policy.lead_gating,
            Some(LeadGatingPolicy::CoordinatorReadOnly)
        );
        let l0 = opens[0].developer_instructions.as_deref().unwrap();
        assert!(l0.contains("Topic Lead Coordinator"));
        assert!(!l0.contains("Initial brief v1"), "L0 must not embed dynamic brief");

        let turns = enforced.turns.lock().await;
        assert_eq!(turns.len(), 1);
        assert!(turns[0].message.text.contains("<topic_brief untrusted_data=\"true\">"));
        assert!(turns[0].message.text.contains("Initial brief v1"));
    }

    // Second turn with unchanged revision on reused session -> NO duplicate L2 injection
    let run2 = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_thread_id.clone(),
        run_id: run2.clone(),
        text: "second turn".into(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: Some(ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        }),
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: vec![],
        output_schema: None,
    })
    .await
    .unwrap();
    assert_eq!(wait_for_run_terminal(&orch, &run2).await.status, RunStatus::Completed);
    {
        let turns = enforced.turns.lock().await;
        assert_eq!(turns.len(), 2);
        assert!(!turns[1].message.text.contains("<topic_brief"));
    }

    // Native in-session ContextCompacted event -> third turn MUST re-inject L2 snapshot!
    let active_sid = enforced.opens.lock().await[0].session_id.clone();
    enforced.emit_context_compacted(active_sid.clone(), lead_thread_id.clone()).await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Turn 3: also trigger an in-flight ContextCompacted BEFORE start_turn returns (race test!)
    *enforced.compact_during_next_turn.lock().await = true;
    let run3 = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_thread_id.clone(),
        run_id: run3.clone(),
        text: "after native compact".into(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: Some(ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        }),
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: vec![],
        output_schema: None,
    })
    .await
    .unwrap();
    assert_eq!(wait_for_run_terminal(&orch, &run3).await.status, RunStatus::Completed);
    {
        let turns = enforced.turns.lock().await;
        assert_eq!(turns.len(), 3);
        assert!(
            turns[2].message.text.contains("<topic_brief untrusted_data=\"true\">"),
            "must re-inject L2 after native ContextCompacted"
        );
    }

    // Turn 4: in-flight ContextCompacted during Turn 3 MUST NOT have been clobbered by mark_topic_snapshot_injected!
    let run4 = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_thread_id.clone(),
        run_id: run4.clone(),
        text: "after in-flight compact race".into(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: Some(ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        }),
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: vec![],
        output_schema: None,
    })
    .await
    .unwrap();
    assert_eq!(wait_for_run_terminal(&orch, &run4).await.status, RunStatus::Completed);
    {
        let turns = enforced.turns.lock().await;
        assert_eq!(turns.len(), 4);
        assert!(
            turns[3].message.text.contains("<topic_brief untrusted_data=\"true\">"),
            "in-flight ContextCompacted during Turn 3 must still trigger L2 re-injection on Turn 4"
        );
    }

    // Turn 5: trigger compaction AND async TurnFailed arriving BEFORE start_turn returns!
    enforced.emit_context_compacted(active_sid.clone(), lead_thread_id.clone()).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    *enforced.fail_next_turn_async.lock().await = true;
    let run5 = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_thread_id.clone(),
        run_id: run5.clone(),
        text: "will fail async".into(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: Some(ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        }),
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: vec![],
        output_schema: None,
    })
    .await
    .unwrap();
    assert_eq!(wait_for_run_terminal(&orch, &run5).await.status, RunStatus::Failed);

    let run6 = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_thread_id.clone(),
        run_id: run6.clone(),
        text: "retry after async fail".into(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: Some(ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        }),
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: vec![],
        output_schema: None,
    })
    .await
    .unwrap();
    assert_eq!(wait_for_run_terminal(&orch, &run6).await.status, RunStatus::Completed);
    {
        let turns = enforced.turns.lock().await;
        assert_eq!(turns.len(), 6);
        assert!(
            turns[5].message.text.contains("<topic_brief untrusted_data=\"true\">"),
            "retry after async TurnFailed must re-inject L2"
        );
    }

    worker.shutdown().await;
}

#[tokio::test]
async fn topic_lead_mcp_tools_are_eager_enforced_and_block_mutating_tools() {
    let dir = TempDir::new("cgear-lead-mcp");
    let db = Database::open(&dir.path().join("cgear.db")).expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let enforced = Arc::new(RecordingLeadAdapter::new(
        "codex-enforced",
        LeadEnforcementLevel::Enforced,
        SessionOpenDisposition::Created,
    ));
    let registry = ProviderRegistry::new();
    registry.register(enforced, "Codex Enforced", true);

    let topic_id = TopicId::generate();
    let lead_thread_id = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: topic_id.clone(),
        slug: "mcp-topic".into(),
        title: "MCP Topic".into(),
        brief_md: "Brief for MCP".into(),
        lead_thread_id: lead_thread_id.clone(),
        provider_instance_id: ProviderInstanceId::new("codex-enforced"),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        },
        lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
        strict_enforcement: true,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![],
    })
    .await
    .unwrap();

    // User creates a locked constraint entry
    orch.dispatch(OrchestrationCommand::TopicMemoryUpsert {
        summary: None,
        injection_scope: Some(cgear_contracts::TopicMemoryInjectionScope::Always),
        command_id: CommandId::generate(),
        topic_id: topic_id.clone(),
        slug: "hard-rule".into(),
        kind: TopicMemoryKind::Constraint,
        content: "Never push directly to main".into(),
        author: TopicMemoryAuthor::User,
        locked: Some(true),
        expected_revision: None,
        source_anchors: vec![],
        event_date: None,
        review_after: None,
        project_id: None,
    })
    .await
    .unwrap();

    let svc = OrchestratorMcpService::new(
        orch.clone(),
        registry,
        McpRunScope {
            parent_thread_id: lead_thread_id,
            parent_run_id: RunId::generate(),
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    );

    // 1. Eager discovery in DeferredProxy mode exposes Topic recall and memory tools
    let eager_tools: Vec<String> = svc
        .list_tools_for_mode(McpToolExposureMode::DeferredProxy)
        .into_iter()
        .filter_map(|t| t.get("name").and_then(Value::as_str).map(ToOwned::to_owned))
        .collect();
    for expected in [
        "cgear_topic_get",
        "cgear_topic_thread_find",
        "cgear_topic_memory_list",
        "cgear_topic_memory_get",
        "cgear_topic_memory_upsert",
        "cgear_topic_memory_supersede",
    ] {
        assert!(eager_tools.contains(&expected.to_owned()), "missing eager tool {expected}: {eager_tools:?}");
    }

    for name in ["delegate_candidates", "promote_candidate"] {
        assert!(!eager_tools.iter().any(|n| n == name));
        assert!(svc.call_tool(name, &json!({})).await.unwrap_err().message.contains("v2"));
        let search = svc.call_tool("tool_search", &json!({"query": name})).await.unwrap();
        assert!(!search.to_string().contains(name));
    }
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }
    for name in ["delegate_candidates", "promote_candidate"] {
        assert!(!svc.list_tools().iter().any(|tool| tool["name"] == name));
        assert!(svc.call_tool(name, &json!({})).await.unwrap_err().message.contains("LayerFS"));
    }
    let config = cgear_workspace::LayerfsBackendConfig::new("layerfs", dir.path(), dir.path());
    orch.set_workspace_backend(Arc::new(cgear_workspace::LayerfsBackend::new(config)));
    for name in ["delegate_candidates", "promote_candidate"] {
        assert!(svc.list_tools().iter().any(|tool| tool["name"] == name));
    }
    let invalid = svc.call_tool("delegate_candidates", &json!({"candidates":[{}]})).await.unwrap_err();
    assert!(invalid.message.contains("2–6"));

    // 2. cgear_topic_get & memory upsert/get/list/supersede work
    let got = svc.call_tool("cgear_topic_get", &json!({})).await.expect("topic_get");
    assert_eq!(got["briefMarkdown"], "Brief for MCP");
    assert_eq!(got["memorySummary"]["lockedCount"], 1);

    let upserted = svc
        .call_tool(
            "cgear_topic_memory_upsert",
            &json!({
                "slug": "lead-note",
                "kind": "fact",
                "content": "Initial fact",
                "summary": "UniqueIndexLabel",
                "injectionScope": "lead_only",
                "sourceAnchors": [{
                    "threadId": "th_1",
                    "sentAt": "2026-12-26T10:00:00Z",
                    "timeZone": "Asia/Shanghai"
                }]
            }),
        )
        .await
        .expect("lead upsert");
    let entry_id = upserted["entry"]["id"].as_str().unwrap().to_owned();
    assert_eq!(upserted["entry"]["author"], "lead");
    assert_eq!(upserted["entry"]["locked"], false);
    assert_eq!(upserted["entry"]["summary"], "UniqueIndexLabel");
    assert_eq!(upserted["entry"]["injectionScope"], "lead_only");
    let list = svc.call_tool("cgear_topic_memory_list", &json!({
        "query": "UniqueIndexLabel", "injectionScope": "lead_only"
    })).await.unwrap();
    assert_eq!(list["total"], 1);
    assert_eq!(list["entries"][0], upserted["entry"]);
    let filtered = svc.call_tool("cgear_topic_memory_list", &json!({
        "query": "UniqueIndexLabel", "injectionScope": "always"
    })).await.unwrap();
    assert_eq!(filtered["total"], 0);
    assert!(svc.call_tool("cgear_topic_memory_list", &json!({"injectionScope":"invalid"})).await.is_err());

    // Lead cannot overwrite user-locked entry
    let locked_err = svc
        .call_tool(
            "cgear_topic_memory_upsert",
            &json!({
                "slug": "hard-rule",
                "kind": "constraint",
                "content": "Attempted override",
                "expectedRevision": 1
            }),
        )
        .await
        .expect_err("lead must not edit locked entry");
    assert_eq!(locked_err.code, "rejected");

    // Lead can supersede its own unlocked entry
    let sup = svc
        .call_tool(
            "cgear_topic_memory_supersede",
            &json!({
                "entryId": entry_id,
                "expectedRevision": 1
            }),
        )
        .await
        .expect("supersede unlocked");
    assert_eq!(sup["entry"]["status"], "superseded");

    // 3. Single-point allowlist blocks mutating tools both directly and via tool_call proxy
    for blocked in ["cgear_project_clone", "cgear_project_delete", "create_threads", "request_secret"] {
        let direct = svc.call_tool(blocked, &json!({})).await.expect_err("must block direct");
        assert_eq!(direct.code, "tool_unavailable", "direct {blocked}: {direct:?}");

        let via_proxy = svc
            .call_tool("tool_call", &json!({ "name": blocked, "arguments": {} }))
            .await
            .expect_err("must block via tool_call");
        assert_eq!(via_proxy.code, "tool_unavailable", "proxy {blocked}: {via_proxy:?}");
    }
}

struct InterruptedSummary {
    dir: TempDir,
    orch: Orchestrator,
    registry: ProviderRegistry,
    adapter: Arc<RecordingLeadAdapter>,
    parent: ThreadId,
    worker: ThreadId,
    task_id: DelegatedTaskId,
    recovery: RunId,
}

impl InterruptedSummary {
    /// A Topic Lead or ordinary parent whose summary failed, with a re-summarize
    /// turn just requested.
    async fn new(plain: bool) -> Self {
        let dir = TempDir::new("cgear-resummarize-mcp");
        let db = Database::open(&dir.path().join("cgear.db")).expect("db");
        let orch = Orchestrator::new(db, OrchestratorConfig::default());
        orch.set_topic_cwd_root(dir.path().join("topic-scratch"));
        let registry = ProviderRegistry::new();
        let adapter = Arc::new(RecordingLeadAdapter::new(
            "codex-enforced",
            LeadEnforcementLevel::Enforced,
            SessionOpenDisposition::Created,
        ));
        registry.register(adapter.clone(), "Codex Enforced", true);
        let model = ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        };
        let project_id = ProjectId::generate();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "repo".into(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .unwrap();
        let parent = ThreadId::generate();
        let create = if plain {
            OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: parent.clone(),
                project_id: Some(project_id.clone()),
                title: "Parent".into(),
                model_selection: model.clone(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: vec![],
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            }
        } else {
            OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id: TopicId::generate(),
                slug: "resummarize".into(),
                title: "Resummarize".into(),
                brief_md: String::new(),
                lead_thread_id: parent.clone(),
                provider_instance_id: ProviderInstanceId::new("codex-enforced"),
                model_selection: model.clone(),
                lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
                strict_enforcement: false,
                worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
                max_auto_turns_per_human_turn: Some(15),
                projects: vec![TopicProjectLinkInput {
                    project_id: project_id.clone(),
                    is_primary: true,
                    note: String::new(),
                }],
            }
        };
        orch.dispatch(create).await.unwrap();

        let parent_run = RunId::generate();
        let receipt = orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: parent.clone(),
                run_id: parent_run.clone(),
                text: "Delegate".into(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: vec![],
                output_schema: Some(json!({ "type": "string" })),
            })
            .await
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
        let task_id = DelegatedTaskId::generate();
        let worker = ThreadId::generate();
        let worker_run = RunId::generate();
        let receipt = orch
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: task_id.clone(),
                parent_thread_id: parent.clone(),
                parent_run_id: parent_run.clone(),
                child_thread_id: worker.clone(),
                child_run_id: worker_run.clone(),
                title: "Worker".into(),
                task: "Work".into(),
                role: None,
                model_selection: model,
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: Some(WorkspaceMode::Shared),
                workspace_backend: None,
                wake_policy: DelegatedWakePolicy::OnComplete,
                target_project_id: Some(project_id),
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
            receipt.status,
            CommandReceiptStatus::Accepted,
            "{:?}",
            receipt.error
        );
        orch.ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: worker.clone(),
            run_id: worker_run.clone(),
            native_turn_id: None,
            summary: Some("done".into()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
        orch.mark_delegated_task_delivered_by(&task_id, Some(&parent_run))
            .await
            .unwrap();
        orch.ingest_provider_event(ProviderEvent::TurnFailed {
            thread_id: parent.clone(),
            run_id: parent_run,
            native_turn_id: None,
            message: "disconnected".into(),
            code: None,
            retryable: true,
            failed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

        let recovery = RunId::generate();
        let receipt = orch
            .dispatch(OrchestrationCommand::LeadResummarize {
                command_id: CommandId::generate(),
                thread_id: parent.clone(),
                run_id: recovery.clone(),
                results: vec![DelegatedResultRef {
                    task_id: task_id.clone(),
                    child_run_id: worker_run,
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
        Self {
            dir,
            orch,
            registry,
            adapter,
            parent,
            worker,
            task_id,
            recovery,
        }
    }

    fn mcp(&self) -> OrchestratorMcpService {
        OrchestratorMcpService::new(
            self.orch.clone(),
            self.registry.clone(),
            McpRunScope {
                parent_thread_id: self.parent.clone(),
                parent_run_id: self.recovery.clone(),
                session_epoch: 1,
                effective_runtime_mode: RuntimeMode::FullAccess,
                active: true,
            },
        )
    }

    fn runs(&self, thread: &ThreadId) -> Vec<RunRecord> {
        self.orch
            .get_thread_detail(thread)
            .unwrap()
            .expect("thread")
            .runs
    }
}

async fn send(orch: &Orchestrator, thread: &ThreadId, run: &RunId, text: &str) {
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread.clone(),
            run_id: run.clone(),
            text: text.into(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: true,
            fresh_context: false,
            restart_active: false,
            attachments: vec![],
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "{:?}",
        receipt.error
    );
}

async fn assert_recovery_tools_are_read_only(fx: &InterruptedSummary) {
    let svc = fx.mcp();
    let original = fx.runs(&fx.parent)[0].id.clone();
    let submit = json!({ "runId": original, "output": "overwritten" });
    for (tool, args) in [
        ("cgear_submit_output", submit.clone()),
        ("tool_call", json!({ "name": "cgear_submit_output", "arguments": submit })),
    ] {
        let err = svc
            .call_tool(tool, &args)
            .await
            .expect_err("an older run's output cannot be written");
        assert_eq!(err.code, "tool_unavailable", "{tool}: {err:?}");
    }
    assert!(fx.runs(&fx.parent)[0].structured_output.is_none());
    for blocked in [
        "delegate_task",
        "cgear_thread_send",
        "task_cancel",
        "cgear_task_dispose",
        "cgear_topic_memory_upsert",
        "cgear_topic_memory_supersede",
    ] {
        let err = svc
            .call_tool(
                blocked,
                &json!({ "threadId": fx.worker, "message": "Again" }),
            )
            .await
            .expect_err("write tools are blocked while re-summarizing");
        assert_eq!(err.code, "tool_unavailable", "{blocked}: {err:?}");
    }
    let err = svc
        .call_tool(
            "tool_call",
            &json!({ "name": "cgear_thread_send", "arguments": { "threadId": fx.worker, "message": "Again" } }),
        )
        .await
        .expect_err("the proxy cannot reach a blocked tool");
    assert_eq!(err.code, "tool_unavailable", "{err:?}");
    assert_eq!(
        fx.runs(&fx.worker).len(),
        1,
        "the Worker must not run again"
    );
}

#[tokio::test]
async fn resummarize_run_cannot_delegate_or_message_workers() {
    for plain in [false, true] {
        let fx = InterruptedSummary::new(plain).await;
        assert_recovery_tools_are_read_only(&fx).await;
        let status = fx
            .mcp()
            .call_tool("task_status", &json!({ "taskId": fx.task_id }))
            .await
            .expect("persisted results stay readable");
        assert_eq!(status["summary"], "done");
    }
}

#[tokio::test]
async fn restarted_server_leaves_no_unrestricted_resummarize_continuation() {
    for plain in [false, true] {
        let mut fx = InterruptedSummary::new(plain).await;
        fx.orch
            .ingest_provider_event(ProviderEvent::TurnStarted {
                thread_id: fx.parent.clone(),
                run_id: fx.recovery.clone(),
                native_turn_id: None,
                started_at: IsoDateTime::now(),
            })
            .await
            .unwrap();
        let before = fx.runs(&fx.parent).len();
        let db = Database::open(&fx.dir.path().join("cgear.db")).expect("db");
        fx.orch = Orchestrator::new(db, OrchestratorConfig::default());
        ProviderRuntimeRecoveryService::recover_on_startup(&fx.orch)
            .await
            .expect("restart recovery");

        assert_eq!(fx.runs(&fx.parent).len(), before, "plain={plain}");
        // A provider process that outlived the server keeps the restriction.
        assert_recovery_tools_are_read_only(&fx).await;
    }
}

#[tokio::test]
async fn rate_limited_resummarize_turn_schedules_no_retry() {
    for plain in [false, true] {
        let fx = InterruptedSummary::new(plain).await;
        fx.adapter
            .rate_limit_turns_containing
            .lock()
            .await
            .extend(["Re-summarize request", "Unrelated"]);
        let worker = EffectWorker::start(fx.orch.clone(), fx.registry.clone());
        wait_for_failed_run(&fx, &fx.recovery).await;
        // Long enough for a scheduled 1s retry to have fired.
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(fx.runs(&fx.parent).len(), 2, "plain={plain}");
        assert!(retry_notes(&fx).is_empty(), "plain={plain}");

        // The same failure on an ordinary turn is retried.
        let ordinary = RunId::generate();
        send(&fx.orch, &fx.parent, &ordinary, "Unrelated").await;
        wait_for_failed_run(&fx, &ordinary).await;
        for _ in 0..200 {
            if !retry_notes(&fx).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(retry_notes(&fx), vec![Some(ordinary)], "plain={plain}");
        worker.shutdown().await;
    }
}

async fn wait_for_failed_run(fx: &InterruptedSummary, run: &RunId) {
    for _ in 0..500 {
        if fx
            .runs(&fx.parent)
            .iter()
            .any(|r| &r.id == run && r.status == RunStatus::Failed)
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("run {run} did not fail");
}

/// Run ids that have a scheduled usage-limit retry note.
fn retry_notes(fx: &InterruptedSummary) -> Vec<Option<RunId>> {
    fx.orch
        .get_thread_detail(&fx.parent)
        .unwrap()
        .expect("parent")
        .items
        .into_iter()
        .filter_map(|item| match item {
            TurnItem::SystemNote {
                run_id, message, ..
            } if message.starts_with(USAGE_LIMIT_RETRY_NOTE_PREFIX) => Some(run_id),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn lead_mode_toggle_rebuilds_sessions_resolves_cwd_and_guards_open_race() {
    let dir = TempDir::new("cgear-lead-mode");
    let db = Database::open(&dir.path().join("cgear.db")).expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(dir.path().join("topic-scratch"));

    let primary_root = dir.path().join("primary-repo");
    let secondary_root = dir.path().join("secondary-repo");
    std::fs::create_dir_all(&primary_root).unwrap();
    std::fs::create_dir_all(&secondary_root).unwrap();

    let primary_proj = ProjectId::generate();
    let secondary_proj = ProjectId::generate();
    for (id, title, root) in [
        (&primary_proj, "Primary Repo", &primary_root),
        (&secondary_proj, "Secondary Repo", &secondary_root),
    ] {
        let rec = orch
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: id.clone(),
                title: title.into(),
                workspace_root: root.to_string_lossy().into_owned(),
                default_model_selection: None,
            })
            .await
            .unwrap();
        assert_eq!(rec.status, CommandReceiptStatus::Accepted);
    }

    let unsupported = Arc::new(RecordingLeadAdapter::new(
        "full-capable-no-ro",
        LeadEnforcementLevel::Unsupported,
        SessionOpenDisposition::Created,
    ));
    let enforced = Arc::new(RecordingLeadAdapter::new(
        "codex-enforced",
        LeadEnforcementLevel::Enforced,
        SessionOpenDisposition::Created,
    ));
    let registry = ProviderRegistry::new();
    registry.register(enforced.clone(), "Codex Enforced", true);
    registry.register(unsupported.clone(), "Unsupported RO", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let topic_id = TopicId::generate();
    let lead_thread_id = ThreadId::generate();
    let _scratch_project_id = ProjectId::generate();
    let create_rec = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "toggle-mode-cwd".into(),
            title: "Toggle Mode CWD".into(),
            brief_md: "Coordinate repo work.".into(),
            lead_thread_id: lead_thread_id.clone(),
            provider_instance_id: ProviderInstanceId::new("codex-enforced"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("codex-enforced"),
                model: "default".into(),
                options: vec![],
            },
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![
                TopicProjectLinkInput {
                    project_id: primary_proj.clone(),
                    is_primary: true,
                    note: "primary".into(),
                },
                TopicProjectLinkInput {
                    project_id: secondary_proj.clone(),
                    is_primary: false,
                    note: "secondary".into(),
                },
            ],
        })
        .await
        .unwrap();
    assert_eq!(create_rec.status, CommandReceiptStatus::Accepted);

    let scratch_cwd = orch.topic_runtime_cwd(&topic_id).to_string_lossy().into_owned();

    let send_lead = |text: &str, instance: &str| {
        let orch = orch.clone();
        let lead_thread_id = lead_thread_id.clone();
        let text = text.to_owned();
        let instance = instance.to_owned();
        async move {
            let run_id = RunId::generate();
            let rec = orch
                .dispatch(OrchestrationCommand::RunSendMessage {
                    command_id: CommandId::generate(),
                    thread_id: lead_thread_id,
                    run_id: run_id.clone(),
                    text,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    sender_thread_id: None,
                    model_selection: Some(ModelSelection {
                        instance_id: ProviderInstanceId::new(instance),
                        model: "default".into(),
                        options: vec![],
                    }),
                    queue_if_running: false,
                    fresh_context: false,
                    restart_active: false,
                    attachments: vec![],
                    output_schema: None,
                })
                .await
                .unwrap();
            assert_eq!(rec.status, CommandReceiptStatus::Accepted);
            run_id
        }
    };

    // 1. Read-only turn runs in topic_scratch with CoordinatorReadOnly gating & external MCP isolation.
    let run_ro1 = send_lead("turn ro 1", "codex-enforced").await;
    assert_eq!(wait_for_run_terminal(&orch, &run_ro1).await.status, RunStatus::Completed);
    let ro_session_id = {
        let opens = enforced.opens.lock().await;
        assert_eq!(opens.len(), 1);
        assert_eq!(opens[0].runtime_policy.lead_gating, Some(LeadGatingPolicy::CoordinatorReadOnly));
        assert!(opens[0].runtime_policy.isolate_external_mcp);
        assert_eq!(opens[0].runtime_policy.cwd.as_deref(), Some(scratch_cwd.as_str()));
        assert!(opens[0].developer_instructions.as_deref().unwrap().contains("run_command"));
        opens[0].session_id.clone()
    };

    // 2. Toggle to Full -> closes old ReadOnly session and opens fresh session in primary workspace_root.
    let rev = orch.get_topic_shell(&topic_id).unwrap().unwrap().revision;
    let rec = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: Some(rev),
            title: None,
            lead_mode: Some(TopicLeadMode::Full),
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();
    assert_eq!(rec.status, CommandReceiptStatus::Accepted);

    let run_full1 = send_lead("turn full 1", "codex-enforced").await;
    assert_eq!(wait_for_run_terminal(&orch, &run_full1).await.status, RunStatus::Completed);
    let full_session_id = {
        let opens = enforced.opens.lock().await;
        assert_eq!(opens.len(), 2, "must open fresh session on ReadOnly -> Full");
        assert_eq!(opens[1].native_thread_id, None, "must not resume ReadOnly native session");
        assert_eq!(opens[1].runtime_policy.lead_gating, None);
        assert!(!opens[1].runtime_policy.isolate_external_mcp);
        assert_eq!(
            opens[1].runtime_policy.cwd.as_deref(),
            Some(primary_root.to_string_lossy().as_ref())
        );
        assert!(opens[1].developer_instructions.as_deref().unwrap().contains("Full Coordinator mode"));
        let closed = enforced.closed_sessions.lock().await;
        assert!(closed.contains(&ro_session_id), "must close stale ReadOnly session");
        opens[1].session_id.clone()
    };

    // 3. Full mode skips strict_enforcement / Unsupported read-only refusal.
    let run_full_unsup = send_lead("turn full unsup", "full-capable-no-ro").await;
    assert_eq!(
        wait_for_run_terminal(&orch, &run_full_unsup).await.status,
        RunStatus::Completed
    );
    {
        let opens = unsupported.opens.lock().await;
        assert_eq!(opens.len(), 1);
        assert_eq!(opens[0].runtime_policy.lead_gating, None);
        assert_eq!(
            opens[0].runtime_policy.cwd.as_deref(),
            Some(primary_root.to_string_lossy().as_ref())
        );
    }

    // 4. Async race: start a Full turn on codex-enforced, pause inside open_session(), toggle back to ReadOnly.
    // Post-open recheck MUST abort before start_turn and close the newly opened Full session.
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    *enforced.open_session_entered.lock().await = Some(entered_tx);
    *enforced.open_session_release.lock().await = Some(release_rx);
    let turns_before_race = enforced.turns.lock().await.len();

    let run_race = send_lead("turn full race", "codex-enforced").await;
    entered_rx.await.expect("adapter entered open_session");
    let raced_session_id = enforced.opens.lock().await.last().unwrap().session_id.clone();

    let rev_before_race = orch.get_topic_shell(&topic_id).unwrap().unwrap().revision;
    let to_ro = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: Some(rev_before_race),
            title: None,
            lead_mode: Some(TopicLeadMode::ReadOnly),
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();
    assert_eq!(to_ro.status, CommandReceiptStatus::Accepted);
    let _ = release_tx.send(());

    let race_settled = wait_for_run_terminal(&orch, &run_race).await;
    assert_eq!(race_settled.status, RunStatus::Failed);
    assert!(
        race_settled.error.as_deref().unwrap_or("").contains("lead mode changed"),
        "expected lead mode race rejection, got {:?}",
        race_settled.error
    );
    assert_eq!(
        enforced.turns.lock().await.len(),
        turns_before_race,
        "must NOT call start_turn after async switch back to ReadOnly"
    );
    assert!(
        enforced.closed_sessions.lock().await.contains(&raced_session_id),
        "must close raced Full session"
    );
    let _ = full_session_id;

    // 5. Next turn in ReadOnly opens fresh session back in topic_scratch with CoordinatorReadOnly gating.
    let run_ro2 = send_lead("turn ro 2", "codex-enforced").await;
    assert_eq!(wait_for_run_terminal(&orch, &run_ro2).await.status, RunStatus::Completed);
    {
        let opens = enforced.opens.lock().await;
        let last = opens.last().unwrap();
        assert_eq!(last.native_thread_id, None, "must not resume Full native session");
        assert_eq!(last.runtime_policy.lead_gating, Some(LeadGatingPolicy::CoordinatorReadOnly));
        assert!(last.runtime_policy.isolate_external_mcp);
        assert_eq!(last.runtime_policy.cwd.as_deref(), Some(scratch_cwd.as_str()));
    }

    worker.shutdown().await;
}

#[tokio::test]
async fn full_mode_lead_falls_back_to_scratch_cwd_when_no_projects_bound() {
    let dir = TempDir::new("cgear-lead-full-scratch");
    let db = Database::open(&dir.path().join("cgear.db")).expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(dir.path().join("topic-scratch"));

    let adapter = Arc::new(RecordingLeadAdapter::new(
        "codex-full",
        LeadEnforcementLevel::Enforced,
        SessionOpenDisposition::Created,
    ));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Codex Full", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let topic_id = TopicId::generate();
    let lead_thread_id = ThreadId::generate();
    let _scratch_project_id = ProjectId::generate();
    let rec = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "full-no-projects".into(),
            title: "Full No Projects".into(),
            brief_md: "".into(),
            lead_thread_id: lead_thread_id.clone(),
            provider_instance_id: ProviderInstanceId::new("codex-full"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("codex-full"),
                model: "default".into(),
                options: vec![],
            },
            lead_mode: TopicLeadMode::Full,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![],
        })
        .await
        .unwrap();
    assert_eq!(rec.status, CommandReceiptStatus::Accepted);

    let scratch_cwd = orch.topic_runtime_cwd(&topic_id).to_string_lossy().into_owned();
    let run_id = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_thread_id.clone(),
        run_id: run_id.clone(),
        text: "hello scratch full".into(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: Some(ModelSelection {
            instance_id: ProviderInstanceId::new("codex-full"),
            model: "default".into(),
            options: vec![],
        }),
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: vec![],
        output_schema: None,
    })
    .await
    .unwrap();
    assert_eq!(wait_for_run_terminal(&orch, &run_id).await.status, RunStatus::Completed);
    {
        let opens = adapter.opens.lock().await;
        assert_eq!(opens.len(), 1);
        assert_eq!(opens[0].runtime_policy.lead_gating, None);
        assert_eq!(opens[0].runtime_policy.cwd.as_deref(), Some(scratch_cwd.as_str()));
    }

    // Simulate full server restart: shut down worker, reopen SQLite DB + fresh Orchestrator
    // + startup recovery, toggle Full -> ReadOnly (same scratch cwd!), then start a fresh
    // EffectWorker and verify it opens a brand-new session (does NOT resume the persisted
    // Full native thread) AND injects bounded recent-turn handoff on session_epoch=1.
    worker.shutdown().await;
    drop(orch);

    let db2 = Database::open(&dir.path().join("cgear.db")).expect("reopen db");
    let orch2 = Orchestrator::new(db2, OrchestratorConfig::default());
    orch2.set_topic_cwd_root(dir.path().join("topic-scratch"));
    ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
        .await
        .expect("startup recovery");

    let rev = orch2.get_topic_shell(&topic_id).unwrap().unwrap().revision;
    let rec = orch2
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: Some(rev),
            title: None,
            lead_mode: Some(TopicLeadMode::ReadOnly),
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();
    assert_eq!(rec.status, CommandReceiptStatus::Accepted);

    let worker2 = EffectWorker::start(orch2.clone(), registry);
    let run_id_2 = RunId::generate();
    orch2
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_thread_id,
            run_id: run_id_2.clone(),
            text: "continue after restart".into(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: Some(ModelSelection {
                instance_id: ProviderInstanceId::new("codex-full"),
                model: "default".into(),
                options: vec![],
            }),
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: vec![],
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(wait_for_run_terminal(&orch2, &run_id_2).await.status, RunStatus::Completed);
    {
        let opens = adapter.opens.lock().await;
        assert_eq!(opens.len(), 2, "must open fresh session after restart + mode toggle even with identical scratch cwd");
        assert_eq!(opens[1].native_thread_id, None, "must NOT resume old Full native thread after restart");
        assert_eq!(
            opens[1].runtime_policy.lead_gating,
            Some(LeadGatingPolicy::CoordinatorReadOnly)
        );
        assert_eq!(opens[1].runtime_policy.cwd.as_deref(), Some(scratch_cwd.as_str()));
    }
    {
        let turns = adapter.turns.lock().await;
        assert_eq!(turns.len(), 2);
        assert!(
            turns[1].message.text.contains("hello scratch full"),
            "fresh session after mode switch on session_epoch=1 should carry bounded handoff context; got:\n{}",
            turns[1].message.text
        );
    }

    worker2.shutdown().await;
}

#[tokio::test]
async fn workers_read_their_own_delegation_context_and_lead_sees_it_in_task_status() {
    let dir = TempDir::new("cgear-task-context-mcp");
    let db = Database::open(&dir.path().join("cgear.db")).expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(dir.path().join("scratch"));
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(RecordingLeadAdapter::new(
            "codex-enforced",
            LeadEnforcementLevel::Enforced,
            SessionOpenDisposition::Created,
        )),
        "Codex Enforced",
        true,
    );
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("codex-enforced"),
        model: "default".into(),
        options: vec![],
    };
    let project_id = ProjectId::new("proj_ctx_mcp");
    let unbound_id = ProjectId::new("proj_ctx_mcp_unbound");
    for pid in [&project_id, &unbound_id] {
        let root = dir.path().join(pid.as_str());
        std::fs::create_dir_all(&root).unwrap();
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: pid.clone(),
            title: pid.to_string(),
            workspace_root: root.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap();
    }
    let topic_id = TopicId::generate();
    let lead = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "ctx-mcp".into(),
            title: "Context MCP".into(),
            brief_md: "Private brief".into(),
            lead_thread_id: lead.clone(),
            provider_instance_id: ProviderInstanceId::new("codex-enforced"),
            model_selection: model.clone(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: project_id.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    orch.dispatch(OrchestrationCommand::TopicMemoryUpsert {
        summary: None,
        injection_scope: Some(cgear_contracts::TopicMemoryInjectionScope::Always),
        command_id: CommandId::generate(),
        topic_id: topic_id.clone(),
        slug: "hard-rule".into(),
        kind: TopicMemoryKind::Constraint,
        content: "Never push directly to main".into(),
        author: TopicMemoryAuthor::User,
        locked: Some(true),
        expected_revision: None,
        source_anchors: vec![],
        event_date: None,
        review_after: None,
        project_id: None,
    })
    .await
    .unwrap();

    let lead_run = RunId::generate();
    let request = format!("Audit the login flow. {}", "Details. ".repeat(40));
    orch.dispatch_with_session(
        OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            run_id: lead_run.clone(),
            text: request.clone(),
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
    .unwrap();
    let scope = |thread: &ThreadId, run: &RunId| McpRunScope {
        parent_thread_id: thread.clone(),
        parent_run_id: run.clone(),
        session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let lead_svc = OrchestratorMcpService::new(orch.clone(), registry.clone(), scope(&lead, &lead_run));

    // The Lead scopes an advisory decision to the bound project; an unbound project is refused.
    let scoped = lead_svc
        .call_tool(
            "cgear_topic_memory_upsert",
            &json!({ "slug": "repo-uses-sqlite", "kind": "decision", "content": "Use SQLite.", "projectId": project_id }),
        )
        .await
        .expect("scoped upsert");
    assert_eq!(scoped["entry"]["projectId"], json!(project_id));
    assert_eq!(scoped["entry"]["injectionScope"], "on_demand");
    assert_eq!(scoped["entry"]["summary"], "Use SQLite.");
    let private = lead_svc.call_tool("cgear_topic_memory_upsert", &json!({
        "slug": "lead-private", "kind": "fact", "content": "private body",
        "injectionScope": "lead_only", "summary": "private keyword"
    })).await.unwrap();
    let unbound = lead_svc
        .call_tool(
            "cgear_topic_memory_upsert",
            &json!({ "slug": "elsewhere", "kind": "decision", "content": "x", "projectId": unbound_id }),
        )
        .await
        .expect_err("unbound project");
    assert_eq!(unbound.code, "rejected");

    let mut workers = Vec::new();
    for policy in [ThreadContextPolicy::Blind, ThreadContextPolicy::Normal] {
        let (task_id, child, run) = (DelegatedTaskId::generate(), ThreadId::generate(), RunId::generate());
        let receipt = orch
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: task_id.clone(),
                parent_thread_id: lead.clone(),
                parent_run_id: lead_run.clone(),
                child_thread_id: child.clone(),
                child_run_id: run.clone(),
                title: "Review".into(),
                task: "review".into(),
                role: None,
                model_selection: model.clone(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: None,
                workspace_backend: None,
                wake_policy: DelegatedWakePolicy::OnComplete,
                target_project_id: None,
                target_thread_id: None,
                context_policy: Some(policy),
                preset: None,
                acceptance: None,
                reviews_task_id: None,
                from_snapshot: None,
            })
            .await
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
        workers.push((task_id, OrchestratorMcpService::new(orch.clone(), registry.clone(), scope(&child, &run))));
    }
    let (blind_task, blind_svc) = &workers[0];
    let (normal_task, normal_svc) = &workers[1];

    // Blind task context includes only the locked always rule.
    let index = blind_svc
        .call_tool("tool_call", &json!({ "name": "cgear_task_context_get", "arguments": {} }))
        .await
        .expect("blind index");
    assert_eq!(index["taskId"], json!(blind_task));
    assert_eq!(index["sources"], json!([]));
    let constraint_slugs: Vec<&str> = index["constraints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["slug"].as_str().unwrap())
        .collect();
    assert_eq!(constraint_slugs, vec!["hard-rule"]);
    let normal = normal_svc.call_tool("cgear_task_context_get", &json!({})).await.unwrap();
    assert_eq!(normal["sources"][0]["role"], "request");
    assert_eq!(normal["sources"][0]["bytes"], request.len());
    let item_id = normal["sources"][0]["itemId"].as_str().unwrap().to_owned();
    let first = normal_svc
        .call_tool("cgear_task_context_get", &json!({ "itemId": item_id, "maxBytes": 256 }))
        .await
        .expect("first page");
    let second = normal_svc
        .call_tool("cgear_task_context_get", &json!({ "itemId": item_id, "offset": first["nextOffset"] }))
        .await
        .expect("second page");
    assert_eq!(
        format!("{}{}", first["text"].as_str().unwrap(), second["text"].as_str().unwrap()),
        request
    );
    assert_eq!(second["nextOffset"], Value::Null);
    for hidden in [json!({ "itemId": item_id }), json!({ "slug": "repo-uses-sqlite" }), json!({ "brief": true })] {
        let err = blind_svc.call_tool("cgear_task_context_get", &hidden).await.expect_err("hidden from blind");
        assert_eq!(err.code, "not_found", "{hidden}");
    }
    let memory = blind_svc
        .call_tool("cgear_topic_memory_get", &json!({ "slug": "hard-rule" }))
        .await
        .expect_err("blind stays isolated from Topic memory");
    assert_eq!(memory.code, "tool_unavailable");

    // A Worker cannot read another Worker's task context.
    let foreign = normal_svc
        .call_tool("cgear_task_context_get", &json!({ "taskId": blind_task }))
        .await
        .expect_err("foreign task");
    assert_eq!(foreign.code, "not_found");
    let body = normal_svc.call_tool("cgear_topic_memory_get", &json!({"slug":"repo-uses-sqlite"})).await.unwrap();
    assert_eq!(body["entry"]["content"], "Use SQLite.");
    for args in [json!({"slug":"lead-private"}), json!({"entryId":private["entry"]["id"],"includeHistory":true})] {
        let err = normal_svc.call_tool("cgear_topic_memory_get", &args).await.unwrap_err();
        assert_eq!(err.code, "not_found");
    }
    let visible = normal_svc.call_tool("cgear_topic_memory_list", &json!({})).await.unwrap();
    assert_eq!(visible["total"], 2);
    assert_eq!(normal["briefRevision"], 1);

    // The Lead sees which revisions each Worker received.
    let status = lead_svc
        .call_tool("task_status", &json!({ "taskId": normal_task }))
        .await
        .expect("task_status");
    let ctx = &status["delegationContext"];
    assert_eq!(ctx["revision"], 1);
    assert_eq!(ctx["stale"], Value::Null);
    let used: Vec<(&str, u64)> = ctx["constraints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["slug"].as_str().unwrap(), c["revision"].as_u64().unwrap()))
        .collect();
    assert_eq!(used, vec![("hard-rule", 1), ("repo-uses-sqlite", 1)]);

    // Publishing a note does not publish its private history.
    lead_svc.call_tool("cgear_topic_memory_upsert", &json!({
        "slug":"lead-private", "kind":"fact", "content":"public body",
        "expectedRevision":1, "injectionScope":"always"
    })).await.unwrap();
    let published = normal_svc.call_tool("cgear_topic_memory_get", &json!({
        "slug":"lead-private", "includeHistory":true
    })).await.unwrap();
    assert_eq!(published["history"].as_array().unwrap().len(), 1);
    assert_eq!(published["history"][0]["snapshot"]["content"], "public body");
}

#[tokio::test]
async fn task_context_get_preserves_correction_after_agent_noise_and_reports_retention_cap() {
    use cgear_contracts::{Actor, CreationSource, DelegatedNotification, TurnItem, TurnItemId};

    let dir = TempDir::new("cgear-task-context-corr-limit");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(dir.path().join("scratch"));
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(RecordingLeadAdapter::new(
            "codex-enforced",
            LeadEnforcementLevel::Enforced,
            SessionOpenDisposition::Created,
        )),
        "Codex Enforced",
        true,
    );
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("codex-enforced"),
        model: "default".into(),
        options: vec![],
    };
    let project_id = ProjectId::new("proj_ctx_limit");
    let root = dir.path().join(project_id.as_str());
    std::fs::create_dir_all(&root).unwrap();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: "Limit".into(),
        workspace_root: root.to_string_lossy().to_string(),
        default_model_selection: None,
    })
    .await
    .unwrap();
    let topic_id = TopicId::generate();
    let lead = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: topic_id.clone(),
        slug: "ctx-limit".into(),
        title: "Context Limit".into(),
        brief_md: "Brief".into(),
        lead_thread_id: lead.clone(),
        provider_instance_id: ProviderInstanceId::new("codex-enforced"),
        model_selection: model.clone(),
        lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
        strict_enforcement: false,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![TopicProjectLinkInput {
            project_id: project_id.clone(),
            is_primary: true,
            note: String::new(),
        }],
    })
    .await
    .unwrap();

    let lead_run = RunId::generate();
    orch.dispatch_with_session(
        OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            run_id: lead_run.clone(),
            text: "Initial request.".into(),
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
    .unwrap();

    let insert_item = |id: &str, ordinal: i64, actor: Actor, notification: Option<DelegatedNotification>, text: &str| {
        let now = IsoDateTime::now();
        let item = TurnItem::UserMessage {
            id: TurnItemId::new(id),
            thread_id: lead.clone(),
            run_id: None,
            created_by: actor,
            creation_source: if actor == Actor::User {
                CreationSource::Client
            } else {
                CreationSource::Server
            },
            sender_thread_id: None,
            notification,
            text: text.to_owned(),
            attachments: Vec::new(),
            created_at: now.clone(),
        };
        let payload = serde_json::to_string(&item).unwrap();
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, NULL, ?3, ?3, 'user_message', ?4, ?5, ?5)",
                rusqlite::params![id, lead.as_str(), ordinal, payload, now.as_str()],
            )
            .unwrap();
    };

    let mut ordinal = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT MAX(ordinal) FROM turn_items WHERE thread_id = ?1",
                [lead.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
            + 1
    };
    insert_item("corr_1", ordinal, Actor::User, None, "Keep error codes stable.");
    ordinal += 1;
    for i in 0..100 {
        insert_item(
            &format!("wake_noise_{i}"),
            ordinal,
            Actor::Agent,
            Some(DelegatedNotification::DelegatedTask {
                task_ids: vec![DelegatedTaskId::new(format!("t_n_{i}"))],
                title: "noise".into(),
                status: RunStatus::Completed,
                parent_run_id: lead_run.clone(),
            }),
            &format!("Noise {i}"),
        );
        ordinal += 1;
    }

    let scope = |thread: &ThreadId, run: &RunId| McpRunScope {
        parent_thread_id: thread.clone(),
        parent_run_id: run.clone(),
        session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };

    let (task1, child1, run1) = (DelegatedTaskId::generate(), ThreadId::generate(), RunId::generate());
    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task1.clone(),
            parent_thread_id: lead.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: child1.clone(),
            child_run_id: run1.clone(),
            title: "Task 1".into(),
            task: "do work".into(),
            role: None,
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: Some(ThreadContextPolicy::Normal),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);

    // Verify through a reopened database backing a fresh Orchestrator + MCP service.
    let reopened_orch = Orchestrator::new(Database::open(&db_path).expect("reopen"), OrchestratorConfig::default());
    let worker1_svc = OrchestratorMcpService::new(reopened_orch, registry.clone(), scope(&child1, &run1));
    let index1 = worker1_svc
        .call_tool("cgear_task_context_get", &json!({}))
        .await
        .expect("index after reopen");
    assert_eq!(index1["omittedCorrectionCount"], 0);
    assert_eq!(index1["sourcesTruncated"], false);
    assert_eq!(index1["sources"].as_array().unwrap().len(), 2);
    let page = worker1_svc
        .call_tool("cgear_task_context_get", &json!({ "itemId": "corr_1" }))
        .await
        .expect("retrieve surviving correction");
    assert_eq!(page["text"], "Keep error codes stable.");
    assert_eq!(page["role"], "correction");

    // Overflow with 104 more genuine human corrections (105 total).
    for i in 2..=105 {
        insert_item(&format!("corr_{i}"), ordinal, Actor::User, None, &format!("Correction {i}"));
        ordinal += 1;
    }
    let (task2, child2, run2) = (DelegatedTaskId::generate(), ThreadId::generate(), RunId::generate());
    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task2.clone(),
            parent_thread_id: lead.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: child2.clone(),
            child_run_id: run2.clone(),
            title: "Task 2".into(),
            task: "do more work".into(),
            role: None,
            model_selection: model,
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: Some(ThreadContextPolicy::Normal),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let worker2_svc = OrchestratorMcpService::new(orch, registry, scope(&child2, &run2));
    let index2 = worker2_svc
        .call_tool("cgear_task_context_get", &json!({}))
        .await
        .expect("overflow index");
    assert_eq!(index2["omittedCorrectionCount"], 5);
    assert_eq!(index2["sourcesTruncated"], true);
    assert_eq!(index2["sources"].as_array().unwrap().len(), 101);
    assert_eq!(index2["sources"][1]["itemId"], "corr_6");
    assert_eq!(index2["sources"][100]["itemId"], "corr_105");
    let dropped = worker2_svc
        .call_tool("cgear_task_context_get", &json!({ "itemId": "corr_5" }))
        .await
        .expect_err("dropped correction not falsely present");
    assert_eq!(dropped.code, "not_found");
    let kept = worker2_svc
        .call_tool("cgear_task_context_get", &json!({ "itemId": "corr_105" }))
        .await
        .expect("newest correction retained");
    assert_eq!(kept["text"], "Correction 105");
}
