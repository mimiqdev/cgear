use super::*;
use cgear_contracts::{ProjectShell, ThreadHandoffMode, ThreadStreamMessage};

const MAX_QUEUE_READ_CHARS: usize = 16_000;
const DEFAULT_WAIT_TIMEOUT_MS: u64 = 30_000;
const MAX_WAIT_TIMEOUT_MS: u64 = 45_000;
const MAX_BACKGROUND_WAIT_TASKS: usize = 20;

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_queue",
            "description": "Manage a thread's queued messages. Omit `threadId` for this thread. Actions: list, read, edit (replace `text`), cancel, reorder (`orderedRunIds`), promote_to_steer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "read", "edit", "cancel", "reorder", "promote_to_steer"] },
                    "threadId": { "type": "string", "description": "Optional target thread ID (defaults to this thread)." },
                    "runId": { "type": "string", "description": "Queued run ID (required for read/edit/cancel/promote_to_steer)." },
                    "queuedRunId": { "type": "string", "description": "Alias for runId." },
                    "text": { "type": "string", "maxLength": 100000, "description": "Replacement message text for action=edit." },
                    "orderedRunIds": { "type": "array", "items": { "type": "string" }, "description": "Complete desired run ID order for action=reorder." },
                    "runIds": { "type": "array", "items": { "type": "string" }, "description": "Alias for orderedRunIds." }
                },
                "required": ["action"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Manage queued messages",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_search",
            "description": "Search active threads by title and messages within the current project.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query text." },
                    "projectId": { "type": "string", "description": "Optional project ID (restricted to current project)." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Maximum number of hits to return (default 20)." }
                },
                "required": ["query"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Search threads",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_thread_update",
            "description": "Update a thread's title, pinned flag, or archived state. Omit `threadId` for this thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "title": { "type": "string" },
                    "pinned": { "type": "boolean" },
                    "archived": { "type": "boolean" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Update thread metadata",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_configure",
            "description": "Read a thread's modelSelection, runtimeMode, and interactionMode, or update them via ThreadUpdate (respecting this session's runtimeMode ceiling). Omit `threadId` for this thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "modelSelection": {
                        "type": "object",
                        "properties": {
                            "instanceId": { "type": "string" },
                            "model": { "type": "string" },
                            "options": { "type": "array" }
                        },
                        "required": ["instanceId", "model"]
                    },
                    "runtimeMode": { "type": "string", "enum": ["approval-required", "auto-accept-edits", "auto", "full-access"] },
                    "interactionMode": { "type": "string", "enum": ["default", "plan"] }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read or configure a thread",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_transfer",
            "description": "Fork a thread from an optional `sourceRunId` into a new thread, or merge a forked thread back into its parent with optional `summary`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["fork", "merge_back"] },
                    "threadId": { "type": "string", "description": "Source thread ID for fork, or fork thread ID for merge_back (defaults to this thread)." },
                    "sourceRunId": { "type": "string", "description": "Optional run ID boundary." },
                    "upToRunId": { "type": "string", "description": "Alias for sourceRunId." },
                    "title": { "type": "string", "description": "Optional title for the forked thread." },
                    "summary": { "type": "string", "description": "Optional merge summary when action is merge_back." }
                },
                "required": ["action"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Fork or merge back a thread",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_fork",
            "description": "Fork a thread into a new thread in the same project, cloning completed runs and turn items up to `upToRunId` (defaults to the latest completed run) with a fresh provider session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Source thread ID (defaults to this thread)." },
                    "upToRunId": { "type": "string", "description": "Optional run ID boundary (inclusive)." },
                    "sourceRunId": { "type": "string", "description": "Alias for upToRunId." },
                    "title": { "type": "string", "description": "Optional title for the forked thread." },
                    "workspaceMode": { "type": "string", "enum": ["shared", "worktree"], "description": "Optional workspace mode override; inherits source workspace when omitted." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Fork a thread",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_handoff",
            "description": "Hand off a thread to a linked peer environment using the server handoff transfer protocol. Optionally send a `continuationPrompt` once adopted on the remote peer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Optional thread ID to hand off (defaults to this thread)." },
                    "targetEnvironmentId": { "type": "string", "description": "Target paired peer environment ID or link ID." },
                    "environmentId": { "type": "string", "description": "Alias for targetEnvironmentId." },
                    "targetProjectId": { "type": "string", "description": "Optional target project ID on the remote peer." },
                    "mode": { "type": "string", "enum": ["conversation_only", "with_workspace", "conversation-only", "with-workspace"], "description": "Transfer mode (default conversation_only)." },
                    "continuationPrompt": { "type": "string", "maxLength": 120000, "description": "Optional prompt dispatched on the remote thread after adoption." }
                },
                "required": ["targetEnvironmentId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Hand off thread to a peer",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "cgear_environment_links",
            "description": "List active paired peer environments (direct-IP links). Pass a link's `peerEnvironmentId` or `id` to `delegate_task` or `cgear_thread_handoff`.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            },
            "annotations": {
                "title": "List paired peer environments",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_thread_force_stop",
            "description": "Force stop a thread's active run when soft interrupt stalls. Kills the thread's provider session immediately, cancels pending requests for that run, and holds the queue. Optional `runId` guards against stopping a newer run.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Target thread ID to force stop." },
                    "runId": { "type": "string", "description": "Optional active run ID guard." }
                },
                "required": ["threadId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Force stop a thread",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_wait",
            "description": "Wait event-driven for a thread's run to settle, fail, or be interrupted. Omit `runId` to wait on the latest run. Returns immediately if already terminal or idle. `timeoutMs` defaults to 30000 and is capped at 45000.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Target thread ID to wait for." },
                    "runId": { "type": "string", "description": "Optional run ID to wait for (defaults to latest run)." },
                    "timeoutMs": { "type": "integer", "minimum": 0, "maximum": 45000, "description": "Timeout in milliseconds (default 30000, max 45000)." }
                },
                "required": ["threadId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Wait for a thread run",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_background_wait",
            "description": "Wait event-driven until at least one delegated task settles, fails, or is cancelled (or until timeout). Unknown or inaccessible task IDs are reported with `notFound: true`. `timeoutMs` defaults to 30000 and is capped at 45000.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "minItems": 1,
                        "maxItems": 20,
                        "description": "Delegated task IDs to wait on."
                    },
                    "timeoutMs": { "type": "integer", "minimum": 0, "maximum": 45000, "description": "Timeout in milliseconds (default 30000, max 45000)." }
                },
                "required": ["taskIds"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Wait for delegated background tasks",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
    ]
}

