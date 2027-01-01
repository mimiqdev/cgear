use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CompletionDelivery, CreationSource, DelegatedTaskId,
    DelegatedWakePolicy, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RequestId, RequestStatus, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, RuntimeRequestKind, SessionId, ThreadId, UserInputQuestion,
};
use cgear_core::{
    Database, EffectWorker, MAX_OUTPUT_SCHEMA_BYTES, Orchestrator, OrchestratorConfig,
    ProjectionStore, ProviderRegistry,
};
use serde_json::json;

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("mock"),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

fn make_orchestrator(db: Database) -> Orchestrator {
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "structured-output-test".to_owned(),
            ..Default::default()
        },
    )
}

async fn create_project(orch: &Orchestrator) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Structured Output Project".to_owned(),
            workspace_root: "/tmp/structured-output-workspace".to_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .expect("project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(orch: &Orchestrator, project_id: &ProjectId, title: &str) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: title.to_owned(),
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
            workspace_mode: None,
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn seed_active_provider_session(orch: &Orchestrator, thread_id: &ThreadId) -> SessionId {
    let session_id = SessionId::generate();
    let now = IsoDateTime::now();
    let mut db = orch.db().lock().expect("db lock");
    db.transaction(|tx| -> rusqlite::Result<()> {
        ProjectionStore::upsert_provider_session(
            tx,
            &cgear_core::ProviderSessionRecord {
                session_id: session_id.clone(),
                thread_id: thread_id.clone(),
                session_epoch: 1,
                provider_instance_id: ProviderInstanceId::new("mock"),
                driver: ProviderDriverKind::Pi,
                native_thread_id: Some("native-test".to_owned()),
                status: "running".to_owned(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                model_selection: Some(model_selection()),
                cwd: Some("/tmp/structured-output-workspace".to_owned()),
                    lead_gating: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                closed_at: None,
            },
        )
        .expect("upsert provider session");
        Ok(())
    })
    .expect("commit session");
    session_id
}

#[derive(Default)]
struct RecordingAdapterState {
    started_prompts: Vec<String>,
    events_tx: Option<tokio::sync::mpsc::UnboundedSender<ProviderEvent>>,
}

#[derive(Clone)]
struct RecordingAdapter {
    instance_id: ProviderInstanceId,
    state: Arc<Mutex<RecordingAdapterState>>,
}

#[async_trait]
impl ProviderAdapter for RecordingAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: true,
                supports_runtime_mode_switch_in_session: true,
                can_resume_after_restart: false,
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
                emits_tool_started: false,
                emits_tool_completed: false,
                supports_mcp_tools: true,
            },
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: false,
                supports_file_change_approval: false,
                supports_structured_questions: false,
            },
            runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
            lead_enforcement: Default::default(),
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
            id: "mock-model".to_owned(),
            label: Some("Mock".to_owned()),
            description: None,
            context_window: Some(64_000),
            options: Vec::new(),
            is_default: Some(true),
        }])
    }

    async fn open_session(&self, _input: ProviderOpenSessionInput,
        events: tokio::sync::mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        self.state.lock().expect("state").events_tx = Some(events);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created("native-recording".to_owned()))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let mut st = self.state.lock().expect("state");
        st.started_prompts.push(input.message.text);
        if let Some(tx) = st.events_tx.clone() {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: Some("turn-1".to_owned()),
                started_at: IsoDateTime::now(),
            });
        }
        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn interrupt_turn(
        &self,
        _input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn respond_to_request(
        &self,
        _input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
}

#[tokio::test]
async fn output_schema_validation_rejects_non_object_and_oversized() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Schema Validation").await;

    for bad_schema in [json!("string"), json!(["object"]), json!(42), json!(true)] {
        let receipt = orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: RunId::generate(),
                text: "produce output".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: false,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: Some(bad_schema.clone()),
            })
            .await
            .expect("dispatch bad schema");
        assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
        assert!(
            receipt
                .error
                .as_deref()
                .is_some_and(|e| e.contains("JSON object")),
            "expected JSON object error for {bad_schema}, got {:?}",
            receipt.error
        );

        let create_receipt = orch
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: ThreadId::generate(),
                project_id: Some(project_id.clone()),
                title: "Bad Create".to_owned(),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: Some("hello".to_owned()),
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: Some(bad_schema),
            })
            .await
            .expect("dispatch bad create schema");
        assert_eq!(create_receipt.status, CommandReceiptStatus::Rejected);
    }

    let oversized = json!({
        "type": "object",
        "description": "x".repeat(MAX_OUTPUT_SCHEMA_BYTES + 128),
    });
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id,
            run_id: RunId::generate(),
            text: "produce oversized".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: Some(oversized),
        })
        .await
        .expect("dispatch oversized schema");
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        receipt
            .error
            .as_deref()
            .is_some_and(|e| e.contains("exceeds maximum")),
        "expected size limit error, got {:?}",
        receipt.error
    );
}

