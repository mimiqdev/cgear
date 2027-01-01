use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CreationSource, InteractionMode, IsoDateTime, ModelSelection,
    NativeForkAtTurnRequest, NativeForkAtTurnResult, OrchestrationCommand,
    ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities, ProviderCapabilities,
    ProviderDriverKind, ProviderEvent, ProviderInstanceId, ProviderInterruptTurnInput,
    ProviderModelInfo, ProviderOpenSessionInput, ProviderOpenSessionOutput,
    ProviderRateLimitWindow, ProviderRespondRequestInput, ProviderSessionCapabilities,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RunId, RuntimeMode,
    RuntimePolicyEnforcement, SessionActivityState, SessionId, SubagentEventKind, ThreadId,
    TokenUsage, WorkspaceMode,
};
use cgear_core::{
    Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderSessionRecord, classify_usage_limit_retry_secs_with_rate_limits,
};
use chrono::{DateTime, Utc};
use tokio::sync::mpsc::UnboundedSender;

fn mock_capabilities(native_fork_at_turn: bool) -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: true,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: false,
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
            supports_mcp_tools: false,
        },
        approvals: ProviderApprovalCapabilities {
            supports_command_approval: false,
            supports_file_change_approval: false,
            supports_structured_questions: false,
        },
        runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
        lead_enforcement: cgear_contracts::LeadEnforcementLevel::Unsupported,
        emits_compaction_signal: false,
        supports_checkpoint_rewind: false,
        session_activity: false,
        structured_usage: false,
        rate_limits: false,
        subagent_events: false,
        native_fork_at_turn,
        source: Some(cgear_contracts::ProviderCapabilitiesSource::Static),
    }
}

struct ForkMockAdapter {
    instance_id: ProviderInstanceId,
    supports_native_fork: bool,
    fork_calls: Arc<Mutex<Vec<NativeForkAtTurnRequest>>>,
}

#[async_trait]
impl ProviderAdapter for ForkMockAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }
    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Codex
    }
    fn capabilities(&self) -> ProviderCapabilities {
        mock_capabilities(self.supports_native_fork)
    }
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(Vec::new())
    }
    async fn open_session(
        &self,
        _input: ProviderOpenSessionInput,
        _events: UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        Ok(ProviderOpenSessionOutput::created("native-src"))
    }
    async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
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
    async fn native_fork_at_turn(
        &self,
        req: NativeForkAtTurnRequest,
    ) -> Result<NativeForkAtTurnResult, ProviderAdapterError> {
        self.fork_calls.lock().unwrap().push(req);
        Ok(NativeForkAtTurnResult {
            native_thread_id: "native-forked-42".to_owned(),
        })
    }
    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
}

fn new_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(db, OrchestratorConfig::default())
}

async fn create_thread(orch: &Orchestrator, instance_id: &ProviderInstanceId) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: None,
            title: "Test".to_owned(),
            model_selection: ModelSelection {
                instance_id: instance_id.clone(),
                model: "default".to_owned(),
                options: Vec::new(),
            },
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("dispatch ThreadCreate");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);
    thread_id
}