fn parse_handoff_mode_arg(raw: &str) -> Result<ThreadHandoffMode, McpToolError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "conversation_only" | "conversation-only" => Ok(ThreadHandoffMode::ConversationOnly),
        "with_workspace" | "with-workspace" => Ok(ThreadHandoffMode::WithWorkspace),
        other => Err(McpToolError::invalid(format!(
            "Invalid mode `{other}`; expected `conversation_only` or `with_workspace`."
        ))),
    }
}

fn truncate_chars(text: &str, max: usize) -> (String, bool) {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max).collect();
    let truncated = chars.next().is_some();
    (collected, truncated)
}

fn queued_run_texts(items: &[TurnItem]) -> HashMap<RunId, String> {
    let mut texts = HashMap::new();
    for item in items {
        if let TurnItem::UserMessage {
            run_id: Some(run_id),
            text,
            ..
        } = item
        {
            texts.insert(run_id.clone(), text.clone());
        }
    }
    texts
}

impl OrchestratorMcpService {
    pub(super) async fn cgear_queue(&self, args: &Value) -> Result<Value, McpToolError> {
        let action = required_str(args, &["action"])?;
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());

        if let Some(target) = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            && target.context_policy == cgear_contracts::ThreadContextPolicy::Blind
            && thread_id != self.scope.parent_thread_id
        {
            return Err(McpToolError::forbidden(
                "Blind context-policy Worker threads do not accept cross-thread queue operations.",
            ));
        }