#[tokio::test]
async fn run_submit_output_validates_and_persists_across_reopen() {
    let dir = TempDir::new("cgear-structured-output");
    let db_path = dir.path().join("cgear.db");
    let schema = json!({
        "type": "object",
        "required": ["verdict", "score"],
        "additionalProperties": false,
        "properties": {
            "verdict": { "type": "string", "enum": ["pass", "fail"] },
            "score": { "type": "integer", "minimum": 0, "maximum": 100 },
            "notes": { "type": "array", "items": { "type": "string" } }
        }
    });

    let (thread_id, run_id, plain_run_id) = {
        let orch = make_orchestrator(Database::open(&db_path).expect("open db"));
        let project_id = create_project(&orch).await;
        let thread_id = ThreadId::generate();
        let receipt = orch
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                project_id: Some(project_id.clone()),
                title: "Output Thread".to_owned(),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: Some("evaluate this diff".to_owned()),
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: Some(schema.clone()),
            })
            .await
            .expect("thread create with schema");
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

        let run_id = orch
            .get_thread_shell(&thread_id)
            .expect("get shell")
            .expect("shell exists")
            .latest_run_id
            .expect("initial run id");

        // Missing required field rejected.
        let missing = orch
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                output: json!({ "verdict": "pass" }),
            })
            .await
            .expect("submit missing");
        assert_eq!(missing.status, CommandReceiptStatus::Rejected);
        assert!(missing.error.as_deref().unwrap_or_default().contains("score"));

        // Wrong property type rejected.
        let wrong_type = orch
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                output: json!({ "verdict": "pass", "score": "high" }),
            })
            .await
            .expect("submit wrong type");
        assert_eq!(wrong_type.status, CommandReceiptStatus::Rejected);
        assert!(
            wrong_type
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("integer")
        );

        // Invalid enum rejected.
        let bad_enum = orch
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                output: json!({ "verdict": "maybe", "score": 80 }),
            })
            .await
            .expect("submit bad enum");
        assert_eq!(bad_enum.status, CommandReceiptStatus::Rejected);

        // Unknown extra property rejected when additionalProperties is false.
        let extra = orch
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                output: json!({ "verdict": "pass", "score": 90, "bonus": true }),
            })
            .await
            .expect("submit extra");
        assert_eq!(extra.status, CommandReceiptStatus::Rejected);

        // Valid payload accepted.
        let payload = json!({ "verdict": "pass", "score": 95, "notes": ["clean diff"] });
        let ok = orch
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                output: payload.clone(),
            })
            .await
            .expect("submit valid");
        assert_eq!(ok.status, CommandReceiptStatus::Accepted);

        // Plain run without schema rejects submission.
        let plain_thread = create_thread(&orch, &project_id, "Plain").await;
        let plain_run_id = RunId::generate();
        let send = orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: plain_thread.clone(),
                run_id: plain_run_id.clone(),
                text: "no schema".to_owned(),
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
            .expect("send plain");
        assert_eq!(send.status, CommandReceiptStatus::Accepted);
        let no_schema = orch
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: plain_thread,
                run_id: plain_run_id.clone(),
                output: json!({ "ok": true }),
            })
            .await
            .expect("submit no schema");
        assert_eq!(no_schema.status, CommandReceiptStatus::Rejected);

        (thread_id, run_id, plain_run_id)
    };

    // Reopen SQLite database from disk and confirm output_schema + structured_output survived.
    let reopened = Database::open(&db_path).expect("reopen db");
    let persisted = ProjectionStore::get_run(reopened.connection(), &run_id)
        .expect("query run")
        .expect("run exists");
    assert_eq!(persisted.thread_id, thread_id);
    assert_eq!(persisted.output_schema, Some(schema));
    assert_eq!(
        persisted.structured_output,
        Some(json!({ "verdict": "pass", "score": 95, "notes": ["clean diff"] }))
    );

    let plain = ProjectionStore::get_run(reopened.connection(), &plain_run_id)
        .expect("query plain run")
        .expect("plain run exists");
    assert_eq!(plain.output_schema, None);
    assert_eq!(plain.structured_output, None);
}

