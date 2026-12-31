use std::fmt;
use std::time::Duration;

use chrono::{DateTime, Datelike, SecondsFormat, Timelike, Utc};
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderInstanceId, RunId, ScheduledTaskRecord,
    ScheduledThreadStrategy, ThreadId, WorkspaceMode,
};
use cgear_core::{Orchestrator, ProjectionStore, SettingsStore};
use tokio::sync::watch;
use tokio::task::JoinHandle;

const SCHEDULER_TICK: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub struct ScheduledRunOutcome {
    pub task: ScheduledTaskRecord,
    pub thread_id: ThreadId,
    pub run_id: RunId,
}

#[derive(Debug)]
pub enum SchedulerError {
    TaskNotFound(String),
    ProjectNotFound(ProjectId),
    DispatchRejected(String),
    Storage(String),
}

impl fmt::Display for SchedulerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TaskNotFound(id) => write!(f, "scheduled task {id} not found"),
            Self::ProjectNotFound(id) => write!(f, "project {id} not found"),
            Self::DispatchRejected(message) => write!(f, "scheduled task dispatch rejected: {message}"),
            Self::Storage(message) => write!(f, "scheduler storage error: {message}"),
        }
    }
}

impl std::error::Error for SchedulerError {}

impl From<anyhow::Error> for SchedulerError {
    fn from(err: anyhow::Error) -> Self {
        Self::Storage(err.to_string())
    }
}

#[derive(Debug, Clone)]
struct CronSpec {
    minute: Vec<bool>,
    hour: Vec<bool>,
    dom: Vec<bool>,
    month: Vec<bool>,
    dow: Vec<bool>,
}

