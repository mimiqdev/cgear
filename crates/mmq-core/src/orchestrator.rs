use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};

use anyhow::{Context, Result};
use mmq_contracts::{
    Actor, AggregateKind, ApprovalDecision, CheckpointStatus, CommandId, CommandReceipt,
    CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedTaskRecord,
    DelegatedTaskWorkState, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationCommand, OrchestrationEvent, OutboxEffect, ProjectId, ProjectShell, ProviderEvent,
    RequestStatus, RunId, RunRecord, RunStatus, RuntimeMode, RuntimeRequest, RuntimeRequestKind,
    SystemNoteLevel, ThreadDetail, ThreadId, ThreadLineage, ThreadRelationship, ThreadShell,
    ThreadStatus, ToolCallStatus, TurnItem, TurnItemId, WorkspaceBackendKind, WorkspaceBinding,
    narrow_runtime_mode,
};
use rusqlite::Transaction;
use serde_json::json;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::event_sink::{
    CommandCommit, CommandDecision, EventSink, InternalWrite, PendingEffect, PendingEvent,
    StreamHub,
};
use crate::persistence::Database;
use crate::projection::{
    EnvironmentMeta, NotificationMailboxEntry, ProjectionStore, ShellSnapshotData,
};
use crate::streams::{ShellStream, ShellSubscription, ThreadStream, ThreadSubscription};

#[derive(Debug, Clone)]
pub struct OrchestratorConfig {
    pub host_max_runtime_mode: RuntimeMode,
    pub display_name: String,
    pub event_retention: i64,
}

impl Default for OrchestratorConfig {
    fn default() -> Self {
        Self {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "mmq-studio".to_owned(),
            event_retention: crate::projection::DEFAULT_EVENT_RETENTION,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CreateDelegatedTaskInput {
    pub command_id: Option<CommandId>,
    pub task_id: Option<DelegatedTaskId>,
    pub parent_thread_id: ThreadId,
    pub parent_run_id: RunId,
    pub title: String,
    pub task: String,
    pub role: Option<String>,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub client_request_id: Option<String>,
}

#[derive(Debug)]
struct StreamingBuffer {
    text: String,
    is_reasoning: bool,
    run_id: Option<RunId>,
    created_at: IsoDateTime,
}

/// Core orchestration engine that serializes commands, enforces unified permission
/// narrowing, manages delegations and the notification mailbox, and commits every state
/// transition atomically through `EventSink`.
#[derive(Clone)]
pub struct Orchestrator {
    config: OrchestratorConfig,
    db: Arc<StdMutex<Database>>,
    hub: Arc<StreamHub>,
    sink: EventSink,
    shell_stream: ShellStream,
    thread_stream: ThreadStream,
    command_lock: Arc<AsyncMutex<()>>,
    streaming_buffers: Arc<StdMutex<HashMap<(ThreadId, TurnItemId), StreamingBuffer>>>,
}

impl Orchestrator {
    pub fn new(db: Database, config: OrchestratorConfig) -> Self {
        let db = Arc::new(StdMutex::new(db));
        let hub = Arc::new(StreamHub::new());
        let sink = EventSink::new(Arc::clone(&db), Arc::clone(&hub))
            .with_retention(config.event_retention);
        let shell_stream = ShellStream::new(Arc::clone(&db), Arc::clone(&hub));
        let thread_stream = ThreadStream::new(Arc::clone(&db), Arc::clone(&hub));
        Self {
            config,
            db,
            hub,
            sink,
            shell_stream,
            thread_stream,
            command_lock: Arc::new(AsyncMutex::new(())),
            streaming_buffers: Arc::new(StdMutex::new(HashMap::new())),
        }
    }

    pub fn config(&self) -> &OrchestratorConfig {
        &self.config
    }

    pub fn db(&self) -> &Arc<StdMutex<Database>> {
        &self.db
    }

    pub fn hub(&self) -> &Arc<StreamHub> {
        &self.hub
    }

    pub fn event_sink(&self) -> &EventSink {
        &self.sink
    }

    pub fn subscribe_shell(&self, after_seq: Option<i64>) -> Result<ShellSubscription> {
        self.shell_stream.subscribe(after_seq)
    }

    pub fn subscribe_thread(
        &self,
        thread_id: &ThreadId,
        after_seq: Option<i64>,
    ) -> Result<Option<ThreadSubscription>> {
        self.thread_stream.subscribe(thread_id, after_seq)
    }

    pub fn get_or_init_environment_meta(&self) -> Result<EnvironmentMeta> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::get_or_init_environment_meta(db.connection(), &self.config.display_name)
    }

    pub fn get_shell_snapshot(&self) -> Result<ShellSnapshotData> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::get_shell_snapshot(db.connection())
    }

    pub fn get_project_shell(&self, project_id: &ProjectId) -> Result<Option<ProjectShell>> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::get_project_shell(db.connection(), project_id)
    }

