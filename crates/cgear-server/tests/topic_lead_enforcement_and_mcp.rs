use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::*;
use cgear_core::persistence::Database;
use cgear_core::{EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry};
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
    turns: Arc<Mutex<Vec<ProviderStartTurnInput>>>,
    event_tx: Arc<Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>>,
    compact_during_next_turn: Arc<Mutex<bool>>,
    fail_next_turn_async: Arc<Mutex<bool>>,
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
            turns: Arc::new(Mutex::new(Vec::new())),
            event_tx: Arc::new(Mutex::new(None)),
            compact_during_next_turn: Arc::new(Mutex::new(false)),
            fail_next_turn_async: Arc::new(Mutex::new(false)),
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
    async fn close_session(&self, _: &SessionId) -> Result<(), ProviderAdapterError> {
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
    let scratch_project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "strict-topic".into(),
            title: "Strict Topic".into(),
            brief_md: "Initial brief v1".into(),
            lead_thread_id: lead_thread_id.clone(),
            scratch_project_id,
            provider_instance_id: ProviderInstanceId::new("agy-advisory"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("agy-advisory"),
                model: "default".into(),
                options: vec![],
            },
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
        scratch_project_id: ProjectId::generate(),
        provider_instance_id: ProviderInstanceId::new("codex-enforced"),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("codex-enforced"),
            model: "default".into(),
            options: vec![],
        },
        strict_enforcement: true,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![],
    })
    .await
    .unwrap();

    // User creates a locked constraint entry
    orch.dispatch(OrchestrationCommand::TopicMemoryUpsert {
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

    // 1. Eager discovery in DeferredProxy mode exposes all 5 cgear_topic_* tools
    let eager_tools: Vec<String> = svc
        .list_tools_for_mode(McpToolExposureMode::DeferredProxy)
        .into_iter()
        .filter_map(|t| t.get("name").and_then(Value::as_str).map(ToOwned::to_owned))
        .collect();
    for expected in [
        "cgear_topic_get",
        "cgear_topic_memory_list",
        "cgear_topic_memory_get",
        "cgear_topic_memory_upsert",
        "cgear_topic_memory_supersede",
    ] {
        assert!(eager_tools.contains(&expected.to_owned()), "missing eager tool {expected}: {eager_tools:?}");
    }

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

#[tokio::test]
async fn resummarize_run_cannot_delegate_or_message_workers() {
    let dir = TempDir::new("cgear-resummarize-mcp");
    let db = Database::open(&dir.path().join("cgear.db")).expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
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
    let lead = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: TopicId::generate(),
        slug: "resummarize".into(),
        title: "Resummarize".into(),
        brief_md: String::new(),
        lead_thread_id: lead.clone(),
        scratch_project_id: ProjectId::generate(),
        provider_instance_id: ProviderInstanceId::new("codex-enforced"),
        model_selection: model.clone(),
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
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead.clone(),
        run_id: lead_run.clone(),
        text: "Delegate".into(),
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
    let task_id = DelegatedTaskId::generate();
    let worker = ThreadId::generate();
    let worker_run = RunId::generate();
    orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
        command_id: CommandId::generate(),
        task_id: task_id.clone(),
        parent_thread_id: lead.clone(),
        parent_run_id: lead_run.clone(),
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
        wake_policy: DelegatedWakePolicy::OnComplete,
        target_project_id: Some(project_id),
        target_thread_id: None,
        context_policy: None,
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker,
        run_id: worker_run.clone(),
        native_turn_id: None,
        summary: Some("done".into()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.mark_delegated_task_delivered_by(&task_id, Some(&lead_run))
        .await
        .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnFailed {
        thread_id: lead.clone(),
        run_id: lead_run,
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
            thread_id: lead.clone(),
            run_id: recovery.clone(),
            results: vec![DelegatedResultRef {
                task_id: task_id.clone(),
                child_run_id: worker_run,
            }],
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);

    let svc = OrchestratorMcpService::new(
        orch.clone(),
        registry,
        McpRunScope {
            parent_thread_id: lead,
            parent_run_id: recovery,
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    );
    for blocked in ["delegate_task", "cgear_thread_send", "task_cancel", "cgear_task_dispose"] {
        let err = svc
            .call_tool(blocked, &json!({}))
            .await
            .expect_err("dispatch tools are blocked while re-summarizing");
        assert_eq!(err.code, "tool_unavailable", "{blocked}: {err:?}");
    }
    let status = svc
        .call_tool("task_status", &json!({ "taskId": task_id }))
        .await
        .expect("persisted results stay readable");
    assert_eq!(status["summary"], "done");
}