        match action.trim() {
            "list" => {
                self.ensure_thread_in_project(&thread_id)?;
                let (runs, items) = {
                    let db = self
                        .orchestrator
                        .db()
                        .lock()
                        .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                    let conn = db.connection();
                    let runs = ProjectionStore::list_runs(conn, &thread_id)
                        .map_err(|e| McpToolError::internal(e.to_string()))?;
                    let items = ProjectionStore::list_turn_items(conn, &thread_id)
                        .map_err(|e| McpToolError::internal(e.to_string()))?;
                    (runs, items)
                };
                let texts = queued_run_texts(&items);
                let mut queued: Vec<_> = runs
                    .into_iter()
                    .filter(|r| r.status == RunStatus::Queued)
                    .collect();
                queued.sort_by_key(|r| (r.queue_order.unwrap_or(i64::MAX), r.ordinal));
                let entries: Vec<Value> = queued
                    .into_iter()
                    .map(|run| {
                        let raw_text = texts.get(&run.id).map(String::as_str).unwrap_or_default();
                        let (text, truncated) = truncate_chars(raw_text, 500);
                        json!({
                            "runId": run.id,
                            "ordinal": run.ordinal,
                            "queueOrder": run.queue_order,
                            "status": run.status,
                            "text": text,
                            "truncated": truncated,
                            "requestedAt": run.requested_at,
                        })
                    })
                    .collect();
                Ok(json!({
                    "threadId": thread_id,
                    "items": entries,
                }))
            }
            "read" => {
                self.ensure_thread_in_project(&thread_id)?;
                let run_id = RunId::new(required_str(args, &["runId", "run_id", "queuedRunId", "queued_run_id"])?);
                let (run, items) = {
                    let db = self
                        .orchestrator
                        .db()
                        .lock()
                        .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                    let conn = db.connection();
                    let run = ProjectionStore::get_run(conn, &run_id)
                        .map_err(|e| McpToolError::internal(e.to_string()))?;
                    let items = ProjectionStore::list_turn_items(conn, &thread_id)
                        .map_err(|e| McpToolError::internal(e.to_string()))?;
                    (run, items)
                };
                let run = run
                    .filter(|r| r.thread_id == thread_id && r.status == RunStatus::Queued)
                    .ok_or_else(|| {
                        McpToolError::not_found(format!(
                            "Queued run `{run_id}` not found on thread `{thread_id}`."
                        ))
                    })?;
                let texts = queued_run_texts(&items);
                let raw_text = texts.get(&run.id).map(String::as_str).unwrap_or_default();
                let (text, truncated) = truncate_chars(raw_text, MAX_QUEUE_READ_CHARS);
                Ok(json!({
                    "threadId": thread_id,
                    "runId": run.id,
                    "ordinal": run.ordinal,
                    "queueOrder": run.queue_order,
                    "status": run.status,
                    "text": text,
                    "truncated": truncated,
                    "requestedAt": run.requested_at,
                }))
            }
            "edit" => {
                self.ensure_thread_accessible(&thread_id)?;
                let run_id = RunId::new(required_str(args, &["runId", "run_id", "queuedRunId", "queued_run_id"])?);
                let text = required_str(args, &["text"])?;
                let receipt = self
                    .orchestrator
                    .dispatch(OrchestrationCommand::RunEditQueued {
                        command_id: CommandId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                        text,
                        attachments: None,
                        model_selection: None,
                    })
                    .await
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if receipt.status != CommandReceiptStatus::Accepted {
                    return Err(McpToolError::new(
                        "queue_edit_rejected",
                        receipt.error.unwrap_or_else(|| "runEditQueued rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "action": "edit",
                    "threadId": thread_id,
                    "runId": run_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            "cancel" => {
                self.ensure_thread_accessible(&thread_id)?;
                let run_id = RunId::new(required_str(args, &["runId", "run_id", "queuedRunId", "queued_run_id"])?);
                let receipt = self
                    .orchestrator
                    .dispatch(OrchestrationCommand::RunCancelQueued {
                        command_id: CommandId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                    })
                    .await
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if receipt.status != CommandReceiptStatus::Accepted {
                    return Err(McpToolError::new(
                        "queue_cancel_rejected",
                        receipt.error.unwrap_or_else(|| "runCancelQueued rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "action": "cancel",
                    "threadId": thread_id,
                    "runId": run_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            "reorder" => {
                self.ensure_thread_accessible(&thread_id)?;
                let raw_ids = arg_value(args, &["orderedRunIds", "ordered_run_ids", "runIds", "run_ids"])
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        McpToolError::invalid("Missing required array argument `orderedRunIds`.")
                    })?;
                let mut run_ids = Vec::with_capacity(raw_ids.len());
                for item in raw_ids {
                    let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                        return Err(McpToolError::invalid(
                            "Every entry in `orderedRunIds` must be a non-empty string.",
                        ));
                    };
                    run_ids.push(RunId::new(s));
                }
                let receipt = self
                    .orchestrator
                    .dispatch(OrchestrationCommand::RunReorderQueued {
                        command_id: CommandId::generate(),
                        thread_id: thread_id.clone(),
                        run_ids: run_ids.clone(),
                    })
                    .await
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if receipt.status != CommandReceiptStatus::Accepted {
                    return Err(McpToolError::new(
                        "queue_reorder_rejected",
                        receipt.error.unwrap_or_else(|| "runReorderQueued rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "action": "reorder",
                    "threadId": thread_id,
                    "orderedRunIds": run_ids,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            "promote_to_steer" => {
                self.ensure_thread_accessible(&thread_id)?;
                let run_id = RunId::new(required_str(args, &["runId", "run_id", "queuedRunId", "queued_run_id"])?);
                let receipt = self
                    .orchestrator
                    .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
                        command_id: CommandId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                    })
                    .await
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if receipt.status != CommandReceiptStatus::Accepted {
                    return Err(McpToolError::new(
                        "queue_promote_rejected",
                        receipt.error.unwrap_or_else(|| "runPromoteQueuedToSteer rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "action": "promote_to_steer",
                    "threadId": thread_id,
                    "runId": run_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            other => Err(McpToolError::invalid(format!(
                "Invalid action `{other}`; expected list, read, edit, cancel, reorder, or promote_to_steer."
            ))),
        }
    }

    pub(super) fn cgear_thread_search(&self, args: &Value) -> Result<Value, McpToolError> {
        let query = required_str(args, &["query"])?;
        let requested_project = optional_str(args, &["projectId", "project_id"])?;
        let limit = optional_u64(args, &["limit"])?
            .map(|n| n as usize)
            .unwrap_or(20);
        let parent = self.parent_thread()?;
        let result = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let caller_topic =
                ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            let (project_filter, scan_limit): (Option<String>, usize) =
                if let Some(ref topic) = caller_topic {
                    if let Some(other) = requested_project {
                        let pid = other.trim();
                        if !topic.projects.iter().any(|b| b.project_id.as_str() == pid) {
                            return Err(McpToolError::forbidden(
                                "Project is not bound to this Topic.",
                            ));
                        }
                        (Some(pid.to_owned()), limit)
                    } else {
                        // Search across projects so a Topic Lead's own `project_id IS NULL`
                        // thread and its bound-project Workers remain discoverable; visibility
                        // filtering below restricts results strictly to this Topic.
                        (None, limit.saturating_mul(4).clamp(50, 200))
                    }
                } else {
                    let project_id = parent
                        .project_id
                        .as_ref()
                        .ok_or_else(|| {
                            McpToolError::invalid(
                                "Topic has no bound project. Bind a project first.",
                            )
                        })?
                        .to_string();
                    if let Some(other) = requested_project
                        && other.trim() != project_id
                    {
                        return Err(McpToolError::forbidden(
                            "Thread search is restricted to the current project.",
                        ));
                    }
                    (Some(project_id), limit)
                };
            let mut res = ProjectionStore::search_threads(
                conn,
                &query,
                project_filter.as_deref(),
                scan_limit,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?;
            let mut visible_hits = Vec::with_capacity(res.hits.len().min(limit));
            for hit in res.hits {
                if visible_hits.len() >= limit {
                    break;
                }
                let Some(target) = ProjectionStore::get_thread_shell(conn, &hit.thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                else {
                    continue;
                };
                if self.is_thread_visible_to_caller(conn, &parent, &target)? {
                    visible_hits.push(hit);
                }
            }
            res.hits = visible_hits;
            res
        };
        serde_json::to_value(&result).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn cgear_thread_update(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let title = optional_str(args, &["title"])?;
        let pinned = optional_bool(args, &["pinned"])?;
        let archived = optional_bool(args, &["archived"])?;
        if title.is_none() && pinned.is_none() && archived.is_none() {
            return Err(McpToolError::invalid(
                "Supply at least one of `title`, `pinned`, or `archived`.",
            ));
        }
        if self.ensure_topic_lead_child_scope(&thread_id)?.is_none() {
            self.ensure_thread_accessible(&thread_id)?;
        }
        let mut command_ids = Vec::new();
        let mut last_status = CommandReceiptStatus::Accepted;

        if title.is_some() || pinned.is_some() {
            let receipt = self
                .orchestrator
                .dispatch(OrchestrationCommand::ThreadUpdate {
                    command_id: CommandId::generate(),
                    thread_id: thread_id.clone(),
                    title,
                    pinned,
                    model_selection: None,
                    runtime_mode: None,
                    interaction_mode: None,
                })
                .await
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            if receipt.status != CommandReceiptStatus::Accepted {
                return Err(McpToolError::new(
                    "thread_update_rejected",
                    receipt.error.unwrap_or_else(|| "threadUpdate rejected".to_owned()),
                ));
            }
            last_status = receipt.status;
            command_ids.push(receipt.command_id);
        }

        if let Some(should_archive) = archived {
            let cmd = if should_archive {
                OrchestrationCommand::ThreadArchive {
                    command_id: CommandId::generate(),
                    thread_id: thread_id.clone(),
                }
            } else {
                OrchestrationCommand::ThreadUnarchive {
                    command_id: CommandId::generate(),
                    thread_id: thread_id.clone(),
                }
            };
            let receipt = self
                .orchestrator
                .dispatch(cmd)
                .await
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            if receipt.status != CommandReceiptStatus::Accepted {
                return Err(McpToolError::new(
                    "thread_archive_rejected",
                    receipt.error.unwrap_or_else(|| "thread archive/unarchive rejected".to_owned()),
                ));
            }
            last_status = receipt.status;
            command_ids.push(receipt.command_id);
        }

        let thread = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        Ok(json!({
            "threadId": thread_id,
            "commandIds": command_ids,
            "status": last_status,
            "thread": thread,
        }))
    }

    pub(super) async fn cgear_thread_configure(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let raw_model = arg_value(args, &["modelSelection", "model_selection"]);
        let raw_runtime_mode = optional_str(args, &["runtimeMode", "runtime_mode"])?;
        let raw_interaction_mode = optional_str(args, &["interactionMode", "interaction_mode"])?;

        if raw_model.is_none() && raw_runtime_mode.is_none() && raw_interaction_mode.is_none() {
            let thread = self.ensure_thread_in_project(&thread_id)?;
            return Ok(json!({
                "threadId": thread.id,
                "modelSelection": thread.model_selection,
                "runtimeMode": thread.runtime_mode,
                "interactionMode": thread.interaction_mode,
            }));
        }

        self.ensure_thread_accessible(&thread_id)?;

        let model_selection = if let Some(value) = raw_model {
            let parsed: ModelSelection = serde_json::from_value(value.clone()).map_err(|err| {
                McpToolError::invalid(format!("Invalid `modelSelection`: {err}"))
            })?;
            if parsed.model.trim().is_empty() {
                return Err(McpToolError::invalid(
                    "`modelSelection.model` must not be empty.",
                ));
            }
            if !self
                .registry
                .list_descriptors()
                .await
                .iter()
                .any(|d| d.enabled && d.instance_id == parsed.instance_id)
            {
                return Err(McpToolError::invalid(format!(
                    "Provider instance `{}` is not registered or is disabled.",
                    parsed.instance_id
                )));
            }
            Some(parsed)
        } else {
            None
        };

        let runtime_mode = match raw_runtime_mode {
            Some(raw) => {
                let mode = parse_runtime_mode_arg(&raw)?;
                if mode.is_above(self.scope.effective_runtime_mode) {
                    return Err(McpToolError::forbidden(format!(
                        "Requested runtimeMode `{}` exceeds this session's ceiling `{}`.",
                        runtime_mode_to_str(mode),
                        runtime_mode_to_str(self.scope.effective_runtime_mode)
                    )));
                }
                Some(mode)
            }
            None => None,
        };

        let interaction_mode = match raw_interaction_mode {
            Some(raw) => Some(parse_interaction_mode_arg(&raw)?),
            None => None,
        };

        let receipt = self
            .orchestrator
            .dispatch(OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                title: None,
                pinned: None,
                model_selection,
                runtime_mode,
                interaction_mode,
            })
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        if receipt.status != CommandReceiptStatus::Accepted {
            return Err(McpToolError::new(
                "thread_configure_rejected",
                receipt.error.unwrap_or_else(|| "threadUpdate rejected".to_owned()),
            ));
        }

        let updated = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
        Ok(json!({
            "threadId": updated.id,
            "commandId": receipt.command_id,
            "status": receipt.status,
            "modelSelection": updated.model_selection,
            "runtimeMode": updated.runtime_mode,
            "interactionMode": updated.interaction_mode,
        }))
    }

    pub(super) async fn cgear_thread_fork(&self, args: &Value) -> Result<Value, McpToolError> {
        let source_thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let up_to_run_id =
            optional_str(args, &["upToRunId", "up_to_run_id", "sourceRunId", "source_run_id"])?
                .map(RunId::new);
        let title = optional_str(args, &["title"])?;
        let workspace_mode = match optional_str(args, &["workspaceMode", "workspace_mode"])? {
            Some(raw) => match raw.trim() {
                "shared" => Some(WorkspaceMode::Shared),
                "worktree" => Some(WorkspaceMode::Worktree),
                other => {
                    return Err(McpToolError::invalid(format!(
                        "Invalid workspaceMode `{other}`; expected `shared` or `worktree`."
                    )));
                }
            },
            None => None,
        };

        self.ensure_thread_accessible(&source_thread_id)?;

        let forked = self
            .orchestrator
            .fork_thread(source_thread_id.clone(), up_to_run_id, title, workspace_mode)
            .await
            .map_err(|e| McpToolError::new("thread_fork_rejected", e.to_string()))?;
        Ok(json!({
            "sourceThreadId": source_thread_id,
            "threadId": forked.thread_id,
            "thread": forked.thread,
        }))
    }

    pub(super) async fn cgear_thread_transfer(&self, args: &Value) -> Result<Value, McpToolError> {
        let action = required_str(args, &["action"])?;
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let source_run_id =
            optional_str(args, &["sourceRunId", "source_run_id", "upToRunId", "up_to_run_id"])?
                .map(RunId::new);
        let title = optional_str(args, &["title"])?;
        let summary = optional_str(args, &["summary"])?;

        self.ensure_thread_accessible(&thread_id)?;

        match action.trim() {
            "fork" => {
                let new_thread_id = ThreadId::generate();
                let receipt = self
                    .orchestrator
                    .dispatch(OrchestrationCommand::ThreadFork {
                        command_id: CommandId::generate(),
                        source_thread_id: thread_id.clone(),
                        new_thread_id: new_thread_id.clone(),
                        up_to_run_id: source_run_id,
                        title,
                        workspace_mode: None,
                        workspace_backend: None,
                        side_chat: false,
                    })
                    .await
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if receipt.status != CommandReceiptStatus::Accepted {
                    return Err(McpToolError::new(
                        "thread_fork_rejected",
                        receipt.error.unwrap_or_else(|| "threadFork rejected".to_owned()),
                    ));
                }
                let forked = self
                    .orchestrator
                    .get_thread_shell(&new_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                Ok(json!({
                    "action": "fork",
                    "sourceThreadId": thread_id,
                    "targetThreadId": new_thread_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                    "thread": forked,
                }))
            }
            "merge_back" => {
                let receipt = self
                    .orchestrator
                    .dispatch(OrchestrationCommand::ThreadMergeFork {
                        command_id: CommandId::generate(),
                        fork_thread_id: thread_id.clone(),
                        target_thread_id: None,
                        summary,
                        source_run_id,
                        source_item_id: None,
                    })
                    .await
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if receipt.status != CommandReceiptStatus::Accepted {
                    return Err(McpToolError::new(
                        "thread_merge_rejected",
                        receipt.error.unwrap_or_else(|| "threadMergeFork rejected".to_owned()),
                    ));
                }
                let fork = self
                    .orchestrator
                    .get_thread_shell(&thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                let target_thread_id = fork
                    .as_ref()
                    .and_then(|t| t.lineage.parent_thread_id.clone());
                Ok(json!({
                    "action": "merge_back",
                    "forkThreadId": thread_id,
                    "targetThreadId": target_thread_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                    "thread": fork,
                }))
            }
            other => Err(McpToolError::invalid(format!(
                "Invalid action `{other}`; expected `fork` or `merge_back`."
            ))),
        }
    }

    pub(super) async fn cgear_thread_handoff(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let target_env = required_str(
            args,
            &[
                "targetEnvironmentId",
                "target_environment_id",
                "environmentId",
                "environment_id",
                "linkId",
                "link_id",
            ],
        )?;
        let requested_project = optional_str(args, &["targetProjectId", "target_project_id"])?
            .map(ProjectId::new);
        let mode = match optional_str(args, &["mode"])? {
            Some(raw) => parse_handoff_mode_arg(&raw)?,
            None => ThreadHandoffMode::ConversationOnly,
        };
        let continuation_prompt =
            optional_str(args, &["continuationPrompt", "continuation_prompt"])?
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());

        let local_thread = self.ensure_thread_in_project(&thread_id)?;
        self.ensure_thread_accessible(&thread_id)?;
        let (local_project_title, local_env_id) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let title = ProjectionStore::resolve_effective_project(db.connection(), &local_thread)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .map(|p| p.title);
            let env_id = ProjectionStore::get_or_init_environment_meta(
                db.connection(),
                &self.orchestrator.config().display_name,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .environment_id;
            (title, env_id)
        };

        let (link, peer_token) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            find_active_peer_by_id_or_env(&db, &target_env)
                .map_err(|e| McpToolError::not_found(e.to_string()))?
        };

        let target_project_id = match requested_project {
            Some(pid) => pid,
            None => {
                let remote_projects: Vec<ProjectShell> =
                    match peer_get_projects(&self.http_client, &link.peer_base_url, &peer_token)
                        .await
                    {
                        Ok(projects) => {
                            let _ = crate::peer::record_peer_health(
                                self.orchestrator.db(),
                                &link.id,
                                true,
                                None,
                            );
                            projects
                        }
                        Err(e) => {
                            crate::peer::record_peer_call_error(
                                self.orchestrator.db(),
                                &link.id,
                                &e,
                            );
                            return Err(McpToolError::new("peer_unreachable", e.to_string()));
                        }
                    };
                let matched = local_project_title
                    .as_deref()
                    .and_then(|title| {
                        remote_projects
                            .iter()
                            .find(|p| p.title.eq_ignore_ascii_case(title))
                    })
                    .or_else(|| remote_projects.first())
                    .ok_or_else(|| {
                        McpToolError::not_found("Remote peer has no projects available for handoff.")
                    })?;
                matched.id.clone()
            }
        };

        let json_handoff = crate::handoff::execute_handoff_transfer(
            &self.orchestrator,
            &self.http_client,
            &self.workspace_gates,
            self.pty_manager.as_deref(),
            thread_id.clone(),
            &link.id,
            target_project_id.clone(),
            mode,
            self.scope.effective_runtime_mode,
            None,
        )
        .await
        .map_err(|err| McpToolError::new("handoff_failed", format!("{err:?}")))?;

        let handoff = json_handoff.0;
        let mut response = json!({
            "handoff": handoff,
            "threadId": thread_id,
            "targetEnvironmentId": link.peer_environment_id,
            "targetProjectId": target_project_id,
        });

        if let Some(prompt) = continuation_prompt {
            let run_id = RunId::generate();
            let cmd = OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                text: prompt,
                created_by: Actor::Agent,
                creation_source: CreationSource::Server,
                sender_thread_id: Some(self.scope.parent_thread_id.clone()),
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            };
            let forward = PeerForwardHeaders {
                mode_limit: narrow_runtime_mode(
                    self.scope.effective_runtime_mode,
                    link.max_runtime_mode,
                ),
                source_env: local_env_id.to_string(),
                peer_link_id: link.id.to_string(),
            };
            match peer_dispatch_command(
                &self.http_client,
                &link.peer_base_url,
                &peer_token,
                &cmd,
                Some(&forward),
            )
            .await
            {
                Ok(_) => {
                    let _ = crate::peer::record_peer_health(
                        self.orchestrator.db(),
                        &link.id,
                        true,
                        None,
                    );
                    if let Some(obj) = response.as_object_mut() {
                        obj.insert("continuationDispatched".to_owned(), json!(true));
                        obj.insert("continuationRunId".to_owned(), json!(run_id));
                    }
                }
                Err(err) => {
                    crate::peer::record_peer_call_error(self.orchestrator.db(), &link.id, &err);
                    if let Some(obj) = response.as_object_mut() {
                        obj.insert("continuationDispatched".to_owned(), json!(false));
                        obj.insert("continuationError".to_owned(), json!(err.to_string()));
                    }
                }
            }
        }

        Ok(response)
    }

    pub(super) fn cgear_environment_links(&self) -> Result<Value, McpToolError> {
        let links = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            PeerStore::list_peer_links(db.connection(), false)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        Ok(json!({ "links": links }))
    }

    pub(super) async fn cgear_thread_force_stop(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let run_id = optional_str(args, &["runId", "run_id"])?.map(RunId::new);
        self.ensure_thread_accessible(&thread_id)?;
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::ThreadForceStop {
                    command_id: CommandId::generate(),
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "force stop rejected".to_owned()),
            ));
        }
        Ok(json!({
            "threadId": thread_id,
            "runId": run_id,
            "commandId": receipt.command_id,
            "status": receipt.status,
        }))
    }

    pub(super) async fn cgear_thread_wait(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let requested_run_id = optional_str(args, &["runId", "run_id"])?.map(RunId::new);
        let timeout_ms = optional_u64(args, &["timeoutMs", "timeout_ms"])?
            .unwrap_or(DEFAULT_WAIT_TIMEOUT_MS)
            .min(MAX_WAIT_TIMEOUT_MS);
        self.ensure_thread_in_project(&thread_id)?;

        // Subscribe before reading state so run completion events cannot slip past between check and wait.
        let mut sub = self
            .orchestrator
            .subscribe_thread(&thread_id, None)
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        let (settled, snapshot) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            snapshot_thread_wait_state(db.connection(), &thread_id, requested_run_id.as_ref(), false)?
        };
        if settled || timeout_ms == 0 {
            let mut out = snapshot;
            if !settled {
                out["timedOut"] = json!(true);
            }
            return Ok(out);
        }

        let Some(ref mut subscription) = sub else {
            return Ok(snapshot);
        };
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
        loop {
            match tokio::time::timeout_at(deadline, subscription.recv()).await {
                Ok(Some(
                    ThreadStreamMessage::RunUpdated { .. }
                    | ThreadStreamMessage::Snapshot { .. }
                    | ThreadStreamMessage::ThreadUpdated { .. },
                )) => {
                    let (now_settled, out) = {
                        let db = self
                            .orchestrator
                            .db()
                            .lock()
                            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                        snapshot_thread_wait_state(
                            db.connection(),
                            &thread_id,
                            requested_run_id.as_ref(),
                            false,
                        )?
                    };
                    if now_settled {
                        return Ok(out);
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) => {
                    let db = self
                        .orchestrator
                        .db()
                        .lock()
                        .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                    let (_, out) = snapshot_thread_wait_state(
                        db.connection(),
                        &thread_id,
                        requested_run_id.as_ref(),
                        false,
                    )?;
                    return Ok(out);
                }
                Err(_) => {
                    let db = self
                        .orchestrator
                        .db()
                        .lock()
                        .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                    let (now_settled, out) = snapshot_thread_wait_state(
                        db.connection(),
                        &thread_id,
                        requested_run_id.as_ref(),
                        true,
                    )?;
                    let mut final_out = out;
                    if now_settled {
                        final_out["timedOut"] = json!(false);
                    }
                    return Ok(final_out);
                }
            }
        }
    }

    pub(super) async fn cgear_background_wait(&self, args: &Value) -> Result<Value, McpToolError> {
        let raw_ids = arg_value(args, &["taskIds", "task_ids"])
            .and_then(Value::as_array)
            .ok_or_else(|| McpToolError::invalid("Missing required array argument `taskIds`."))?;
        if raw_ids.is_empty() || raw_ids.len() > MAX_BACKGROUND_WAIT_TASKS {
            return Err(McpToolError::invalid(format!(
                "`taskIds` must contain between 1 and {MAX_BACKGROUND_WAIT_TASKS} items."
            )));
        }
        let mut task_ids = Vec::with_capacity(raw_ids.len());
        for item in raw_ids {
            let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return Err(McpToolError::invalid(
                    "Every entry in `taskIds` must be a non-empty string.",
                ));
            };
            let id = DelegatedTaskId::new(s);
            if !task_ids.contains(&id) {
                task_ids.push(id);
            }
        }
        let timeout_ms = optional_u64(args, &["timeoutMs", "timeout_ms"])?
            .unwrap_or(DEFAULT_WAIT_TIMEOUT_MS)
            .min(MAX_WAIT_TIMEOUT_MS);

        // Subscribe to the parent thread before inspecting tasks so DelegatedTaskUpdated events cannot race past.
        let mut sub = self
            .orchestrator
            .subscribe_thread(&self.scope.parent_thread_id, None)
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        let (done, initial_tasks) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            snapshot_background_tasks(db.connection(), &self.scope.parent_thread_id, &task_ids)?
        };
        if done || timeout_ms == 0 {
            return Ok(json!({
                "tasks": initial_tasks,
                "timedOut": !done,
            }));
        }

        let Some(ref mut subscription) = sub else {
            return Ok(json!({
                "tasks": initial_tasks,
                "timedOut": false,
            }));
        };
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
        loop {
            match tokio::time::timeout_at(deadline, subscription.recv()).await {
                Ok(Some(
                    ThreadStreamMessage::DelegatedTaskUpdated { .. }
                    | ThreadStreamMessage::Snapshot { .. },
                )) => {
                    let (now_done, tasks) = {
                        let db = self
                            .orchestrator
                            .db()
                            .lock()
                            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                        snapshot_background_tasks(
                            db.connection(),
                            &self.scope.parent_thread_id,
                            &task_ids,
                        )?
                    };
                    if now_done {
                        return Ok(json!({
                            "tasks": tasks,
                            "timedOut": false,
                        }));
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) => {
                    let db = self
                        .orchestrator
                        .db()
                        .lock()
                        .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                    let (_, tasks) = snapshot_background_tasks(
                        db.connection(),
                        &self.scope.parent_thread_id,
                        &task_ids,
                    )?;
                    return Ok(json!({
                        "tasks": tasks,
                        "timedOut": false,
                    }));
                }
                Err(_) => {
                    let db = self
                        .orchestrator
                        .db()
                        .lock()
                        .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                    let (now_done, tasks) = snapshot_background_tasks(
                        db.connection(),
                        &self.scope.parent_thread_id,
                        &task_ids,
                    )?;
                    return Ok(json!({
                        "tasks": tasks,
                        "timedOut": !now_done,
                    }));
                }
            }
        }
    }
}

fn snapshot_thread_wait_state(
    conn: &rusqlite::Connection,
    thread_id: &ThreadId,
    requested_run_id: Option<&RunId>,
    timed_out: bool,
) -> Result<(bool, Value), McpToolError> {
    let target_run = match requested_run_id {
        Some(rid) => {
            let run = ProjectionStore::get_run(conn, rid)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .filter(|r| &r.thread_id == thread_id)
                .ok_or_else(|| {
                    McpToolError::not_found(format!(
                        "Run `{rid}` not found on thread `{thread_id}`."
                    ))
                })?;
            Some(run)
        }
        None => ProjectionStore::list_runs(conn, thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .into_iter()
            .last(),
    };

    let Some(run) = target_run else {
        return Ok((
            true,
            json!({
                "threadId": thread_id,
                "runId": Value::Null,
                "status": "idle",
                "settled": true,
                "timedOut": false,
                "summary": Value::Null,
            }),
        ));
    };

    let settled = run.status.is_terminal();
    let summary = if settled {
        let items = ProjectionStore::list_turn_items(conn, thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        items
            .iter()
            .rev()
            .find_map(|item| match item {
                TurnItem::AssistantMessage {
                    run_id: Some(rid),
                    text,
                    ..
                } if rid == &run.id && !text.trim().is_empty() => Some(text.clone()),
                _ => None,
            })
            .or_else(|| run.error.clone())
    } else {
        None
    };

    Ok((
        settled,
        json!({
            "threadId": thread_id,
            "runId": run.id,
            "status": run.status,
            "settled": settled,
            "timedOut": timed_out && !settled,
            "summary": summary,
        }),
    ))
}

fn snapshot_background_tasks(
    conn: &rusqlite::Connection,
    parent_thread_id: &ThreadId,
    task_ids: &[DelegatedTaskId],
) -> Result<(bool, Vec<Value>), McpToolError> {
    let mut out = Vec::with_capacity(task_ids.len());
    let mut any_terminal = false;
    let mut any_found = false;

    for task_id in task_ids {
        if let Some(task) = ProjectionStore::get_delegated_task(conn, task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .filter(|t| &t.parent_thread_id == parent_thread_id)
        {
            any_found = true;
            if task.status.is_terminal() {
                any_terminal = true;
            }
            let mut entry = json!({
                "taskId": task.task_id,
                "status": task.status,
            });
            if let Some(summary) = task.summary {
                entry["summary"] = json!(summary);
            }
            out.push(entry);
            continue;
        }
        if let Some(remote) = PeerStore::get_remote_delegation(conn, task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .filter(|r| &r.parent_thread_id == parent_thread_id)
        {
            any_found = true;
            if remote.status.is_terminal() {
                any_terminal = true;
            }
            let mut entry = json!({
                "taskId": remote.task_id,
                "status": remote.status,
            });
            if let Some(summary) = remote.summary {
                entry["summary"] = json!(summary);
            }
            out.push(entry);
            continue;
        }
        out.push(json!({
            "taskId": task_id,
            "status": "not_found",
            "notFound": true,
        }));
    }

    Ok((!any_found || any_terminal, out))
}