    pub fn get_thread_shell(&self, thread_id: &ThreadId) -> Result<Option<ThreadShell>> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::get_thread_shell(db.connection(), thread_id)
    }

    pub fn get_thread_detail(&self, thread_id: &ThreadId) -> Result<Option<ThreadDetail>> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::get_thread_detail(db.connection(), thread_id)
    }

    pub fn list_delegated_tasks(
        &self,
        parent_thread_id: &ThreadId,
    ) -> Result<Vec<DelegatedTaskRecord>> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::list_delegated_tasks(db.connection(), parent_thread_id)
    }

    pub fn get_delegated_task(
        &self,
        task_id: &DelegatedTaskId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::get_delegated_task(db.connection(), task_id)
    }

    /// Dispatches a command with the host's configured maximum runtime mode.
    pub async fn dispatch(&self, command: OrchestrationCommand) -> Result<CommandReceipt> {
        self.dispatch_with_ceiling(command, self.config.host_max_runtime_mode)
            .await
    }

    /// Dispatches a command with an explicit caller runtime-mode ceiling (e.g., from a
    /// paired device session). Effective mode is strictly narrowed against both the host
    /// ceiling and the caller ceiling (and parent thread mode for child threads).
    pub async fn dispatch_with_ceiling(
        &self,
        command: OrchestrationCommand,
        caller_max_mode: RuntimeMode,
    ) -> Result<CommandReceipt> {
        let _guard = self.command_lock.lock().await;
        let max_mode = narrow_runtime_mode(self.config.host_max_runtime_mode, caller_max_mode);
        let command_id = command.command_id().clone();

        let outcome = self
            .sink
            .commit_command_with(&command_id, move |tx| build_command(tx, command, max_mode))?;
        Ok(outcome.receipt)
    }

    /// Idempotent delegation helper for M3's `OrchestratorMcpService`.
    /// Deduplicates by `(parent_run_id, client_request_id)` when `client_request_id` is set.
    pub async fn create_delegated_task(
        &self,
        input: CreateDelegatedTaskInput,
    ) -> Result<(DelegatedTaskRecord, CommandReceipt)> {
        let _guard = self.command_lock.lock().await;
        let max_mode = self.config.host_max_runtime_mode;

        if let Some(ref req_id) = input.client_request_id {
            let existing = {
                let db = self.db.lock().expect("database mutex poisoned");
                ProjectionStore::find_delegated_task_by_client_request(
                    db.connection(),
                    &input.parent_run_id,
                    req_id,
                )?
            };
            if let Some(task) = existing {
                let seq = {
                    let db = self.db.lock().expect("database mutex poisoned");
                    ProjectionStore::latest_seq(db.connection())?
                };
                let receipt = CommandReceipt {
                    command_id: input.command_id.unwrap_or_else(CommandId::generate),
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: task.parent_thread_id.to_string(),
                    command_type: "delegatedTaskCreate".to_owned(),
                    accepted_at: task.created_at.clone(),
                    result_sequence: seq,
                    status: CommandReceiptStatus::Accepted,
                    error: None,
                };
                return Ok((task, receipt));
            }
        }

        let command_id = input.command_id.unwrap_or_else(CommandId::generate);
        let task_id = input.task_id.unwrap_or_else(DelegatedTaskId::generate);
        let child_thread_id = ThreadId::generate();
        let child_run_id = RunId::generate();

        let cmd = OrchestrationCommand::DelegatedTaskCreate {
            command_id: command_id.clone(),
            task_id: task_id.clone(),
            parent_thread_id: input.parent_thread_id,
            parent_run_id: input.parent_run_id,
            child_thread_id,
            child_run_id,
            title: input.title,
            task: input.task,
            role: input.role,
            model_selection: input.model_selection,
            runtime_mode: input.runtime_mode,
            interaction_mode: input.interaction_mode,
            client_request_id: input.client_request_id,
            isolation: None,
        };

        let outcome = self
            .sink
            .commit_command_with(&command_id, move |tx| build_command(tx, cmd, max_mode))?;

        let db = self.db.lock().expect("database mutex poisoned");
        let task = ProjectionStore::get_delegated_task(db.connection(), &task_id)?
            .with_context(|| {
                format!(
                    "delegated task {task_id} was not persisted (receipt status: {:?}, error: {:?})",
                    outcome.receipt.status, outcome.receipt.error
                )
            })?;
        Ok((task, outcome.receipt))
    }

    pub async fn cancel_delegated_task(
        &self,
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
        reason: Option<String>,
    ) -> Result<CommandReceipt> {
        self.dispatch(OrchestrationCommand::DelegatedTaskCancel {
            command_id: CommandId::generate(),
            parent_thread_id,
            task_id,
            reason,
        })
        .await
    }

    /// Transitions a finished delegated task from `ResultAvailable` to `Completed`
    /// after the parent thread reads its result via `task_status`.
    pub async fn mark_delegated_task_delivered(
        &self,
        task_id: &DelegatedTaskId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut updated_task = None;

        self.sink.write_internal_with(|tx| {
            let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)? else {
                return Ok(InternalWrite::default());
            };
            if task.work_state == DelegatedTaskWorkState::ResultAvailable {
                task.work_state = DelegatedTaskWorkState::Completed;
                task.updated_at = now.clone();
                let ev = PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: task.parent_thread_id.to_string(),
                    event: OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
                };
                updated_task = Some(task);
                return Ok(InternalWrite {
                    command_id: None,
                    events: vec![ev],
                    effects: Vec::new(),
                    notifications: Vec::new(),
                });
            }
            updated_task = Some(task);
            Ok(InternalWrite::default())
        })?;

        Ok(updated_task)
    }

    /// Feeds a normalized `ProviderEvent` from an active adapter session into the
    /// orchestrator, buffering ephemeral text deltas in memory and flushing them cleanly
    /// on tool boundaries and turn completion.
    pub async fn ingest_provider_event(&self, event: ProviderEvent) -> Result<()> {
        match event {
            ProviderEvent::TextDelta {
                thread_id,
                run_id,
                item_id,
                delta,
            } => {
                self.record_delta(&thread_id, run_id, item_id, delta, false);
                Ok(())
            }
            ProviderEvent::ReasoningDelta {
                thread_id,
                run_id,
                item_id,
                delta,
            } => {
                self.record_delta(&thread_id, run_id, item_id, delta, true);
                Ok(())
            }
            ProviderEvent::TurnStarted {
                thread_id,
                run_id,
                native_turn_id,
                started_at,
            } => {
                let _guard = self.command_lock.lock().await;
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                        return Ok(InternalWrite::default());
                    };
                    if run.status.is_terminal() {
                        return Ok(InternalWrite::default());
                    }

                    let mut events = Vec::new();
                    run.status = RunStatus::Running;
                    run.started_at.get_or_insert_with(|| started_at.clone());
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RunUpdated { run: run.clone() },
                    ));

                    thread.status = ThreadStatus::Running;
                    thread.active_run_id = Some(run_id.clone());
                    thread.latest_run_id = Some(run_id.clone());
                    if let Some(native) = native_turn_id {
                        thread.active_provider_thread_id = Some(native);
                    }
                    thread.updated_at = started_at.clone();
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));

                    if let Some(ref task_id) = run.delegated_task_id
                        && let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)?
                        && !task.status.is_terminal()
                    {
                        task.status = RunStatus::Running;
                        task.work_state = DelegatedTaskWorkState::Working;
                        task.updated_at = started_at;
                        let parent_id = task.parent_thread_id.clone();
                        events.push(thread_event(
                            &parent_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task },
                        ));
                    }

                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::ToolCallStarted {
                thread_id,
                run_id,
                item_id,
                native_item_id,
                tool_name,
                input,
                started_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, true, &started_at);
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let mut events = Vec::new();
                    for item in flushed {
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }
                    let tool_item = TurnItem::ToolCall {
                        id: item_id,
                        thread_id: thread_id.clone(),
                        run_id: Some(run_id),
                        native_item_id,
                        tool_name,
                        input,
                        output: None,
                        status: ToolCallStatus::InProgress,
                        exit_code: None,
                        started_at: Some(started_at.clone()),
                        completed_at: None,
                        updated_at: started_at.clone(),
                    };
                    ProjectionStore::upsert_turn_item(tx, &tool_item)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: tool_item },
                    ));
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.updated_at = started_at;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));
                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::ToolCallUpdated {
                thread_id,
                run_id,
                item_id,
                output,
                status,
                updated_at,
            } => {
                let _guard = self.command_lock.lock().await;
                self.sink.write_internal_with(|tx| {
                    let existing = ProjectionStore::get_turn_item(tx, &item_id)?;
                    let updated = match existing {
                        Some(TurnItem::ToolCall {
                            id,
                            thread_id: tid,
                            run_id: rid,
                            native_item_id,
                            tool_name,
                            input,
                            output: prev_out,
                            exit_code,
                            started_at,
                            completed_at,
                            ..
                        }) => TurnItem::ToolCall {
                            id,
                            thread_id: tid,
                            run_id: rid.or(Some(run_id)),
                            native_item_id,
                            tool_name,
                            input,
                            output: output.or(prev_out),
                            status,
                            exit_code,
                            started_at,
                            completed_at,
                            updated_at,
                        },
                        _ => TurnItem::ToolCall {
                            id: item_id,
                            thread_id: thread_id.clone(),
                            run_id: Some(run_id),
                            native_item_id: None,
                            tool_name: "tool".to_owned(),
                            input: json!({}),
                            output,
                            status,
                            exit_code: None,
                            started_at: Some(updated_at.clone()),
                            completed_at: None,
                            updated_at,
                        },
                    };
                    Ok(InternalWrite {
                        events: vec![thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item: updated },
                        )],
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::ToolCallCompleted {
                thread_id,
                run_id,
                item_id,
                output,
                exit_code,
                status,
                completed_at,
            } => {
                let _guard = self.command_lock.lock().await;
                self.sink.write_internal_with(|tx| {
                    let existing = ProjectionStore::get_turn_item(tx, &item_id)?;
                    let updated = match existing {
                        Some(TurnItem::ToolCall {
                            id,
                            thread_id: tid,
                            run_id: rid,
                            native_item_id,
                            tool_name,
                            input,
                            output: prev_out,
                            started_at,
                            ..
                        }) => TurnItem::ToolCall {
                            id,
                            thread_id: tid,
                            run_id: rid.or(Some(run_id)),
                            native_item_id,
                            tool_name,
                            input,
                            output: output.or(prev_out),
                            status,
                            exit_code,
                            started_at,
                            completed_at: Some(completed_at.clone()),
                            updated_at: completed_at,
                        },
                        _ => TurnItem::ToolCall {
                            id: item_id,
                            thread_id: thread_id.clone(),
                            run_id: Some(run_id),
                            native_item_id: None,
                            tool_name: "tool".to_owned(),
                            input: json!({}),
                            output,
                            status,
                            exit_code,
                            started_at: Some(completed_at.clone()),
                            completed_at: Some(completed_at.clone()),
                            updated_at: completed_at,
                        },
                    };
                    Ok(InternalWrite {
                        events: vec![thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item: updated },
                        )],
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::RuntimeRequestOpened {
                thread_id,
                run_id,
                request_id,
                native_request_id,
                kind,
                prompt,
                reason,
                tool_name,
                input,
                questions,
                created_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, true, &created_at);
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let mut events = Vec::new();
                    let mut effects = Vec::new();
                    let mut notifications = Vec::new();

                    for item in flushed {
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }

                    let turn_item_id = TurnItemId::generate();
                    let req = RuntimeRequest {
                        id: request_id.clone(),
                        thread_id: thread_id.clone(),
                        run_id: Some(run_id),
                        turn_item_id: Some(turn_item_id.clone()),
                        native_request_id,
                        kind,
                        status: RequestStatus::Pending,
                        prompt: prompt.clone(),
                        reason: reason.clone(),
                        tool_name,
                        input,
                        questions: questions.clone(),
                        decision: None,
                        feedback: None,
                        answers: None,
                        answered_by: None,
                        created_at: created_at.clone(),
                        resolved_at: None,
                    };
                    let item = TurnItem::RuntimeRequest {
                        id: turn_item_id,
                        thread_id: thread_id.clone(),
                        run_id: req.run_id.clone(),
                        request_id: request_id.clone(),
                        kind,
                        status: RequestStatus::Pending,
                        prompt,
                        reason,
                        questions,
                        decision: None,
                        answers: None,
                        created_at: created_at.clone(),
                        resolved_at: None,
                    };
                    // Persist item before request because runtime_requests.turn_item_id references turn_items.id.
                    ProjectionStore::upsert_turn_item(tx, &item)?;
                    ProjectionStore::upsert_runtime_request(tx, &req)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item },
                    ));
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RuntimeRequestUpdated {
                            request: req.clone(),
                        },
                    ));

                    thread.pending_request_count =
                        ProjectionStore::count_pending_requests(tx, &thread_id)?;
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.status = ThreadStatus::WaitingApproval;
                    thread.updated_at = created_at.clone();
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));

                    // DelegatedTaskQuestionReactor: surface child requests to parent thread.
                    if let Some(mut task) =
                        ProjectionStore::find_delegated_task_by_child_thread(tx, &thread_id)?
                        && !task.status.is_terminal()
                    {
                        if kind == RuntimeRequestKind::UserInput {
                            task.has_pending_question = true;
                        } else {
                            task.has_pending_approval = true;
                        }
                        task.updated_at = created_at.clone();
                        events.push(thread_event(
                            &task.parent_thread_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
                        ));
                        notifications.push(NotificationMailboxEntry {
                            id: format!("ntf_{}", Uuid::new_v4()),
                            thread_id: task.parent_thread_id.clone(),
                            source_kind: "delegated_question".to_owned(),
                            source_id: request_id.to_string(),
                            payload_json: json!({
                                "taskId": task.task_id,
                                "requestId": request_id,
                                "childThreadId": thread_id,
                                "kind": kind,
                            })
                            .to_string(),
                            status: "pending".to_owned(),
                            created_at,
                            delivered_at: None,
                        });
                        effects.push(PendingEffect::new(
                            task.parent_thread_id.clone(),
                            OutboxEffect::NotifyDelegatedQuestion {
                                parent_thread_id: task.parent_thread_id,
                                task_id: task.task_id,
                                request_id,
                            },
                        ));
                    }

                    Ok(InternalWrite {
                        events,
                        effects,
                        notifications,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::TurnSettled {
                thread_id,
                run_id,
                native_turn_id,
                summary,
                completed_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &completed_at);
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                        return Ok(InternalWrite::default());
                    };
                    if run.status.is_terminal() {
                        return Ok(InternalWrite::default());
                    }

                    let mut events = Vec::new();
                    let mut effects = Vec::new();
                    let mut notifications = Vec::new();
                    let mut latest_preview = None;

                    for item in flushed {
                        if let TurnItem::AssistantMessage { ref text, .. } = item {
                            latest_preview = Some(preview_text(text));
                        }
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }

                    run.status = RunStatus::Completed;
                    run.completed_at = Some(completed_at.clone());
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RunUpdated { run: run.clone() },
                    ));

                    if let Some(native) = native_turn_id {
                        thread.active_provider_thread_id = Some(native);
                    }
                    if let Some(preview) = latest_preview {
                        thread.latest_message_preview = Some(preview);
                    } else if let Some(ref s) = summary {
                        thread.latest_message_preview = Some(preview_text(s));
                    }
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.pending_request_count =
                        ProjectionStore::count_pending_requests(tx, &thread_id)?;
                    thread.last_error = None;
                    thread.updated_at = completed_at.clone();

                    // Promote next queued run if any.
                    if let Some(next_run) = find_next_queued_run(tx, &thread_id)? {
                        thread.active_run_id = Some(next_run.id.clone());
                        thread.latest_run_id = Some(next_run.id.clone());
                        thread.status = ThreadStatus::Running;
                        let prompt = latest_user_prompt_for_run(tx, &thread_id, &next_run.id)?
                            .unwrap_or_default();
                        effects.push(PendingEffect::new(
                            thread_id.clone(),
                            OutboxEffect::StartTurn {
                                thread_id: thread_id.clone(),
                                run_id: next_run.id,
                                prompt,
                            },
                        ));
                    } else {
                        thread.active_run_id = None;
                        thread.status = ThreadStatus::Idle;
                    }
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));

                    // Notify parent thread if this was a delegated task run.
                    if let Some(ref task_id) = run.delegated_task_id
                        && let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)?
                    {
                        let derived_summary = summary.clone().or_else(|| {
                            ProjectionStore::latest_assistant_text_for_run(
                                tx, &thread_id, &run_id,
                            )
                            .ok()
                            .flatten()
                        });
                        task.status = RunStatus::Completed;
                        task.work_state = DelegatedTaskWorkState::ResultAvailable;
                        task.summary = derived_summary;
                        task.has_pending_approval = false;
                        task.has_pending_question = false;
                        task.updated_at = completed_at.clone();
                        task.completed_at = Some(completed_at.clone());
                        events.push(thread_event(
                            &task.parent_thread_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
                        ));
                        notifications.push(NotificationMailboxEntry {
                            id: format!("ntf_{}", Uuid::new_v4()),
                            thread_id: task.parent_thread_id.clone(),
                            source_kind: "delegated_task".to_owned(),
                            source_id: task.task_id.to_string(),
                            payload_json: json!({
                                "taskId": task.task_id,
                                "childThreadId": task.child_thread_id,
                                "status": "completed",
                                "summary": task.summary,
                            })
                            .to_string(),
                            status: "pending".to_owned(),
                            created_at: completed_at,
                            delivered_at: None,
                        });
                        effects.push(PendingEffect::new(
                            task.parent_thread_id.clone(),
                            OutboxEffect::DeliverDelegatedResult {
                                parent_thread_id: task.parent_thread_id,
                                parent_run_id: task.parent_run_id,
                                task_id: task.task_id,
                            },
                        ));
                    }

                    Ok(InternalWrite {
                        events,
                        effects,
                        notifications,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::TurnFailed {
                thread_id,
                run_id,
                native_turn_id,
                message,
                code,
                retryable,
                failed_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &failed_at);
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                        return Ok(InternalWrite::default());
                    };
                    if run.status.is_terminal() {
                        return Ok(InternalWrite::default());
                    }

                    let mut events = Vec::new();
                    let mut effects = Vec::new();
                    let mut notifications = Vec::new();

                    for item in flushed {
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }

                    let err_item = TurnItem::Error {
                        id: TurnItemId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: Some(run_id.clone()),
                        message: message.clone(),
                        code,
                        retryable,
                        created_at: failed_at.clone(),
                    };
                    ProjectionStore::upsert_turn_item(tx, &err_item)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: err_item },
                    ));

                    run.status = RunStatus::Failed;
                    run.completed_at = Some(failed_at.clone());
                    run.error = Some(message.clone());
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RunUpdated { run: run.clone() },
                    ));

                    if let Some(native) = native_turn_id {
                        thread.active_provider_thread_id = Some(native);
                    }
                    thread.active_run_id = None;
                    thread.status = ThreadStatus::Error;
                    thread.last_error = Some(message.clone());
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.pending_request_count =
                        ProjectionStore::count_pending_requests(tx, &thread_id)?;
                    thread.updated_at = failed_at.clone();
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));

                    if let Some(ref task_id) = run.delegated_task_id
                        && let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)?
                    {
                        task.status = RunStatus::Failed;
                        task.work_state = DelegatedTaskWorkState::Failed;
                        task.summary = Some(message.clone());
                        task.has_pending_approval = false;
                        task.has_pending_question = false;
                        task.updated_at = failed_at.clone();
                        task.completed_at = Some(failed_at.clone());
                        events.push(thread_event(
                            &task.parent_thread_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
                        ));
                        notifications.push(NotificationMailboxEntry {
                            id: format!("ntf_{}", Uuid::new_v4()),
                            thread_id: task.parent_thread_id.clone(),
                            source_kind: "delegated_task".to_owned(),
                            source_id: task.task_id.to_string(),
                            payload_json: json!({
                                "taskId": task.task_id,
                                "childThreadId": task.child_thread_id,
                                "status": "failed",
                                "error": message,
                            })
                            .to_string(),
                            status: "pending".to_owned(),
                            created_at: failed_at,
                            delivered_at: None,
                        });
                        effects.push(PendingEffect::new(
                            task.parent_thread_id.clone(),
                            OutboxEffect::DeliverDelegatedResult {
                                parent_thread_id: task.parent_thread_id,
                                parent_run_id: task.parent_run_id,
                                task_id: task.task_id,
                            },
                        ));
                    }

                    Ok(InternalWrite {
                        events,
                        effects,
                        notifications,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::SessionClosed {
                session_id,
                thread_id,
                closed_at,
                ..
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &closed_at);
                self.sink.write_internal_with(|tx| {
                    tx.execute(
                        "UPDATE provider_sessions
                         SET status = 'stopped', closed_at = ?1, updated_at = ?1
                         WHERE session_id = ?2",
                        rusqlite::params![closed_at.as_str(), session_id.as_str()],
                    )?;
                    let mut events = Vec::new();
                    for item in flushed {
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }
                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
        }
    }

    fn record_delta(
        &self,
        thread_id: &ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        delta: String,
        is_reasoning: bool,
    ) {
        {
            let mut buffers = self
                .streaming_buffers
                .lock()
                .expect("streaming_buffers mutex poisoned");
            let entry = buffers
                .entry((thread_id.clone(), item_id.clone()))
                .or_insert_with(|| StreamingBuffer {
                    text: String::new(),
                    is_reasoning,
                    run_id: Some(run_id.clone()),
                    created_at: IsoDateTime::now(),
                });
            entry.text.push_str(&delta);
            entry.is_reasoning = is_reasoning;
            entry.run_id = Some(run_id.clone());
        }
        self.sink
            .emit_ephemeral_delta(thread_id, Some(run_id), item_id, delta, is_reasoning);
    }

    fn flush_buffered_items(
        &self,
        thread_id: &ThreadId,
        streaming: bool,
        now: &IsoDateTime,
    ) -> Vec<TurnItem> {
        let mut buffers = self
            .streaming_buffers
            .lock()
            .expect("streaming_buffers mutex poisoned");
        let keys: Vec<(ThreadId, TurnItemId)> = buffers
            .keys()
            .filter(|(tid, _)| tid == thread_id)
            .cloned()
            .collect();
        let mut items = Vec::with_capacity(keys.len());
        for key in keys {
            let snapshot = if streaming {
                buffers
                    .get(&key)
                    .map(|b| (b.text.clone(), b.is_reasoning, b.run_id.clone(), b.created_at.clone()))
            } else {
                buffers
                    .remove(&key)
                    .map(|b| (b.text, b.is_reasoning, b.run_id, b.created_at))
            };
            if let Some((text, is_reasoning, run_id, created_at)) = snapshot {
                let item = if is_reasoning {
                    TurnItem::Reasoning {
                        id: key.1,
                        thread_id: key.0,
                        run_id,
                        text,
                        streaming,
                        created_at,
                        updated_at: now.clone(),
                    }
                } else {
                    TurnItem::AssistantMessage {
                        id: key.1,
                        thread_id: key.0,
                        run_id,
                        text,
                        streaming,
                        created_at,
                        updated_at: now.clone(),
                    }
                };
                items.push(item);
            }
        }
        items
    }
}

pub fn delegated_completion_text(task_id: &DelegatedTaskId) -> String {
    format!(
        "Delegated task finished. Read the result with task_status {}",
        json!({ "taskId": task_id })
    )
}

fn build_command(
    tx: &Transaction<'_>,
    command: OrchestrationCommand,
    max_mode: RuntimeMode,
) -> Result<CommandDecision> {
    let now = IsoDateTime::now();
    let command_type = command.command_type().to_owned();

    match command {
        OrchestrationCommand::ProjectCreate {
            command_id,
            project_id,
            title,
            workspace_root,
            default_model_selection,
        } => {
            if ProjectionStore::get_project_shell(tx, &project_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!("project {project_id} already exists"),
                });
            }
            // Stable ProjectId allows duplicate directory names without sharing history.
            let project = ProjectShell {
                id: project_id.clone(),
                title,
                workspace_root,
                default_model_selection,
                created_at: now.clone(),
                updated_at: now,
                archived_at: None,
            };
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Project,
                aggregate_id: project_id.to_string(),
                command_type,
                events: vec![project_event(
                    &project_id,
                    OrchestrationEvent::ProjectUpserted { project },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ProjectUpdate {
            command_id,
            project_id,
            title,
            default_model_selection,
        } => {
            let Some(mut project) = ProjectionStore::get_project_shell(tx, &project_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!("project {project_id} not found"),
                });
            };
            if let Some(new_title) = title {
                project.title = new_title;
            }
            if default_model_selection.is_some() {
                project.default_model_selection = default_model_selection;
            }
            project.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Project,
                aggregate_id: project_id.to_string(),
                command_type,
                events: vec![project_event(
                    &project_id,
                    OrchestrationEvent::ProjectUpserted { project },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ProjectDelete {
            command_id,
            project_id,
        } => {
            if ProjectionStore::get_project_shell(tx, &project_id)?.is_none() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!("project {project_id} not found"),
                });
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Project,
                aggregate_id: project_id.to_string(),
                command_type,
                events: vec![project_event(
                    &project_id.clone(),
                    OrchestrationEvent::ProjectDeleted { project_id },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadCreate {
            command_id,
            thread_id,
            project_id,
            title,
            model_selection,
            runtime_mode,
            interaction_mode,
            created_by,
            creation_source,
            initial_text,
            workspace_mode,
            link_origin,
        } => {
            let Some(project) = ProjectionStore::get_project_shell(tx, &project_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("project {project_id} not found"),
                });
            };
            if ProjectionStore::get_thread_shell(tx, &thread_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} already exists"),
                });
            }

            let effective_mode = narrow_runtime_mode(max_mode, runtime_mode);
            let workspace = workspace_mode.map(|mode| WorkspaceBinding {
                mode,
                backend: WorkspaceBackendKind::GitWorktree,
                root_path: project.workspace_root.clone(),
                branch: None,
                base_commit: None,
            });
            let mut thread = ThreadShell {
                id: thread_id.clone(),
                project_id,
                title,
                created_by,
                creation_source,
                provider_instance_id: model_selection.instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode,
                lineage: ThreadLineage::root(thread_id.clone()),
                status: ThreadStatus::Idle,
                active_run_id: None,
                latest_run_id: None,
                active_provider_thread_id: None,
                pending_request_count: 0,
                item_count: 0,
                last_error: None,
                latest_message_preview: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                archived_at: None,
                workspace,
                link_origin,
                handoff: None,
            };

            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::ThreadCreated {
                    thread: thread.clone(),
                },
            )];
            let mut effects = Vec::new();

            if let Some(text) = initial_text.filter(|s| !s.trim().is_empty()) {
                let run_id = RunId::generate();
                let run = RunRecord {
                    id: run_id.clone(),
                    thread_id: thread_id.clone(),
                    ordinal: 1,
                    status: RunStatus::Queued,
                    provider_instance_id: model_selection.instance_id.clone(),
                    model_selection,
                    runtime_mode: effective_mode,
                    interaction_mode,
                    created_by,
                    creation_source,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: None,
                    completed_at: None,
                    error: None,
                };
                let user_item = TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: thread_id.clone(),
                    run_id: Some(run_id.clone()),
                    created_by,
                    creation_source,
                    sender_thread_id: None,
                    text: text.clone(),
                    created_at: now,
                };
                thread.status = ThreadStatus::Running;
                thread.active_run_id = Some(run_id.clone());
                thread.latest_run_id = Some(run_id.clone());
                thread.item_count = 1;
                thread.latest_message_preview = Some(preview_text(&text));

                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run },
                ));
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: user_item },
                ));
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::StartTurn {
                        thread_id: thread_id.clone(),
                        run_id,
                        prompt: text,
                    },
                ));
            }

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadUpdate {
            command_id,
            thread_id,
            title,
            model_selection,
            runtime_mode,
            interaction_mode,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(new_title) = title {
                thread.title = new_title;
            }
            if let Some(selection) = model_selection {
                thread.provider_instance_id = selection.instance_id.clone();
                thread.model_selection = selection;
            }
            if let Some(requested_mode) = runtime_mode {
                let mut ceiling = max_mode;
                if let Some(ref parent_id) = thread.lineage.parent_thread_id
                    && let Some(parent) = ProjectionStore::get_thread_shell(tx, parent_id)?
                {
                    ceiling = narrow_runtime_mode(ceiling, parent.runtime_mode);
                }
                thread.runtime_mode = narrow_runtime_mode(ceiling, requested_mode);
            }
            if let Some(mode) = interaction_mode {
                thread.interaction_mode = mode;
            }
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadArchive {
            command_id,
            thread_id,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            thread.archived_at = Some(now.clone());
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadUnarchive {
            command_id,
            thread_id,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            thread.archived_at = None;
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadDelete {
            command_id,
            thread_id,
        } => {
            if ProjectionStore::get_thread_shell(tx, &thread_id)?.is_none() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            }
            let mut effects = Vec::new();
            if let Some(session) = ProjectionStore::get_active_provider_session(tx, &thread_id)? {
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::CloseSession {
                        session_id: session.session_id,
                        thread_id: thread_id.clone(),
                    },
                ));
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id.clone(),
                    OrchestrationEvent::ThreadDeleted { thread_id },
                )],
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunSendMessage {
            command_id,
            thread_id,
            run_id,
            text,
            created_by,
            creation_source,
            sender_thread_id,
            model_selection,
            queue_if_running,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            let has_active = thread.active_run_id.is_some()
                && matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                );
            if has_active && !queue_if_running {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} already has an active run"),
                });
            }

            let effective_selection = model_selection.unwrap_or_else(|| thread.model_selection.clone());
            let mut ceiling = max_mode;
            if let Some(ref parent_id) = thread.lineage.parent_thread_id
                && let Some(parent) = ProjectionStore::get_thread_shell(tx, parent_id)?
            {
                ceiling = narrow_runtime_mode(ceiling, parent.runtime_mode);
            }
            let effective_mode = narrow_runtime_mode(ceiling, thread.runtime_mode);
            let ordinal = ProjectionStore::next_run_ordinal(tx, &thread_id)?;

            let run = RunRecord {
                id: run_id.clone(),
                thread_id: thread_id.clone(),
                ordinal,
                status: RunStatus::Queued,
                provider_instance_id: effective_selection.instance_id.clone(),
                model_selection: effective_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode: thread.interaction_mode,
                created_by,
                creation_source,
                parent_run_id: None,
                delegated_task_id: None,
                requested_at: now.clone(),
                started_at: None,
                completed_at: None,
                error: None,
            };
            let user_item = TurnItem::UserMessage {
                id: TurnItemId::generate(),
                thread_id: thread_id.clone(),
                run_id: Some(run_id.clone()),
                created_by,
                creation_source,
                sender_thread_id,
                text: text.clone(),
                created_at: now.clone(),
            };

            let mut effects = Vec::new();
            if !has_active {
                thread.status = ThreadStatus::Running;
                thread.active_run_id = Some(run_id.clone());
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::StartTurn {
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                        prompt: text.clone(),
                    },
                ));
            }
            thread.model_selection = effective_selection.clone();
            thread.provider_instance_id = effective_selection.instance_id;
            thread.runtime_mode = effective_mode;
            thread.latest_run_id = Some(run_id);
            thread.latest_message_preview = Some(preview_text(&text));
            thread.item_count = thread.item_count.saturating_add(1);
            thread.last_error = None;
            thread.updated_at = now;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![
                    thread_event(&thread_id, OrchestrationEvent::RunUpdated { run }),
                    thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: user_item },
                    ),
                    thread_event(&thread_id, OrchestrationEvent::ThreadUpdated { thread }),
                ],
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunSteer {
            command_id,
            thread_id,
            target_run_id,
            text,
            created_by,
            creation_source,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            let Some(run) = ProjectionStore::get_run(tx, &target_run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {target_run_id} not found"),
                });
            };
            if run.thread_id != thread_id || !run.status.is_active() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {target_run_id} is not active"),
                });
            }
            let Some(session) = ProjectionStore::get_active_provider_session(tx, &thread_id)?
            else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} has no active provider session to steer"),
                });
            };

            let steer_item = TurnItem::UserMessage {
                id: TurnItemId::generate(),
                thread_id: thread_id.clone(),
                run_id: Some(target_run_id.clone()),
                created_by,
                creation_source,
                sender_thread_id: None,
                text: text.clone(),
                created_at: now.clone(),
            };
            thread.item_count = thread.item_count.saturating_add(1);
            thread.latest_message_preview = Some(preview_text(&text));
            thread.updated_at = now;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![
                    thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: steer_item },
                    ),
                    thread_event(&thread_id, OrchestrationEvent::ThreadUpdated { thread }),
                ],
                effects: vec![PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::SteerTurn {
                        session_id: session.session_id,
                        thread_id,
                        run_id: target_run_id,
                        text,
                    },
                )],
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunInterrupt {
            command_id,
            thread_id,
            run_id,
            reason,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            let target_run_id = run_id.or_else(|| thread.active_run_id.clone());
            let mut events = Vec::new();
            let mut effects = Vec::new();

            if let Some(rid) = target_run_id
                && let Some(mut run) = ProjectionStore::get_run(tx, &rid)?
                && run.status.is_active()
            {
                run.status = RunStatus::Interrupted;
                run.completed_at = Some(now.clone());
                run.error = reason.clone();
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run },
                ));
                if let Some(session) =
                    ProjectionStore::get_active_provider_session(tx, &thread_id)?
                {
                    effects.push(PendingEffect::new(
                        thread_id.clone(),
                        OutboxEffect::InterruptTurn {
                            session_id: session.session_id,
                            thread_id: thread_id.clone(),
                            run_id: rid,
                        },
                    ));
                }
            }

            if let Some(ref msg) = reason {
                let note = TurnItem::SystemNote {
                    id: TurnItemId::generate(),
                    thread_id: thread_id.clone(),
                    run_id: thread.active_run_id.clone(),
                    message: msg.clone(),
                    level: SystemNoteLevel::Info,
                    created_at: now.clone(),
                };
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: note },
                ));
                thread.item_count = thread.item_count.saturating_add(1);
            }

            thread.active_run_id = None;
            thread.status = ThreadStatus::Interrupted;
            thread.updated_at = now.clone();
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));

            // Stop active child delegations spawned by this parent thread.
            let children = ProjectionStore::list_delegated_tasks(tx, &thread_id)?;
            for mut task in children {
                if task.status.is_active() {
                    stop_delegated_task(
                        tx,
                        &mut task,
                        reason.as_deref(),
                        &now,
                        &mut events,
                        &mut effects,
                    )?;
                }
            }

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunCancelQueued {
            command_id,
            thread_id,
            run_id,
        } => {
            let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            };
            if run.thread_id != thread_id || run.status != RunStatus::Queued {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} is not queued"),
                });
            }
            run.status = RunStatus::Cancelled;
            run.completed_at = Some(now.clone());
            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::RunUpdated { run },
            )];
            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                && thread.active_run_id.as_ref() == Some(&run_id)
            {
                thread.active_run_id = None;
                thread.status = ThreadStatus::Idle;
                thread.updated_at = now;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RuntimeRequestRespond {
            command_id,
            thread_id,
            request_id,
            decision,
            feedback,
            answers,
            answered_by,
        } => {
            let Some(mut req) = ProjectionStore::get_runtime_request(tx, &request_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} not found"),
                });
            };
            if req.thread_id != thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} does not belong to thread {thread_id}"),
                });
            }
            // Atomic single-consumption guard: concurrent responders fail here.
            if req.status != RequestStatus::Pending {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} is already resolved"),
                });
            }
            let new_status = match (decision, answers.is_some()) {
                (
                    Some(
                        ApprovalDecision::Accept
                        | ApprovalDecision::AcceptForSession
                        | ApprovalDecision::AcceptAlways,
                    ),
                    _,
                ) => RequestStatus::Approved,
                (Some(ApprovalDecision::Decline), _) => RequestStatus::Denied,
                (Some(ApprovalDecision::Cancel), _) => RequestStatus::Cancelled,
                (None, true) => RequestStatus::Answered,
                (None, false) => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: "runtime request response requires a decision or answers".to_owned(),
                    });
                }
            };

            req.status = new_status;
            req.decision = decision;
            req.feedback = feedback.clone();
            req.answers = answers.clone();
            req.answered_by = Some(answered_by);
            req.resolved_at = Some(now.clone());

            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::RuntimeRequestUpdated {
                    request: req.clone(),
                },
            )];
            // Apply request update now so pending counts below see the resolved status.
            ProjectionStore::upsert_runtime_request(tx, &req)?;

            if let Some(ref item_id) = req.turn_item_id
                && let Some(TurnItem::RuntimeRequest {
                    id,
                    thread_id: tid,
                    run_id,
                    request_id: rid,
                    kind,
                    prompt,
                    reason,
                    questions,
                    created_at,
                    ..
                }) = ProjectionStore::get_turn_item(tx, item_id)?
            {
                let updated_item = TurnItem::RuntimeRequest {
                    id,
                    thread_id: tid,
                    run_id,
                    request_id: rid,
                    kind,
                    status: new_status,
                    prompt,
                    reason,
                    questions,
                    decision,
                    answers: answers.clone(),
                    created_at,
                    resolved_at: Some(now.clone()),
                };
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: updated_item },
                ));
            }

            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? {
                let remaining = ProjectionStore::count_pending_requests(tx, &thread_id)?;
                thread.pending_request_count = remaining;
                if remaining == 0 && thread.status == ThreadStatus::WaitingApproval {
                    thread.status = if thread.active_run_id.is_some() {
                        ThreadStatus::Running
                    } else {
                        ThreadStatus::Idle
                    };
                }
                thread.updated_at = now.clone();
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }

            // Recompute pending approval/question flags on any owning delegated task.
            if let Some(mut task) =
                ProjectionStore::find_delegated_task_by_child_thread(tx, &thread_id)?
            {
                let pending = ProjectionStore::list_pending_requests(tx, &thread_id)?;
                task.has_pending_question = pending
                    .iter()
                    .any(|r| r.kind == RuntimeRequestKind::UserInput);
                task.has_pending_approval = pending
                    .iter()
                    .any(|r| r.kind != RuntimeRequestKind::UserInput);
                task.updated_at = now;
                let parent_id = task.parent_thread_id.clone();
                events.push(thread_event(
                    &parent_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task },
                ));
            }

            let mut effects = Vec::new();
            if let Some(session) = ProjectionStore::get_active_provider_session(tx, &thread_id)? {
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::RespondRuntimeRequest {
                        session_id: session.session_id,
                        thread_id,
                        request_id,
                        decision,
                        feedback,
                        answers,
                    },
                ));
            }

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: req.thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::DelegatedTaskCreate {
            command_id,
            task_id,
            parent_thread_id,
            parent_run_id,
            child_thread_id,
            child_run_id,
            title,
            task,
            role,
            model_selection,
            runtime_mode,
            interaction_mode,
            client_request_id,
            isolation,
        } => {
            if let Some(ref req_id) = client_request_id
                && ProjectionStore::find_delegated_task_by_client_request(
                    tx,
                    &parent_run_id,
                    req_id,
                )?
                .is_some()
            {
                // Already created for this parent_run_id + client_request_id.
                let seq = ProjectionStore::latest_seq(tx)?;
                return Ok(CommandDecision::ReturnExisting {
                    receipt: CommandReceipt {
                        command_id,
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        accepted_at: now,
                        result_sequence: seq,
                        status: CommandReceiptStatus::Accepted,
                        error: None,
                    },
                });
            }

            let Some(parent_thread) = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
            else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("parent thread {parent_thread_id} not found"),
                });
            };
            if ProjectionStore::get_run(tx, &parent_run_id)?.is_none() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("parent run {parent_run_id} not found"),
                });
            }

            // Strictly narrow runtime mode: host/caller ceiling -> parent mode -> requested mode.
            let effective_mode = narrow_runtime_mode(
                narrow_runtime_mode(max_mode, parent_thread.runtime_mode),
                runtime_mode,
            );
            let workspace = match isolation {
                Some(mode) => {
                    let project = ProjectionStore::get_project_shell(tx, &parent_thread.project_id)?;
                    Some(WorkspaceBinding {
                        mode,
                        backend: WorkspaceBackendKind::GitWorktree,
                        root_path: project.map(|p| p.workspace_root).unwrap_or_default(),
                        branch: None,
                        base_commit: None,
                    })
                }
                None => parent_thread.workspace.clone(),
            };

            let child_thread = ThreadShell {
                id: child_thread_id.clone(),
                project_id: parent_thread.project_id,
                title: title.clone(),
                created_by: Actor::Agent,
                creation_source: CreationSource::Mcp,
                provider_instance_id: model_selection.instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode,
                lineage: ThreadLineage {
                    parent_thread_id: Some(parent_thread_id.clone()),
                    relationship_to_parent: Some(ThreadRelationship::Subagent),
                    root_thread_id: parent_thread.lineage.root_thread_id,
                },
                status: ThreadStatus::Running,
                active_run_id: Some(child_run_id.clone()),
                latest_run_id: Some(child_run_id.clone()),
                active_provider_thread_id: None,
                pending_request_count: 0,
                item_count: 1,
                last_error: None,
                latest_message_preview: Some(preview_text(&task)),
                created_at: now.clone(),
                updated_at: now.clone(),
                archived_at: None,
                workspace,
                link_origin: parent_thread.link_origin.clone(),
                handoff: None,
            };
            let child_run = RunRecord {
                id: child_run_id.clone(),
                thread_id: child_thread_id.clone(),
                ordinal: 1,
                status: RunStatus::Queued,
                provider_instance_id: model_selection.instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode,
                created_by: Actor::Agent,
                creation_source: CreationSource::Mcp,
                parent_run_id: Some(parent_run_id.clone()),
                delegated_task_id: Some(task_id.clone()),
                requested_at: now.clone(),
                started_at: None,
                completed_at: None,
                error: None,
            };
            let child_prompt_item = TurnItem::UserMessage {
                id: TurnItemId::generate(),
                thread_id: child_thread_id.clone(),
                run_id: Some(child_run_id.clone()),
                created_by: Actor::Agent,
                creation_source: CreationSource::Mcp,
                sender_thread_id: Some(parent_thread_id.clone()),
                text: task.clone(),
                created_at: now.clone(),
            };
            let delegated_task = DelegatedTaskRecord {
                task_id,
                parent_thread_id: parent_thread_id.clone(),
                parent_run_id,
                child_thread_id: child_thread_id.clone(),
                child_run_id: Some(child_run_id.clone()),
                title,
                role,
                model_selection,
                runtime_mode: effective_mode,
                interaction_mode,
                work_state: DelegatedTaskWorkState::Working,
                status: RunStatus::Queued,
                summary: None,
                has_pending_question: false,
                has_pending_approval: false,
                client_request_id,
                created_at: now.clone(),
                updated_at: now,
                completed_at: None,
            };

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: parent_thread_id.to_string(),
                command_type,
                // Ordering matters for FK constraints: child_thread -> child_run -> turn_item -> delegated_task.
                events: vec![
                    thread_event(
                        &child_thread_id,
                        OrchestrationEvent::ThreadCreated {
                            thread: child_thread,
                        },
                    ),
                    thread_event(
                        &child_thread_id,
                        OrchestrationEvent::RunUpdated { run: child_run },
                    ),
                    thread_event(
                        &child_thread_id,
                        OrchestrationEvent::TurnItemUpserted {
                            item: child_prompt_item,
                        },
                    ),
                    thread_event(
                        &parent_thread_id,
                        OrchestrationEvent::DelegatedTaskUpdated {
                            task: delegated_task,
                        },
                    ),
                ],
                effects: vec![PendingEffect::new(
                    child_thread_id.clone(),
                    OutboxEffect::StartTurn {
                        thread_id: child_thread_id,
                        run_id: child_run_id,
                        prompt: task,
                    },
                )],
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::DelegatedTaskCancel {
            command_id,
            parent_thread_id,
            task_id,
            reason,
        } => {
            let Some(mut task) = ProjectionStore::get_delegated_task(tx, &task_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} not found"),
                });
            };
            if task.parent_thread_id != parent_thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} does not belong to thread {parent_thread_id}"),
                });
            }
            if task.status.is_terminal() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} is already terminal"),
                });
            }
            let mut events = Vec::new();
            let mut effects = Vec::new();
            stop_delegated_task(
                tx,
                &mut task,
                reason.as_deref(),
                &now,
                &mut events,
                &mut effects,
            )?;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: parent_thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::CheckpointRollback {
            command_id,
            thread_id,
            run_id,
        } => {
            let Some(thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if ProjectionStore::get_run(tx, &run_id)?.is_none() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            }
            let checkpoints = ProjectionStore::list_checkpoints(tx, &thread_id)?;
            if !checkpoints
                .iter()
                .any(|cp| cp.run_id == run_id && cp.status == CheckpointStatus::Captured)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("no captured checkpoint for run {run_id}"),
                });
            }
            // Filesystem rollback execution is wired to the workspace backend in Wave 2/3.
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread.id.to_string(),
                command_type,
                events: Vec::new(),
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
    }
}