#[tokio::test]
async fn effect_worker_injects_output_schema_instructions() {
    let db = Database::open_in_memory().expect("open db");
    let orch = make_orchestrator(db);
    let registry = ProviderRegistry::new();
    let rec_state = Arc::new(Mutex::new(RecordingAdapterState::default()));
    registry.register(
        Arc::new(RecordingAdapter {
            instance_id: ProviderInstanceId::new("mock"),
            state: rec_state.clone(),
        }),
        "Mock",
        true,
    );
    let _worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Prompt Injection").await;
    let schema = json!({
        "type": "object",
        "required": ["summary"],
        "properties": { "summary": { "type": "string" } }
    });
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id,
            run_id: RunId::generate(),
            text: "analyze workspace".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: Some(schema),
        })
        .await
        .expect("send with schema");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if !rec_state.lock().expect("state").started_prompts.is_empty() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for StartTurn prompt"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let prompt = rec_state.lock().expect("state").started_prompts[0].clone();
    assert!(prompt.contains("analyze workspace"));
    assert!(prompt.contains("cgear_submit_output"));
    assert!(prompt.contains("\"required\":[\"summary\"]"));
}

#[tokio::test]
async fn delegated_task_acknowledge_completion_transitions_delivered_to_acknowledged() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let project_id = create_project(&orch).await;
    let parent_thread = create_thread(&orch, &project_id, "Parent").await;
    let parent_run_id = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: parent_thread.clone(),
            run_id: parent_run_id.clone(),
            text: "delegate work".to_owned(),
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
        .expect("parent run")
        .status,
        CommandReceiptStatus::Accepted
    );

    let task_id = DelegatedTaskId::generate();
    let child_thread = ThreadId::generate();
    let child_run_id = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: parent_thread.clone(),
            parent_run_id: parent_run_id.clone(),
            child_thread_id: child_thread.clone(),
            child_run_id: child_run_id.clone(),
            title: "Child Task".to_owned(),
            task: "compute answer".to_owned(),
            role: None,
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("create delegated task")
        .status,
        CommandReceiptStatus::Accepted
    );

    // Before delivery, acknowledging must reject.
    let early = orch
        .dispatch(OrchestrationCommand::DelegatedTaskAcknowledgeCompletion {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
        })
        .await
        .expect("early ack");
    assert_eq!(early.status, CommandReceiptStatus::Rejected);

    // Settle child task -> Pending delivery.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: child_thread,
        run_id: child_run_id,
        native_turn_id: None,
        summary: Some("done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle child");

    // Still Pending (not Delivered), acknowledging rejects.
    let pending_ack = orch
        .dispatch(OrchestrationCommand::DelegatedTaskAcknowledgeCompletion {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
        })
        .await
        .expect("pending ack");
    assert_eq!(pending_ack.status, CommandReceiptStatus::Rejected);

    // Transition delivery state to Delivered (simulating completed delivery wake).
    let delivery_run_id = RunId::generate();
    {
        let mut db = orch.db().lock().expect("db lock");
        db.transaction(|tx| -> rusqlite::Result<()> {
            let mut task = ProjectionStore::get_delegated_task(tx, &task_id)
                .expect("query task")
                .expect("task exists");
            task.completion_delivery = Some(CompletionDelivery::Delivered {
                run_id: delivery_run_id.clone(),
            });
            ProjectionStore::upsert_delegated_task(tx, &task).expect("update task");
            Ok(())
        })
        .expect("commit delivered");
    }

    let ack = orch
        .dispatch(OrchestrationCommand::DelegatedTaskAcknowledgeCompletion {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
        })
        .await
        .expect("ack delivered");
    assert_eq!(ack.status, CommandReceiptStatus::Accepted);

    let updated = {
        let db = orch.db().lock().expect("db lock");
        ProjectionStore::get_delegated_task(db.connection(), &task_id)
            .expect("query task")
            .expect("task exists")
    };
    assert_eq!(
        updated.completion_delivery,
        Some(CompletionDelivery::Acknowledged {
            observed_by_run_id: Some(delivery_run_id),
        })
    );
    assert_eq!(
        updated.work_state,
        cgear_contracts::DelegatedTaskWorkState::Completed
    );

    // Re-acknowledging is idempotent.
    let repeat = orch
        .dispatch(OrchestrationCommand::DelegatedTaskAcknowledgeCompletion {
            command_id: CommandId::generate(),
            task_id,
        })
        .await
        .expect("repeat ack");
    assert_eq!(repeat.status, CommandReceiptStatus::Accepted);
}

