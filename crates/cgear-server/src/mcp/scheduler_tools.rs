use super::*;
use cgear_contracts::ScheduledThreadStrategy;

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "schedule_task",
            "description": "Create or update a scheduled task for the current project/thread. Pass `scheduledTaskId` to update only the supplied fields (`enabled: false` pauses). Supports cron schedules or one-shot RFC 3339 times and `threadStrategy` (`reuse` or `new_thread`).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scheduledTaskId": { "type": "string", "description": "Optional existing scheduled task ID to update in place." },
                    "taskId": { "type": "string", "description": "Alias for scheduledTaskId." },
                    "prompt": { "type": "string", "description": "The prompt to send when the task fires (required when creating)." },
                    "name": { "type": "string", "description": "Optional task display name." },
                    "title": { "type": "string", "description": "Alias for name." },
                    "cronExpression": { "type": ["string", "null"], "description": "5-field cron expression (minute hour dom month dow), or null to clear on update." },
                    "cron": { "type": ["string", "null"], "description": "Alias for cronExpression." },
                    "runAt": { "type": ["string", "null"], "description": "One-shot RFC 3339 run time, or null to clear on update." },
                    "projectId": { "type": "string" },
                    "threadId": { "type": ["string", "null"] },
                    "enabled": { "type": "boolean" },
                    "threadStrategy": { "type": "string", "enum": ["reuse", "new_thread"], "description": "Whether scheduled runs reuse the target thread or create a new thread." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Schedule a task",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "list_scheduled_tasks",
            "description": "List scheduled tasks in the current project. Omit `projectId` for this thread's project.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Optional project ID (must match the current project)." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List scheduled tasks",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "delete_scheduled_task",
            "description": "Delete a scheduled task by ID. To pause without deleting, call `schedule_task` with `enabled: false`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scheduledTaskId": { "type": "string", "description": "Scheduled task ID to delete." },
                    "taskId": { "type": "string", "description": "Alias for scheduledTaskId." }
                },
                "required": ["scheduledTaskId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Delete a scheduled task",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "run_scheduled_task_now",
            "description": "Immediately dispatch one scheduled task's prompt now. Returns the target threadId, runId, and updated task record.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "Scheduled task ID to run now." },
                    "scheduledTaskId": { "type": "string", "description": "Alias for taskId." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Run a scheduled task now",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
    ]
}

fn parse_thread_strategy(raw: &str) -> Result<ScheduledThreadStrategy, McpToolError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "reuse" => Ok(ScheduledThreadStrategy::Reuse),
        "new_thread" | "new-thread" | "newthread" => Ok(ScheduledThreadStrategy::NewThread),
        other => Err(McpToolError::invalid(format!(
            "Invalid threadStrategy `{other}`; expected `reuse` or `new_thread`."
        ))),
    }
}

fn parse_optional_nullable_str(
    args: &Value,
    names: &[&str],
) -> Result<Option<Option<String>>, McpToolError> {
    let Some(value) = arg_value(args, names) else {
        return Ok(None);
    };
    match value {
        Value::Null => Ok(Some(None)),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(Some(None))
            } else {
                Ok(Some(Some(trimmed.to_owned())))
            }
        }
        _ => Err(McpToolError::invalid(format!(
            "Argument `{}` must be a string or null.",
            names[0]
        ))),
    }
}

fn validate_cron_opt(cron: &Option<String>) -> Result<(), McpToolError> {
    if let Some(expr) = cron
        && !crate::scheduler::validate_cron(expr)
    {
        return Err(McpToolError::invalid(format!(
            "Invalid cronExpression `{expr}`; expected 5 fields (minute hour dom month dow)."
        )));
    }
    Ok(())
}

fn validate_run_at_opt(run_at: &Option<String>) -> Result<(), McpToolError> {
    if let Some(raw) = run_at {
        chrono::DateTime::parse_from_rfc3339(raw).map_err(|_| {
            McpToolError::invalid(format!(
                "Invalid runAt `{raw}`; expected RFC 3339 date-time."
            ))
        })?;
    }
    Ok(())
}

fn is_project_allowed(
    project_id: &Option<ProjectId>,
    parent: &ThreadShell,
    topic: Option<&cgear_contracts::TopicShell>,
) -> bool {
    if let Some(topic) = topic {
        match project_id {
            None => true,
            Some(pid) => topic.projects.iter().any(|b| &b.project_id == pid),
        }
    } else {
        project_id == &parent.project_id
    }
}