fn stop_delegated_task(
    tx: &Transaction<'_>,
    task: &mut DelegatedTaskRecord,
    reason: Option<&str>,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
    effects: &mut Vec<PendingEffect>,
) -> Result<()> {
    if let Some(ref child_run_id) = task.child_run_id
        && let Some(mut child_run) = ProjectionStore::get_run(tx, child_run_id)?
        && child_run.status.is_active()
    {
        let was_running = child_run.status == RunStatus::Running;
        child_run.status = if was_running {
            RunStatus::Interrupted
        } else {
            RunStatus::Cancelled
        };
        child_run.completed_at = Some(now.clone());
        child_run.error = reason.map(ToOwned::to_owned);
        events.push(thread_event(
            &task.child_thread_id,
            OrchestrationEvent::RunUpdated { run: child_run },
        ));
        if was_running
            && let Some(session) =
                ProjectionStore::get_active_provider_session(tx, &task.child_thread_id)?
        {
            effects.push(PendingEffect::new(
                task.child_thread_id.clone(),
                OutboxEffect::InterruptTurn {
                    session_id: session.session_id,
                    thread_id: task.child_thread_id.clone(),
                    run_id: child_run_id.clone(),
                },
            ));
        }
    }
    if let Some(mut child_thread) = ProjectionStore::get_thread_shell(tx, &task.child_thread_id)? {
        child_thread.active_run_id = None;
        child_thread.status = ThreadStatus::Interrupted;
        child_thread.updated_at = now.clone();
        events.push(thread_event(
            &task.child_thread_id,
            OrchestrationEvent::ThreadUpdated {
                thread: child_thread,
            },
        ));
    }
    task.status = RunStatus::Cancelled;
    task.work_state = DelegatedTaskWorkState::Cancelled;
    task.summary = reason.map(ToOwned::to_owned);
    task.has_pending_approval = false;
    task.has_pending_question = false;
    task.updated_at = now.clone();
    task.completed_at = Some(now.clone());
    events.push(thread_event(
        &task.parent_thread_id,
        OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
    ));
    Ok(())
}