#[test]
fn usage_limit_retry_prefers_structured_rate_limits_and_falls_back_to_text() {
    let now = DateTime::parse_from_rfc3339("2027-01-01T10:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let now_epoch = now.timestamp();
    let structured_reset = DateTime::parse_from_rfc3339("2027-01-01T10:02:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let expired_reset = DateTime::parse_from_rfc3339("2027-01-01T09:58:00Z")
        .unwrap()
        .with_timezone(&Utc);

    let windows = vec![ProviderRateLimitWindow {
        window_id: "primary".to_owned(),
        label: Some("5h".to_owned()),
        used_percent: Some(100.0),
        remaining: Some(0),
        limit: Some(100),
        resets_at: Some(structured_reset),
        status: Some("rejected".to_owned()),
    }];

    // Structured resets_at (120s) overrides error text (999s).
    assert_eq!(
        classify_usage_limit_retry_secs_with_rate_limits(
            "HTTP 429 rate_limit retry after 999s",
            Some("429"),
            Some(&windows),
            now_epoch,
        ),
        Some(120)
    );

    // Non-rate-limit errors never retry even when rate limits exist.
    assert_eq!(
        classify_usage_limit_retry_secs_with_rate_limits(
            "syntax error in main.rs",
            None,
            Some(&windows),
            now_epoch,
        ),
        None
    );

    // Expired structured reset falls back cleanly to error-text parsing.
    let expired = vec![ProviderRateLimitWindow {
        window_id: "primary".to_owned(),
        label: None,
        used_percent: Some(100.0),
        remaining: Some(0),
        limit: Some(100),
        resets_at: Some(expired_reset),
        status: Some("rejected".to_owned()),
    }];
    assert_eq!(
        classify_usage_limit_retry_secs_with_rate_limits(
            "HTTP 429 rate_limit retry after 42s",
            None,
            Some(&expired),
            now_epoch,
        ),
        Some(42)
    );
    assert_eq!(
        classify_usage_limit_retry_secs_with_rate_limits(
            "rate_limit exceeded",
            None,
            None,
            now_epoch,
        ),
        Some(30)
    );

    // Non-exhausted cached window (e.g. 20% used, resets in 4h) must NOT override error text.
    let four_hours_later = DateTime::parse_from_rfc3339("2027-01-01T14:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let healthy = vec![ProviderRateLimitWindow {
        window_id: "primary".to_owned(),
        label: Some("5h".to_owned()),
        used_percent: Some(20.0),
        remaining: Some(80),
        limit: Some(100),
        resets_at: Some(four_hours_later),
        status: Some("ok".to_owned()),
    }];
    assert_eq!(
        classify_usage_limit_retry_secs_with_rate_limits(
            "429 Too Many Requests; retry after 30s",
            Some("429"),
            Some(&healthy),
            now_epoch,
        ),
        Some(30)
    );
}

#[tokio::test]
async fn session_activity_usage_and_subagent_events_are_tracked_cleanly() {
    let orch = new_orchestrator();
    let instance_id = ProviderInstanceId::new("prov-test");
    let thread_id = create_thread(&orch, &instance_id).await;
    let session_id = SessionId::generate();
    let run_id = RunId::generate();

    orch.ingest_provider_event(ProviderEvent::SessionActivityChanged {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        state: SessionActivityState::Running,
        background_task_count: 3,
    })
    .await
    .unwrap();
    let snap = orch.session_activity(&thread_id).expect("activity snapshot");
    assert_eq!(snap.state, SessionActivityState::Running);
    assert_eq!(snap.background_task_count, 3);

    // Full replacement.
    orch.ingest_provider_event(ProviderEvent::SessionActivityChanged {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        state: SessionActivityState::RequiresAction,
        background_task_count: 1,
    })
    .await
    .unwrap();
    let snap = orch.session_activity(&thread_id).expect("updated snapshot");
    assert_eq!(snap.state, SessionActivityState::RequiresAction);
    assert_eq!(snap.background_task_count, 1);

    // Live usage accumulates step deltas without summing context_tokens.
    let mut model_usage = BTreeMap::new();
    model_usage.insert(
        "model-a".to_owned(),
        TokenUsage {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 15,
            context_tokens: None,
        },
    );
    orch.ingest_provider_event(ProviderEvent::UsageUpdated {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        run_id: Some(run_id.clone()),
        usage: TokenUsage {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 15,
            context_tokens: Some(15),
        },
        model_usage: Some(model_usage),
        delta: Some(TokenUsage {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 15,
            context_tokens: Some(15),
        }),
        scope_id: Some("turn-scope".to_owned()),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::UsageUpdated {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        run_id: Some(run_id.clone()),
        usage: TokenUsage {
            input_tokens: 30,
            output_tokens: 15,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 45,
            context_tokens: Some(25),
        },
        model_usage: None,
        delta: Some(TokenUsage {
            input_tokens: 20,
            output_tokens: 10,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 30,
            context_tokens: Some(25),
        }),
        scope_id: None,
    })
    .await
    .unwrap();
    let live = orch.live_usage(&thread_id).expect("live usage");
    assert_eq!(live.run_usage[&run_id].total_tokens, 45);
    assert_eq!(live.run_usage[&run_id].context_tokens, Some(25));
    assert_eq!(live.model_usage["model-a"].total_tokens, 15);
    assert_eq!(live.scope_id.as_deref(), Some("turn-scope"));

    // Cumulative-only and delta-only updates without explicit context occupancy preserve context_tokens.
    orch.ingest_provider_event(ProviderEvent::UsageUpdated {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        run_id: Some(run_id.clone()),
        usage: TokenUsage {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 0,
            context_tokens: Some(4500),
        },
        model_usage: None,
        delta: None,
        scope_id: None,
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::UsageUpdated {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        run_id: Some(run_id.clone()),
        usage: TokenUsage {
            input_tokens: 300,
            output_tokens: 70,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 370,
            context_tokens: None,
        },
        model_usage: None,
        delta: None,
        scope_id: None,
    })
    .await
    .unwrap();
    assert_eq!(
        orch.live_usage(&thread_id).unwrap().run_usage[&run_id].context_tokens,
        Some(4500)
    );
    orch.ingest_provider_event(ProviderEvent::UsageUpdated {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        run_id: Some(run_id.clone()),
        usage: TokenUsage {
            input_tokens: 400,
            output_tokens: 90,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 490,
            context_tokens: None,
        },
        model_usage: None,
        delta: Some(TokenUsage {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 120,
            context_tokens: None,
        }),
        scope_id: None,
    })
    .await
    .unwrap();
    let preserved = orch.live_usage(&thread_id).unwrap();
    assert_eq!(preserved.run_usage[&run_id].total_tokens, 490);
    assert_eq!(preserved.run_usage[&run_id].context_tokens, Some(4500));

    // Provider-native subagent event does not create Topic Worker threads.
    let threads_before: i64 = orch
        .with_read_connection(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM threads", [], |r| r.get(0))?)
        })
        .unwrap();
    orch.ingest_provider_event(ProviderEvent::SubagentEvent {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        run_id: "toolu_opaque_123".to_owned(),
        kind: SubagentEventKind::Progress,
        label: Some("Grep".to_owned()),
        status: Some("running".to_owned()),
        summary: Some("searching".to_owned()),
        output: None,
    })
    .await
    .unwrap();
    let threads_after: i64 = orch
        .with_read_connection(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM threads", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(threads_after, threads_before);
    let subagents = orch.subagent_events(&thread_id);
    assert_eq!(subagents.len(), 1);
    assert_eq!(subagents[0].run_id, "toolu_opaque_123");

    // Provider process exit resets session activity to Idle + 0 background tasks.
    orch.ingest_provider_event(ProviderEvent::SessionClosed {
        session_id,
        thread_id: thread_id.clone(),
        reason: Some("exit".to_owned()),
        closed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let after_exit = orch.session_activity(&thread_id).expect("reset snapshot");
    assert_eq!(after_exit.state, SessionActivityState::Idle);
    assert_eq!(after_exit.background_task_count, 0);

    // Oversized subagent output/summary are capped to 16 KiB on UTF-8 boundaries.
    let big_text = "a".repeat(20 * 1024);
    orch.ingest_provider_event(ProviderEvent::SubagentEvent {
        session_id: SessionId::generate(),
        thread_id: thread_id.clone(),
        run_id: "toolu_big".to_owned(),
        kind: SubagentEventKind::Output,
        label: None,
        status: Some("completed".to_owned()),
        summary: Some(big_text.clone()),
        output: Some(big_text),
    })
    .await
    .unwrap();
    let last_sub = orch.subagent_events(&thread_id).pop().expect("subagent");
    assert_eq!(last_sub.summary.as_ref().map(String::len), Some(16 * 1024));
    assert_eq!(last_sub.output.as_ref().map(String::len), Some(16 * 1024));

    // Deleting the thread cleans up all RuntimeTelemetry entries for it.
    let delete_receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            only_if_unused: false,
        })
        .await
        .expect("dispatch ThreadDelete");
    assert_eq!(
        delete_receipt.status,
        cgear_contracts::CommandReceiptStatus::Accepted
    );
    assert!(orch.session_activity(&thread_id).is_none());
    assert!(orch.live_usage(&thread_id).is_none());
    assert!(orch.subagent_events(&thread_id).is_empty());
}

#[tokio::test]
async fn native_fork_at_turn_binds_session_only_when_supported() {
    for supports_native in [true, false] {
        let orch = new_orchestrator();
        let instance_id = ProviderInstanceId::new("fork-prov");
        let fork_calls = Arc::new(Mutex::new(Vec::new()));
        let registry = ProviderRegistry::new();
        registry.register(
            Arc::new(ForkMockAdapter {
                instance_id: instance_id.clone(),
                supports_native_fork: supports_native,
                fork_calls: Arc::clone(&fork_calls),
            }),
            "Fork Mock",
            true,
        );
        orch.set_provider_registry(registry);

        let src_thread = create_thread(&orch, &instance_id).await;
        let now = IsoDateTime::now();
        orch.event_sink()
            .write_internal_with(|tx| {
                ProjectionStore::upsert_provider_session(
                    tx,
                    &ProviderSessionRecord {
                        session_id: SessionId::generate(),
                        thread_id: src_thread.clone(),
                        session_epoch: 1,
                        provider_instance_id: instance_id.clone(),
                        driver: ProviderDriverKind::Codex,
                        native_thread_id: Some("native-src-99".to_owned()),
                        status: "ready".to_owned(),
                        runtime_mode: RuntimeMode::FullAccess,
                        interaction_mode: InteractionMode::Default,
                        model_selection: None,
                        cwd: None,
                        lead_gating: None,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                        closed_at: None,
                    },
                )?;
                Ok(cgear_core::InternalWrite::default())
            })
            .unwrap();

        let forked = orch
            .fork_thread(src_thread, None, Some("Forked".to_owned()), None)
            .await
            .expect("fork_thread");

        let bound_session = orch
            .with_read_connection(|conn| {
                ProjectionStore::get_latest_provider_session(conn, &forked.thread_id)
            })
            .unwrap();

        if supports_native {
            let calls = fork_calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].source_native_thread_id, "native-src-99");
            assert_eq!(
                bound_session.and_then(|s| s.native_thread_id),
                Some("native-forked-42".to_owned())
            );
        } else {
            assert!(fork_calls.lock().unwrap().is_empty());
            assert!(bound_session.is_none());
        }
    }
}

struct ColdStartNegotiatingAdapter {
    instance_id: ProviderInstanceId,
    negotiated: Arc<std::sync::atomic::AtomicBool>,
    negotiate_calls: Arc<std::sync::atomic::AtomicUsize>,
    list_models_calls: Arc<std::sync::atomic::AtomicUsize>,
    seen_native_thread_id: Arc<Mutex<Option<String>>>,
}

#[async_trait]
impl ProviderAdapter for ColdStartNegotiatingAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }
    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Acp
    }
    fn capabilities(&self) -> ProviderCapabilities {
        let is_negotiated = self.negotiated.load(std::sync::atomic::Ordering::Acquire);
        let mut caps = mock_capabilities(false);
        caps.sessions.can_resume_after_restart = is_negotiated;
        caps.source = Some(if is_negotiated {
            cgear_contracts::ProviderCapabilitiesSource::Negotiated
        } else {
            cgear_contracts::ProviderCapabilitiesSource::Static
        });
        caps
    }
    async fn negotiate_capabilities(
        &self,
        _cwd: &std::path::Path,
    ) -> Result<ProviderCapabilities, ProviderAdapterError> {
        self.negotiate_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.negotiated
            .store(true, std::sync::atomic::Ordering::Release);
        Ok(self.capabilities())
    }
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        self.list_models_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(vec![ProviderModelInfo {
            id: "default".to_owned(),
            label: None,
            description: None,
            options: Vec::new(),
            context_window: None,
            is_default: Some(true),
        }])
    }
    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        _events: UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        *self.seen_native_thread_id.lock().unwrap() = input.native_thread_id.clone();
        Ok(ProviderOpenSessionOutput::resumed(
            input.native_thread_id.unwrap_or_else(|| "new-session".to_owned()),
        ))
    }
    async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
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
async fn cold_start_resume_negotiates_static_capabilities_before_discarding_native_thread() {
    let orch = new_orchestrator();
    let instance_id = ProviderInstanceId::new("acp-cold");
    let negotiated = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let negotiate_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let list_models_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen_native = Arc::new(Mutex::new(None));

    let adapter = Arc::new(ColdStartNegotiatingAdapter {
        instance_id: instance_id.clone(),
        negotiated: Arc::clone(&negotiated),
        negotiate_calls: Arc::clone(&negotiate_calls),
        list_models_calls: Arc::clone(&list_models_calls),
        seen_native_thread_id: Arc::clone(&seen_native),
    });
    let registry = ProviderRegistry::new();
    registry.register(adapter, "ACP Cold", true);

    let thread_id = create_thread(&orch, &instance_id).await;
    let now = IsoDateTime::now();
    orch.event_sink()
        .write_internal_with(|conn| {
        ProjectionStore::upsert_provider_session(
            conn,
            &ProviderSessionRecord {
                session_id: SessionId::generate(),
                thread_id: thread_id.clone(),
                session_epoch: 1,
                provider_instance_id: instance_id.clone(),
                driver: ProviderDriverKind::Acp,
                native_thread_id: Some("persisted-native-123".to_owned()),
                status: "ready".to_owned(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                model_selection: None,
                cwd: None,
                lead_gating: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                closed_at: None,
            },
        )?;
        Ok(cgear_core::InternalWrite::default())
    })
    .unwrap();

    let worker = cgear_core::EffectWorker::start(orch.clone(), registry.clone());
    let run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id,
            text: "continue please".to_owned(),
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
        .expect("send message");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);

    for _ in 0..100 {
        if seen_native.lock().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    worker.shutdown().await;
    assert!(
        negotiate_calls.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "expected cold-start capability discovery via negotiate_capabilities()"
    );
    assert_eq!(
        list_models_calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "cold-start capability discovery must not call list_models()"
    );
    assert_eq!(
        seen_native.lock().unwrap().as_deref(),
        Some("persisted-native-123"),
        "cold-start turn must preserve persisted native_thread_id after negotiating loadSession=true"
    );
}