fn is_task_accessible_to_caller(
    task: &ScheduledTaskRecord,
    parent: &ThreadShell,
    topic: Option<&cgear_contracts::TopicShell>,
) -> bool {
    if let Some(topic) = topic {
        match task.project_id {
            None => task.thread_id.as_ref() == Some(&parent.id),
            Some(ref pid) => topic.projects.iter().any(|b| &b.project_id == pid),
        }
    } else {
        task.project_id == parent.project_id
    }
}

fn effective_scheduler_runtime_ceiling(
    conn: &rusqlite::Connection,
    scope: &McpRunScope,
    caller_topic: Option<&cgear_contracts::TopicShell>,
) -> Result<RuntimeMode, McpToolError> {
    let mut ceiling = scope.effective_runtime_mode;
    if let Some(grant_ceiling) = ProjectionStore::get_run(conn, &scope.parent_run_id)
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .and_then(|r| r.delegation_grant)
        .map(|g| g.runtime_ceiling)
    {
        ceiling = narrow_runtime_mode(ceiling, grant_ceiling);
    }
    if let Some(topic) = caller_topic {
        ceiling = narrow_runtime_mode(ceiling, topic.worker_runtime_ceiling);
    }
    Ok(ceiling)
}

impl OrchestratorMcpService {
    pub(super) async fn schedule_task(&self, args: &Value) -> Result<Value, McpToolError> {
        let existing_id = optional_str(args, &["scheduledTaskId", "scheduled_task_id", "taskId", "task_id", "id"])?
            .map(|id| id.trim().to_owned())
            .filter(|id| !id.is_empty());

        let cron_patch = parse_optional_nullable_str(args, &["cronExpression", "cron_expression", "cron"])?;
        if let Some(ref cron) = cron_patch {
            validate_cron_opt(cron)?;
        }
        let run_at_patch = parse_optional_nullable_str(args, &["runAt", "run_at"])?;
        if let Some(ref run_at) = run_at_patch {
            validate_run_at_opt(run_at)?;
        }
        let strategy_patch = optional_str(args, &["threadStrategy", "thread_strategy"])?
            .map(|s| parse_thread_strategy(&s))
            .transpose()?;
        let enabled_patch = optional_bool(args, &["enabled"])?;
        let prompt_patch = optional_str(args, &["prompt"])?;
        let name_patch = optional_str(args, &["name", "title"])?
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty());
        let requested_thread_patch = parse_optional_nullable_str(args, &["threadId", "thread_id"])?;
        let requested_project = optional_str(args, &["projectId", "project_id"])?;
        let now = IsoDateTime::now();