fn find_next_queued_run(tx: &Transaction<'_>, thread_id: &ThreadId) -> Result<Option<RunRecord>> {
    let runs = ProjectionStore::list_runs(tx, thread_id)?;
    Ok(runs.into_iter().find(|r| r.status == RunStatus::Queued))
}

fn latest_user_prompt_for_run(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> Result<Option<String>> {
    let items = ProjectionStore::list_turn_items(tx, thread_id)?;
    Ok(items.into_iter().find_map(|item| match item {
        TurnItem::UserMessage {
            run_id: rid, text, ..
        } if rid.as_ref() == Some(run_id) => Some(text),
        _ => None,
    }))
}

fn project_event(project_id: &ProjectId, event: OrchestrationEvent) -> PendingEvent {
    PendingEvent {
        aggregate_kind: AggregateKind::Project,
        stream_id: project_id.to_string(),
        event,
    }
}

fn thread_event(thread_id: &ThreadId, event: OrchestrationEvent) -> PendingEvent {
    PendingEvent {
        aggregate_kind: AggregateKind::Thread,
        stream_id: thread_id.to_string(),
        event,
    }
}

fn preview_text(text: &str) -> String {
    let trimmed = text.trim();
    let mut chars = trimmed.chars();
    let preview: String = chars.by_ref().take(120).collect();
    if chars.next().is_some() {
        format!("{preview}...")
    } else {
        preview
    }
}