fn parse_cron_field(field: &str, min: u32, max: u32) -> Option<Vec<bool>> {
    let mut allowed = vec![false; (max + 1) as usize];
    for raw_part in field.split(',') {
        let part = raw_part.trim();
        if part.is_empty() {
            return None;
        }
        let (range_part, step) = match part.split_once('/') {
            Some((range, raw_step)) => {
                let step: u32 = raw_step.parse().ok()?;
                if step == 0 {
                    return None;
                }
                (range, step)
            }
            None => (part, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((raw_start, raw_end)) = range_part.split_once('-') {
            let start: u32 = raw_start.parse().ok()?;
            let end: u32 = raw_end.parse().ok()?;
            if start > end || start < min || end > max {
                return None;
            }
            (start, end)
        } else {
            let value: u32 = range_part.parse().ok()?;
            if value < min || value > max {
                return None;
            }
            if part.contains('/') {
                (value, max)
            } else {
                (value, value)
            }
        };
        let mut value = start;
        while value <= end {
            allowed[value as usize] = true;
            match value.checked_add(step) {
                Some(next) => value = next,
                None => break,
            }
        }
    }
    if allowed.iter().any(|allowed| *allowed) {
        Some(allowed)
    } else {
        None
    }
}

fn parse_cron_spec(expression: &str) -> Option<CronSpec> {
    let parts: Vec<&str> = expression.split_whitespace().collect();
    if parts.len() != 5 {
        return None;
    }
    Some(CronSpec {
        minute: parse_cron_field(parts[0], 0, 59)?,
        hour: parse_cron_field(parts[1], 0, 23)?,
        dom: parse_cron_field(parts[2], 1, 31)?,
        month: parse_cron_field(parts[3], 1, 12)?,
        dow: parse_cron_field(parts[4], 0, 7)?,
    })
}

pub fn validate_cron(expression: &str) -> bool {
    parse_cron_spec(expression).is_some()
}

fn cron_matches(spec: &CronSpec, dt: DateTime<Utc>) -> bool {
    let minute = dt.minute() as usize;
    let hour = dt.hour() as usize;
    let dom = dt.day() as usize;
    let month = dt.month() as usize;
    let dow = dt.weekday().num_days_from_sunday() as usize;
    spec.minute.get(minute).copied().unwrap_or(false)
        && spec.hour.get(hour).copied().unwrap_or(false)
        && spec.dom.get(dom).copied().unwrap_or(false)
        && spec.month.get(month).copied().unwrap_or(false)
        && (spec.dow.get(dow).copied().unwrap_or(false)
            || (dow == 0 && spec.dow.get(7).copied().unwrap_or(false)))
}

/// Computes the next UTC minute matching a 5-field cron expression strictly after `after`.
pub fn next_cron_time(
    expression: &str,
    after: impl AsRef<str>,
) -> Option<IsoDateTime> {
    let spec = parse_cron_spec(expression)?;
    let after_dt = DateTime::parse_from_rfc3339(after.as_ref())
        .ok()?
        .with_timezone(&Utc);
    let base = after_dt.with_second(0)?.with_nanosecond(0)?;
    let mut candidate = base + chrono::Duration::minutes(1);
    let limit = candidate + chrono::Duration::days(366 * 5);
    while candidate <= limit {
        if cron_matches(&spec, candidate) {
            return Some(IsoDateTime::new(
                candidate.to_rfc3339_opts(SecondsFormat::Millis, true),
            ));
        }
        candidate += chrono::Duration::minutes(1);
    }
    None
}

fn iso_due(at: &IsoDateTime, now: &IsoDateTime) -> bool {
    match (
        DateTime::parse_from_rfc3339(at.as_str()),
        DateTime::parse_from_rfc3339(now.as_str()),
    ) {
        (Ok(a), Ok(n)) => a <= n,
        _ => at.as_str() <= now.as_str(),
    }
}

fn advance_schedule(
    task: &ScheduledTaskRecord,
    now: &IsoDateTime,
    scheduled: bool,
) -> Option<IsoDateTime> {
    if let Some(run_at) = &task.run_at {
        if scheduled {
            return None;
        }
        if iso_due(run_at, now) {
            return None;
        }
        return Some(run_at.clone());
    }
    task.cron_expression
        .as_deref()
        .map(str::trim)
        .filter(|expr| !expr.is_empty())
        .and_then(|expr| next_cron_time(expr, now))
}

fn save_task(orch: &Orchestrator, task: &ScheduledTaskRecord) -> Result<(), SchedulerError> {
    let db = orch
        .db()
        .lock()
        .map_err(|_| SchedulerError::Storage("database mutex poisoned".to_owned()))?;
    SettingsStore::upsert_scheduled_task(db.connection(), task).map_err(SchedulerError::from)
}

fn record_failure(
    orch: &Orchestrator,
    task: &mut ScheduledTaskRecord,
    now: &IsoDateTime,
    scheduled: bool,
    message: &str,
) -> Result<(), SchedulerError> {
    task.last_run_at = Some(now.clone());
    task.last_error = Some(message.to_owned());
    task.updated_at = now.clone();
    task.next_run_at = advance_schedule(task, now, scheduled);
    if scheduled && task.run_at.is_some() {
        task.enabled = false;
    }
    save_task(orch, task)
}

async fn ensure_target_thread(
    orch: &Orchestrator,
    task: &ScheduledTaskRecord,
) -> Result<ThreadId, SchedulerError> {
    if task.thread_strategy == ScheduledThreadStrategy::Reuse
        && let Some(thread_id) = &task.thread_id
    {
        let existing = {
            let db = orch
                .db()
                .lock()
                .map_err(|_| SchedulerError::Storage("database mutex poisoned".to_owned()))?;
            ProjectionStore::get_thread_shell(db.connection(), thread_id)?
        };
        if existing.is_some() {
            return Ok(thread_id.clone());
        }
    }

    let Some(task_project_id) = task.project_id.clone() else {
        return Err(SchedulerError::ProjectNotFound(ProjectId::new("<unbound>")));
    };
    let (project, settings, topic_ceiling) = {
        let db = orch
            .db()
            .lock()
            .map_err(|_| SchedulerError::Storage("database mutex poisoned".to_owned()))?;
        let conn = db.connection();
        let project = ProjectionStore::get_project_shell(conn, &task_project_id)?
            .ok_or_else(|| SchedulerError::ProjectNotFound(task_project_id.clone()))?;
        let settings = SettingsStore::get_server_settings(conn)?;
        let topic_ceiling = match task.thread_id {
            Some(ref tid) => {
                if let Some(topic) = ProjectionStore::get_topic_by_lead_thread_id(conn, tid)? {
                    Some(topic.worker_runtime_ceiling)
                } else if let Some(shell) = ProjectionStore::get_thread_shell(conn, tid)?
                    && let Some(ref parent_id) = shell.lineage.parent_thread_id
                {
                    ProjectionStore::get_topic_by_lead_thread_id(conn, parent_id)?
                        .map(|topic| topic.worker_runtime_ceiling)
                } else {
                    None
                }
            }
            None => None,
        };
        (project, settings, topic_ceiling)
    };

    let model_selection = task
        .model_selection
        .clone()
        .or(project.default_model_selection)
        .unwrap_or_else(|| ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "inherit".to_owned(),
            options: Vec::new(),
        });
    let base_runtime_mode = task.runtime_mode.unwrap_or(settings.default_runtime_mode);
    let runtime_mode = match topic_ceiling {
        Some(ceiling) => cgear_contracts::narrow_runtime_mode(base_runtime_mode, ceiling),
        None => base_runtime_mode,
    };
    let effective_workspace_mode = task
        .workspace_mode
        .unwrap_or(settings.default_workspace_mode);
    let thread_id = ThreadId::generate();
    let workspace_mode = match effective_workspace_mode {
        WorkspaceMode::Shared => None,
        WorkspaceMode::Worktree => Some(WorkspaceMode::Worktree),
    };
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(task_project_id),
            title: task.name.clone(),
            model_selection,
            runtime_mode,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::Agent,
            creation_source: CreationSource::Server,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode,
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .map_err(|err| SchedulerError::Storage(err.to_string()))?;
    if receipt.status != CommandReceiptStatus::Accepted {
        return Err(SchedulerError::DispatchRejected(
            receipt
                .error
                .unwrap_or_else(|| "threadCreate rejected".to_owned()),
        ));
    }
    Ok(thread_id)
}

async fn execute_task(
    orch: &Orchestrator,
    task_id: &str,
    scheduled: bool,
) -> Result<ScheduledRunOutcome, SchedulerError> {
    let mut task = {
        let db = orch
            .db()
            .lock()
            .map_err(|_| SchedulerError::Storage("database mutex poisoned".to_owned()))?;
        SettingsStore::get_scheduled_task(db.connection(), task_id)?
    }
    .ok_or_else(|| SchedulerError::TaskNotFound(task_id.to_owned()))?;

    let now = IsoDateTime::now();
    let thread_id = match ensure_target_thread(orch, &task).await {
        Ok(thread_id) => thread_id,
        Err(err) => {
            let _ = record_failure(orch, &mut task, &now, scheduled, &err.to_string());
            return Err(err);
        }
    };
    if task.thread_strategy == ScheduledThreadStrategy::Reuse {
        task.thread_id = Some(thread_id.clone());
    }

    let run_id = RunId::generate();
    let receipt = match orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: task.prompt.clone(),
            created_by: Actor::Agent,
            creation_source: CreationSource::Server,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: true,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
    {
        Ok(receipt) => receipt,
        Err(err) => {
            let error = SchedulerError::Storage(err.to_string());
            let _ = record_failure(orch, &mut task, &now, scheduled, &error.to_string());
            return Err(error);
        }
    };
    if receipt.status != CommandReceiptStatus::Accepted {
        let error = SchedulerError::DispatchRejected(
            receipt
                .error
                .unwrap_or_else(|| "runSendMessage rejected".to_owned()),
        );
        record_failure(orch, &mut task, &now, scheduled, &error.to_string())?;
        return Err(error);
    }

    task.last_run_at = Some(now.clone());
    task.last_error = None;
    task.updated_at = now.clone();
    task.next_run_at = advance_schedule(&task, &now, scheduled);
    if scheduled && task.run_at.is_some() {
        task.enabled = false;
    }
    save_task(orch, &task)?;

    Ok(ScheduledRunOutcome {
        task,
        thread_id,
        run_id,
    })
}

/// Immediately dispatches one scheduled task's prompt now.
pub async fn run_scheduled_task_now(
    orch: &Orchestrator,
    task_id: &str,
) -> Result<ScheduledRunOutcome, SchedulerError> {
    execute_task(orch, task_id, false).await
}

/// Runs one scheduler pass over all enabled due tasks and returns how many fired.
pub async fn tick_scheduler(orch: &Orchestrator) -> Result<usize, SchedulerError> {
    let now = IsoDateTime::now();
    let mut tasks = {
        let db = orch
            .db()
            .lock()
            .map_err(|_| SchedulerError::Storage("database mutex poisoned".to_owned()))?;
        SettingsStore::list_scheduled_tasks(db.connection())?
    };

    let mut fired = 0usize;
    for task in tasks.drain(..) {
        if !task.enabled {
            continue;
        }
        // Materialize a missing `next_run_at` for cron-only tasks inserted directly.
        if task.next_run_at.is_none() && task.run_at.is_none() {
            if let Some(cron) = task.cron_expression.as_deref() {
                if let Some(next) = next_cron_time(cron, &now) {
                    let mut updated = task;
                    updated.next_run_at = Some(next);
                    updated.updated_at = now.clone();
                    let _ = save_task(orch, &updated);
                }
            }
            continue;
        }
        let due = task
            .next_run_at
            .as_ref()
            .is_some_and(|at| iso_due(at, &now))
            || (task.next_run_at.is_none()
                && task.cron_expression.is_none()
                && task.run_at.as_ref().is_some_and(|at| iso_due(at, &now)));
        if !due {
            continue;
        }
        fired += 1;
        if let Err(err) = execute_task(orch, &task.id, true).await {
            tracing::warn!(task_id = %task.id, error = %err, "scheduled task run failed");
        }
    }
    if let Err(err) = orch.maybe_idle_compact().await {
        tracing::warn!(error = %err, "idle auto-compaction pass failed");
    }
    Ok(fired)
}

/// Background scheduler loop ticking every 30 seconds until shut down.
pub struct TaskScheduler {
    shutdown_tx: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

impl TaskScheduler {
    pub fn start(orchestrator: Orchestrator) -> Self {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(async move {
            let _ = tick_scheduler(&orchestrator).await;
            let mut interval = tokio::time::interval(SCHEDULER_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            interval.tick().await;
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        let _ = tick_scheduler(&orchestrator).await;
                    }
                }
            }
        });
        Self {
            shutdown_tx,
            handle,
        }
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.handle.await;
    }

    pub fn abort(&self) {
        self.handle.abort();
    }
}