        let record = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let current_thread =
                ProjectionStore::get_thread_shell(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .ok_or_else(|| {
                        McpToolError::not_found(format!(
                            "Thread {} not found.",
                            self.scope.parent_thread_id
                        ))
                    })?;

            let caller_topic =
                ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            let effective_project_id =
                ProjectionStore::resolve_effective_project_id(conn, &current_thread)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            let effective_ceiling =
                effective_scheduler_runtime_ceiling(conn, &self.scope, caller_topic.as_ref())?;
            let settings = SettingsStore::get_server_settings(conn)
                .map_err(|e| McpToolError::internal(e.to_string()))?;

            if let Some(task_id) = existing_id {
                let mut existing = SettingsStore::get_scheduled_task(conn, &task_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .ok_or_else(|| {
                        McpToolError::not_found(format!("Scheduled task `{task_id}` not found."))
                    })?;
                if !is_task_accessible_to_caller(&existing, &current_thread, caller_topic.as_ref()) {
                    return Err(McpToolError::forbidden(
                        "Scheduled task belongs to a different project.",
                    ));
                }
                if let Some(raw_project) = requested_project
                    && Some(ProjectId::new(raw_project.trim())) != existing.project_id
                {
                    return Err(McpToolError::forbidden(
                        "Cannot move a scheduled task to a different project.",
                    ));
                }
                if let Some(ref tid) = existing.thread_id
                    && let Some(target) = ProjectionStore::get_thread_shell(conn, tid)
                        .map_err(|e| McpToolError::internal(e.to_string()))?
                    && !self.is_thread_visible_to_caller(conn, &current_thread, &target)?
                {
                    return Err(McpToolError::forbidden(
                        "Scheduled task target thread is not accessible to this caller.",
                    ));
                }
                if let Some(prompt) = prompt_patch {
                    if prompt.trim().is_empty() {
                        return Err(McpToolError::invalid("Argument `prompt` must not be empty."));
                    }
                    existing.prompt = prompt;
                }
                if let Some(name) = name_patch {
                    existing.name = name;
                }
                if let Some(enabled) = enabled_patch {
                    existing.enabled = enabled;
                }
                if let Some(strategy) = strategy_patch {
                    existing.thread_strategy = strategy;
                }
                if existing.thread_strategy == ScheduledThreadStrategy::NewThread
                    && existing.project_id.is_none()
                {
                    return Err(McpToolError::invalid(
                        "Cannot create a `new_thread` scheduled task on a Topic with no bound project. Bind a project first or use `reuse`.",
                    ));
                }
                if existing.thread_strategy == ScheduledThreadStrategy::NewThread {
                    if let Some(mode) = existing.runtime_mode {
                        if mode.is_above(effective_ceiling) {
                            return Err(McpToolError::forbidden(
                                "Scheduled task runtime mode is above this session's ceiling.",
                            ));
                        }
                    } else {
                        existing.runtime_mode = Some(narrow_runtime_mode(
                            settings.default_runtime_mode,
                            effective_ceiling,
                        ));
                    }
                }
                if let Some(thread_patch) = requested_thread_patch {
                    existing.thread_id = match thread_patch {
                        None => None,
                        Some(raw_tid) => {
                            let tid = ThreadId::new(raw_tid);
                            let target = ProjectionStore::get_thread_shell(conn, &tid)
                                .map_err(|e| McpToolError::internal(e.to_string()))?
                                .ok_or_else(|| {
                                    McpToolError::not_found(format!("Thread {tid} not found."))
                                })?;
                            if !self.is_thread_visible_to_caller(conn, &current_thread, &target)? {
                                return Err(McpToolError::forbidden(
                                    "Scheduled task target thread is not accessible to this caller.",
                                ));
                            }
                            if tid != self.scope.parent_thread_id
                                && target
                                    .runtime_mode
                                    .is_above(self.scope.effective_runtime_mode)
                            {
                                return Err(McpToolError::forbidden(
                                    "Target thread runtime mode is above this session's ceiling.",
                                ));
                            }
                            Some(tid)
                        }
                    };
                }
                let mut schedule_changed = false;
                if let Some(cron) = cron_patch {
                    existing.cron_expression = cron;
                    schedule_changed = true;
                }
                if let Some(run_at) = run_at_patch {
                    existing.run_at = run_at.map(IsoDateTime::new);
                    schedule_changed = true;
                }
                if schedule_changed || enabled_patch.is_some() {
                    existing.next_run_at = if existing.enabled {
                        existing.run_at.clone().or_else(|| {
                            existing
                                .cron_expression
                                .as_deref()
                                .and_then(|expr| crate::scheduler::next_cron_time(expr, &now))
                        })
                    } else {
                        None
                    };
                }
                existing.updated_at = now;
                SettingsStore::upsert_scheduled_task(conn, &existing)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                existing
            } else {
                let prompt = prompt_patch
                    .filter(|p| !p.trim().is_empty())
                    .ok_or_else(|| {
                        McpToolError::invalid("Missing required argument `prompt`.")
                    })?;
                let name = name_patch.unwrap_or_else(|| derive_title(&prompt));
                let cron = cron_patch.flatten();
                let run_at = run_at_patch.flatten();
                let enabled = enabled_patch.unwrap_or(true);
                let thread_strategy = strategy_patch.unwrap_or(ScheduledThreadStrategy::Reuse);

                let (project_id, thread_id) = match requested_thread_patch {
                    Some(Some(raw_thread)) => {
                        let tid = ThreadId::new(raw_thread);
                        let target = ProjectionStore::get_thread_shell(conn, &tid)
                            .map_err(|e| McpToolError::internal(e.to_string()))?
                            .ok_or_else(|| {
                                McpToolError::not_found(format!("Thread {tid} not found."))
                            })?;
                        if !self.is_thread_visible_to_caller(conn, &current_thread, &target)? {
                            return Err(McpToolError::forbidden(
                                "Scheduled task target thread is not accessible to this caller.",
                            ));
                        }
                        if tid != self.scope.parent_thread_id
                            && target
                                .runtime_mode
                                .is_above(self.scope.effective_runtime_mode)
                        {
                            return Err(McpToolError::forbidden(
                                "Target thread runtime mode is above this session's ceiling.",
                            ));
                        }
                        let project_id = match requested_project {
                            Some(raw) => Some(ProjectId::new(raw.trim())),
                            None => target.project_id.clone(),
                        };
                        if project_id != target.project_id {
                            return Err(McpToolError::invalid(format!(
                                "Thread {tid} does not belong to project {project_id:?}."
                            )));
                        }
                        (project_id, Some(tid))
                    }
                    Some(None) => {
                        let project_id = match requested_project {
                            Some(raw) => Some(ProjectId::new(raw.trim())),
                            None => effective_project_id.clone(),
                        };
                        if !is_project_allowed(&project_id, &current_thread, caller_topic.as_ref())
                        {
                            return Err(McpToolError::forbidden(
                                "Scheduled task creation is restricted to the current project.",
                            ));
                        }
                        (project_id, None)
                    }
                    None => {
                        let tid = if thread_strategy == ScheduledThreadStrategy::NewThread {
                            None
                        } else {
                            Some(self.scope.parent_thread_id.clone())
                        };
                        let project_id = match requested_project {
                            Some(raw) => Some(ProjectId::new(raw.trim())),
                            None if caller_topic.is_some()
                                && thread_strategy == ScheduledThreadStrategy::Reuse =>
                            {
                                // Keep Lead self-reuse tasks unbound to a single project so
                                // unbinding a repo never strands the Lead's own reminder.
                                None
                            }
                            None => effective_project_id.clone(),
                        };
                        if !is_project_allowed(&project_id, &current_thread, caller_topic.as_ref())
                        {
                            return Err(McpToolError::forbidden(
                                "Scheduled task creation is restricted to the current project.",
                            ));
                        }
                        (project_id, tid)
                    }
                };

                if thread_strategy == ScheduledThreadStrategy::NewThread && project_id.is_none() {
                    return Err(McpToolError::invalid(
                        "Cannot create a `new_thread` scheduled task on a Topic with no bound project. Bind a project first or use `reuse`.",
                    ));
                }
                if let Some(ref pid) = project_id {
                    let project_exists = ProjectionStore::get_project_shell(conn, pid)
                        .map_err(|e| McpToolError::internal(e.to_string()))?
                        .is_some();
                    if !project_exists {
                        return Err(McpToolError::not_found(format!(
                            "Project {pid} not found."
                        )));
                    }
                }
                let run_at_iso = run_at.map(IsoDateTime::new);
                let next_run_at = if enabled {
                    run_at_iso.clone().or_else(|| {
                        cron.as_deref()
                            .and_then(|expr| crate::scheduler::next_cron_time(expr, &now))
                    })
                } else {
                    None
                };
                let runtime_mode = if thread_strategy == ScheduledThreadStrategy::NewThread {
                    Some(narrow_runtime_mode(
                        settings.default_runtime_mode,
                        effective_ceiling,
                    ))
                } else {
                    None
                };
                let record = ScheduledTaskRecord {
                    id: format!("sched_{}", uuid::Uuid::new_v4()),
                    project_id,
                    thread_id,
                    name,
                    cron_expression: cron,
                    run_at: run_at_iso,
                    prompt,
                    enabled,
                    thread_strategy,
                    model_selection: None,
                    runtime_mode,
                    workspace_mode: None,
                    last_run_at: None,
                    next_run_at,
                    last_error: None,
                    created_at: now.clone(),
                    updated_at: now,
                };
                SettingsStore::upsert_scheduled_task(conn, &record)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                record
            }
        };

        serde_json::to_value(&record).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) fn list_scheduled_tasks(&self, args: &Value) -> Result<Value, McpToolError> {
        let parent = self.parent_thread()?;
        let requested_project = optional_str(args, &["projectId", "project_id"])?
            .map(|p| ProjectId::new(p.trim()));
        let (effective_project_id, tasks): (Option<ProjectId>, Vec<ScheduledTaskRecord>) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let caller_topic =
                ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            let effective_project_id =
                ProjectionStore::resolve_effective_project_id(conn, &parent)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            if let Some(ref pid) = requested_project
                && !is_project_allowed(&Some(pid.clone()), &parent, caller_topic.as_ref())
            {
                return Err(McpToolError::forbidden(
                    "Scheduled task list is restricted to the current project.",
                ));
            }
            let mut visible = Vec::new();
            for task in SettingsStore::list_scheduled_tasks(conn)
                .map_err(|e| McpToolError::internal(e.to_string()))?
            {
                if let Some(ref pid) = requested_project {
                    if task.project_id.as_ref() != Some(pid) {
                        continue;
                    }
                } else if !is_task_accessible_to_caller(&task, &parent, caller_topic.as_ref()) {
                    continue;
                }
                if let Some(ref tid) = task.thread_id
                    && let Some(target) = ProjectionStore::get_thread_shell(conn, tid)
                        .map_err(|e| McpToolError::internal(e.to_string()))?
                    && !self.is_thread_visible_to_caller(conn, &parent, &target)?
                {
                    continue;
                }
                visible.push(task);
            }
            (requested_project.or(effective_project_id), visible)
        };
        Ok(json!({
            "projectId": effective_project_id,
            "tasks": tasks,
        }))
    }

    pub(super) fn delete_scheduled_task(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = required_str(args, &["scheduledTaskId", "scheduled_task_id", "taskId", "task_id", "id"])?;
        let parent = self.parent_thread()?;
        let deleted = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let caller_topic =
                ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            let existing = SettingsStore::get_scheduled_task(conn, &task_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!("Scheduled task `{task_id}` not found."))
                })?;
            if !is_task_accessible_to_caller(&existing, &parent, caller_topic.as_ref()) {
                return Err(McpToolError::forbidden(
                    "Scheduled task belongs to a different project.",
                ));
            }
            if let Some(ref tid) = existing.thread_id
                && let Some(target) = ProjectionStore::get_thread_shell(conn, tid)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                && !self.is_thread_visible_to_caller(conn, &parent, &target)?
            {
                return Err(McpToolError::forbidden(
                    "Scheduled task target thread is not accessible to this caller.",
                ));
            }
            SettingsStore::delete_scheduled_task(conn, &task_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        Ok(json!({
            "deleted": deleted,
            "scheduledTaskId": task_id,
            "id": task_id,
        }))
    }

    pub(super) async fn run_scheduled_task_now(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = required_str(args, &["taskId", "task_id", "scheduledTaskId", "scheduled_task_id", "id"])?;
        let parent = self.parent_thread()?;
        {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let caller_topic =
                ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            let existing = SettingsStore::get_scheduled_task(conn, &task_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!("Scheduled task `{task_id}` not found."))
                })?;
            if !is_task_accessible_to_caller(&existing, &parent, caller_topic.as_ref()) {
                return Err(McpToolError::forbidden(
                    "Scheduled task belongs to a different project.",
                ));
            }
            if let Some(ref tid) = existing.thread_id
                && let Some(target) = ProjectionStore::get_thread_shell(conn, tid)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                && !self.is_thread_visible_to_caller(conn, &parent, &target)?
            {
                return Err(McpToolError::forbidden(
                    "Scheduled task target thread is not accessible to this caller.",
                ));
            }
            let effective_ceiling =
                effective_scheduler_runtime_ceiling(conn, &self.scope, caller_topic.as_ref())?;
            if let Some(mode) = existing.runtime_mode {
                if mode.is_above(effective_ceiling) {
                    return Err(McpToolError::forbidden(
                        "Scheduled task runtime mode is above this session's ceiling.",
                    ));
                }
            } else if existing.thread_strategy == ScheduledThreadStrategy::NewThread {
                let settings = SettingsStore::get_server_settings(conn)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if settings.default_runtime_mode.is_above(effective_ceiling) {
                    return Err(McpToolError::forbidden(
                        "Scheduled task runtime mode is above this session's ceiling.",
                    ));
                }
            }
            if let Some(ref tid) = existing.thread_id
                && tid != &self.scope.parent_thread_id
                && let Some(target) = ProjectionStore::get_thread_shell(conn, tid)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                && target
                    .runtime_mode
                    .is_above(effective_ceiling)
            {
                return Err(McpToolError::forbidden(
                    "Scheduled task target thread runtime mode is above this session's ceiling.",
                ));
            }
        }
        let outcome = crate::scheduler::run_scheduled_task_now(&self.orchestrator, &task_id)
            .await
            .map_err(|err| match err {
                crate::scheduler::SchedulerError::TaskNotFound(_)
                | crate::scheduler::SchedulerError::ProjectNotFound(_) => {
                    McpToolError::not_found(err.to_string())
                }
                _ => McpToolError::new("scheduler_error", err.to_string()),
            })?;
        Ok(json!({
            "taskId": outcome.task.id,
            "scheduledTaskId": outcome.task.id,
            "threadId": outcome.thread_id,
            "runId": outcome.run_id,
            "task": outcome.task,
        }))
    }
}