#[tokio::test]
async fn stale_queued_question_wake_cancelled_on_answer_dismiss_and_settle() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let registry = ProviderRegistry::new();
    let rec_state = Arc::new(Mutex::new(RecordingAdapterState::default()));
    registry.register(
        Arc::new(RecordingAdapter {
            instance_id: ProviderInstanceId::new("mock"),
            state: rec_state,
        }),
        "Mock",
        true,
    );
    let _worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch).await;
    let parent_thread = create_thread(&orch, &project_id, "Parent Busy").await;
    let parent_run_id = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: parent_thread.clone(),
            run_id: parent_run_id.clone(),
            text: "active parent turn".to_owned(),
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
        .expect("start parent")
        .status,
        CommandReceiptStatus::Accepted
    );

    let task_id = DelegatedTaskId::generate();
    let child_thread = ThreadId::generate();
    let child_run_id = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: parent_thread.clone(),
            parent_run_id,
            child_thread_id: child_thread.clone(),
            child_run_id: child_run_id.clone(),
            title: "Question Child".to_owned(),
            task: "ask questions".to_owned(),
            role: None,
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("create child")
        .status,
        CommandReceiptStatus::Accepted
    );
    seed_active_provider_session(&orch, &child_thread).await;

    let wait_for_queued_question_wake = |request_id: RequestId| {
        let orch = orch.clone();
        let parent_thread = parent_thread.clone();
        let child_thread = child_thread.clone();
        let child_run_id = child_run_id.clone();
        async move {
            orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
                thread_id: child_thread,
                run_id: child_run_id,
                request_id: request_id.clone(),
                native_request_id: None,
                kind: RuntimeRequestKind::UserInput,
                prompt: Some("Need input".to_owned()),
                reason: None,
                tool_name: None,
                input: None,
                questions: vec![UserInputQuestion {
                    id: "q1".to_owned(),
                    header: "Choice".to_owned(),
                    question: "Proceed?".to_owned(),
                    options: Vec::new(),
                    allow_custom_answer: Some(true),
                    multi_select: false,
                    is_secret: None,
                }],
                created_at: IsoDateTime::now(),
            })
            .await
            .expect("raise request");

            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            loop {
                let found = {
                    let db = orch.db().lock().expect("db lock");
                    let items = ProjectionStore::list_turn_items(db.connection(), &parent_thread)
                        .expect("list parent items");
                    items.into_iter().find_map(|item| match item {
                        cgear_contracts::TurnItem::UserMessage {
                            run_id: Some(rid),
                            notification:
                                Some(cgear_contracts::DelegatedNotification::DelegatedQuestion {
                                    request_id: r_id,
                                    ..
                                }),
                            ..
                        } if r_id == request_id => Some(rid),
                        _ => None,
                    })
                };
                if let Some(wake_run_id) = found {
                    return wake_run_id;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "timed out waiting for queued question wake for {request_id}"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    };

    // Case 1: answering the child's question cancels the queued parent wake.
    let req_answer = RequestId::generate();
    let wake_answer = wait_for_queued_question_wake(req_answer.clone()).await;

    let respond = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: child_thread.clone(),
            request_id: req_answer,
            decision: None,
            feedback: None,
            answers: Some(json!({ "q1": "yes" })),
            answered_by: Actor::User,
        })
        .await
        .expect("answer request");
    assert_eq!(respond.status, CommandReceiptStatus::Accepted);
    {
        let db = orch.db().lock().expect("db lock");
        let run = ProjectionStore::get_run(db.connection(), &wake_answer)
            .expect("get wake")
            .expect("wake exists");
        assert_eq!(run.status, RunStatus::Cancelled);
        assert!(run.completed_at.is_some());
    }

    // Case 2: dismissing the child's question cancels the queued parent wake.
    let req_dismiss = RequestId::generate();
    let wake_dismiss = wait_for_queued_question_wake(req_dismiss.clone()).await;

    let dismiss = orch
        .dispatch(OrchestrationCommand::ThreadUserInputDismiss {
            command_id: CommandId::generate(),
            thread_id: child_thread.clone(),
            request_id: req_dismiss.clone(),
        })
        .await
        .expect("dismiss request");
    assert_eq!(dismiss.status, CommandReceiptStatus::Accepted);
    {
        let db = orch.db().lock().expect("db lock");
        let req = ProjectionStore::get_runtime_request(db.connection(), &req_dismiss)
            .expect("get req")
            .expect("req exists");
        assert_eq!(req.status, RequestStatus::Cancelled);
        let run = ProjectionStore::get_run(db.connection(), &wake_dismiss)
            .expect("get wake")
            .expect("wake exists");
        assert_eq!(run.status, RunStatus::Cancelled);
    }

    // Case 3: settling the child's delegated task cancels any remaining queued question wake.
    let req_settle = RequestId::generate();
    let wake_settle = wait_for_queued_question_wake(req_settle).await;

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: child_thread,
        run_id: child_run_id,
        native_turn_id: None,
        summary: Some("finished anyway".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle child");
    {
        let db = orch.db().lock().expect("db lock");
        let run = ProjectionStore::get_run(db.connection(), &wake_settle)
            .expect("get wake")
            .expect("wake exists");
        assert_eq!(run.status, RunStatus::Cancelled);
    }
}
