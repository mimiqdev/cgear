//! Embedded `/mcp` HTTP JSON-RPC 2.0 server and per-run MCP credential registry.
//!
//! Each provider run receives a dedicated loopback bearer credential via the
//! `McpSessionFactory` hook in `mmq-core`. The Pi extension calls `/mcp` with
//! that credential to discover and invoke the eight MVP orchestration tools.

use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::Mutex;

use anyhow::{Context, Result};
use async_trait::async_trait;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use mmq_contracts::{
    Actor, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedTaskWorkState,
    InteractionMode, ModelSelection, OrchestrationCommand, ProviderOptionSelection,
    ProviderOptionValue, RunId, RuntimeMode, ThreadId, ThreadShell, ThreadStatus,
    narrow_runtime_mode,
};
use mmq_core::projection::ProjectionStore;
use mmq_core::{
    CreateDelegatedTaskInput, McpEnvInjection, McpSessionFactory, Orchestrator, ProviderRegistry,
};
use mmq_provider_pi::{
    MMQ_MCP_BEARER_TOKEN_ENV, MMQ_MCP_URL_ENV, MMQ_RUNTIME_MODE_ENV, PI_THINKING_LEVELS,
    is_pi_thinking_level, runtime_mode_env_value,
};
use serde_json::{Value, json};

use crate::auth::{random_hex, runtime_mode_from_str, runtime_mode_to_str, sha256_hex};
use crate::http_ws::{AppState, extract_bearer_token};

pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2024-11-05"];

pub const TOOL_NAMES: &[&str] = &[
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    "task_cancel",
    "t3_thread_list",
    "t3_thread_read",
    "t3_thread_send",
    "t3_thread_interrupt",
];

/// Builds the loopback endpoint injected into provider sessions.
pub fn mcp_endpoint(addr: SocketAddr) -> String {
    let host = if addr.ip().is_unspecified() {
        "127.0.0.1".to_owned()
    } else if addr.is_ipv6() {
        format!("[{}]", addr.ip())
    } else {
        addr.ip().to_string()
    };
    format!("http://{host}:{}/mcp", addr.port())
}

/// Scope attached to a thread's persistent MCP credential, updated per active run.
#[derive(Debug, Clone)]
pub struct McpRunScope {
    pub parent_thread_id: ThreadId,
    pub parent_run_id: RunId,
    pub effective_runtime_mode: RuntimeMode,
    pub active: bool,
}

#[derive(Default)]
struct McpRegistryState {
    /// Keyed by SHA-256 hex of bearer token.
    sessions: HashMap<String, McpRunScope>,
    /// Persistent bearer token per thread so a reused Pi process keeps working across turns.
    thread_tokens: HashMap<ThreadId, String>,
}

#[derive(Clone)]
pub struct McpSessionRegistry {
    orchestrator: Orchestrator,
    endpoint: String,
    state: std::sync::Arc<Mutex<McpRegistryState>>,
}

impl McpSessionRegistry {
    pub fn new(orchestrator: Orchestrator, endpoint: impl Into<String>) -> Self {
        Self {
            orchestrator,
            endpoint: endpoint.into(),
            state: std::sync::Arc::new(Mutex::new(McpRegistryState::default())),
        }
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn resolve(&self, token: &str) -> Option<McpRunScope> {
        let token = token.trim();
        if token.is_empty() {
            return None;
        }
        let key = sha256_hex(token);
        let state = self.state.lock().expect("mcp sessions mutex poisoned");
        state.sessions.get(&key).filter(|s| s.active).cloned()
    }

    pub fn active_count(&self) -> usize {
        self.state
            .lock()
            .expect("mcp sessions mutex poisoned")
            .sessions
            .values()
            .filter(|s| s.active)
            .count()
    }

    pub fn revoke_run_token(&self, run_id: &RunId) {
        let mut state = self.state.lock().expect("mcp sessions mutex poisoned");
        for scope in state.sessions.values_mut() {
            if &scope.parent_run_id == run_id {
                scope.active = false;
            }
        }
    }

    pub fn revoke_thread(&self, thread_id: &ThreadId) {
        let mut state = self.state.lock().expect("mcp sessions mutex poisoned");
        if let Some(token) = state.thread_tokens.remove(thread_id) {
            state.sessions.remove(&sha256_hex(&token));
        }
        state
            .sessions
            .retain(|_, scope| &scope.parent_thread_id != thread_id);
    }
}

#[async_trait]
impl McpSessionFactory for McpSessionRegistry {
    async fn prepare_run(&self, _thread_id: &ThreadId, run_id: &RunId) -> Result<McpEnvInjection> {
        let run = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .expect("database mutex poisoned");
            ProjectionStore::get_run(db.connection(), run_id)?
                .with_context(|| format!("run {run_id} not found while issuing MCP credential"))?
        };

        let token = {
            let mut state = self.state.lock().expect("mcp sessions mutex poisoned");
            let token = state
                .thread_tokens
                .entry(run.thread_id.clone())
                .or_insert_with(|| random_hex(32))
                .clone();
            let key = sha256_hex(&token);
            state.sessions.insert(
                key,
                McpRunScope {
                    parent_thread_id: run.thread_id.clone(),
                    parent_run_id: run.id.clone(),
                    effective_runtime_mode: run.runtime_mode,
                    active: true,
                },
            );
            token
        };

        let mut env = BTreeMap::new();
        env.insert(MMQ_MCP_URL_ENV.to_owned(), self.endpoint.clone());
        env.insert(MMQ_MCP_BEARER_TOKEN_ENV.to_owned(), token);
        env.insert(
            MMQ_RUNTIME_MODE_ENV.to_owned(),
            runtime_mode_env_value(run.runtime_mode).to_owned(),
        );
        Ok(McpEnvInjection { env })
    }

    async fn revoke_run(&self, run_id: &RunId) {
        self.revoke_run_token(run_id);
    }
}

#[derive(Debug, Clone)]
pub struct McpToolError {
    pub code: String,
    pub message: String,
}

impl McpToolError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    fn forbidden(message: impl Into<String>) -> Self {
        Self::new("forbidden", message)
    }

    fn internal(message: impl Into<String>) -> Self {
        Self::new("internal_error", message)
    }
}

pub struct OrchestratorMcpService {
    orchestrator: Orchestrator,
    registry: ProviderRegistry,
    scope: McpRunScope,
}

impl OrchestratorMcpService {
    pub fn new(orchestrator: Orchestrator, registry: ProviderRegistry, scope: McpRunScope) -> Self {
        Self {
            orchestrator,
            registry,
            scope,
        }
    }

    pub async fn call_tool(&self, name: &str, args: &Value) -> Result<Value, McpToolError> {
        match name {
            "orchestrator_capabilities" => self.capabilities_tool().await,
            "delegate_task" => self.delegate_task(args).await,
            "task_status" => self.task_status(args).await,
            "task_cancel" => self.task_cancel(args).await,
            "t3_thread_list" => self.thread_list(args),
            "t3_thread_read" => self.thread_read(args),
            "t3_thread_send" => self.thread_send(args).await,
            "t3_thread_interrupt" => self.thread_interrupt(args).await,
            other => Err(McpToolError::new(
                "unknown_tool",
                format!("Unknown tool: {other}"),
            )),
        }
    }

    async fn delegate_task(&self, args: &Value) -> Result<Value, McpToolError> {
        let task = required_str(args, &["task"])?;
        let title = optional_str(args, &["title"])?
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| derive_title(&task));
        let role = optional_str(args, &["role"])?;
        let client_request_id = optional_str(
            args,
            &[
                "clientRequestId",
                "requestId",
                "client_request_id",
                "request_id",
            ],
        )?;

        let requested_mode = match optional_str(args, &["runtimeMode", "runtime_mode"])? {
            Some(raw) => parse_runtime_mode_arg(&raw)?,
            None => self.scope.effective_runtime_mode,
        };
        let effective_mode = narrow_runtime_mode(self.scope.effective_runtime_mode, requested_mode);
        let interaction_mode = match optional_str(args, &["interactionMode", "interaction_mode"])? {
            Some(raw) => parse_interaction_mode_arg(&raw)?,
            None => InteractionMode::Default,
        };

        let _parent_thread = self
            .orchestrator
            .get_thread_shell(&self.scope.parent_thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!(
                    "Parent thread {} not found.",
                    self.scope.parent_thread_id
                ))
            })?;

        let parent_run_exists = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_run(db.connection(), &self.scope.parent_run_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .is_some()
        };
        if !parent_run_exists {
            return Err(McpToolError::not_found(format!(
                "Parent run {} not found.",
                self.scope.parent_run_id
            )));
        }

        let model_selection = self.resolve_model_selection(args).await?;
        let input = CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: self.scope.parent_thread_id.clone(),
            parent_run_id: self.scope.parent_run_id.clone(),
            title,
            task,
            role,
            model_selection,
            runtime_mode: effective_mode,
            interaction_mode,
            client_request_id,
        };
        let (task_record, receipt) = self
            .orchestrator
            .create_delegated_task(input)
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "delegated task was rejected".to_owned()),
            ));
        }
        serde_json::to_value(&task_record).map_err(|e| McpToolError::internal(e.to_string()))
    }

    async fn task_status(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = DelegatedTaskId::new(required_str(args, &["taskId", "task_id"])?);
        let mut task = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!("Delegated task {task_id} not found."))
            })?;
        if task.parent_thread_id != self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Delegated task belongs to a different parent thread.",
            ));
        }
        if task.status.is_terminal() && task.work_state == DelegatedTaskWorkState::ResultAvailable {
            if let Some(updated) = self
                .orchestrator
                .mark_delegated_task_delivered(&task_id)
                .await
                .map_err(|e| McpToolError::internal(e.to_string()))?
            {
                task = updated;
            }
        }
        serde_json::to_value(&task).map_err(|e| McpToolError::internal(e.to_string()))
    }

    async fn task_cancel(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = DelegatedTaskId::new(required_str(args, &["taskId", "task_id"])?);
        let reason = optional_str(args, &["reason"])?;
        let task = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!("Delegated task {task_id} not found."))
            })?;
        if task.parent_thread_id != self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Delegated task belongs to a different parent thread.",
            ));
        }
        if task.status.is_terminal() {
            return task_json_with(&task, json!({ "cancelled": false }));
        }
        let parent_thread_id = task.parent_thread_id.clone();
        let receipt = self
            .orchestrator
            .cancel_delegated_task(parent_thread_id, task_id.clone(), reason)
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "task cancel was rejected".to_owned()),
            ));
        }
        let updated = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .unwrap_or(task);
        task_json_with(
            &updated,
            json!({
                "cancelled": true,
                "commandId": receipt.command_id,
                "receiptStatus": receipt.status,
            }),
        )
    }

    fn parent_thread(&self) -> Result<ThreadShell, McpToolError> {
        self.orchestrator
            .get_thread_shell(&self.scope.parent_thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!(
                    "Parent thread {} not found.",
                    self.scope.parent_thread_id
                ))
            })
    }

    fn thread_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let include_archived = arg_value(args, &["includeArchived", "include_archived"])
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let requested_project = optional_str(args, &["projectId", "project_id"])?;
        let limit = optional_u64(args, &["limit"])?;
        let parent = self.parent_thread()?;
        let project_id = parent.project_id.to_string();
        if let Some(other) = requested_project
            && other != project_id
        {
            return Err(McpToolError::forbidden(
                "Thread list is restricted to the current project.",
            ));
        }
        let threads: Vec<ThreadShell> = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::list_threads(db.connection(), include_archived)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .into_iter()
                .filter(|thread| thread.project_id.as_str() == project_id.as_str())
                .collect()
        };
        let threads: Vec<ThreadShell> = match limit {
            Some(n) => threads.into_iter().take(n as usize).collect(),
            None => threads,
        };
        Ok(json!({
            "projectId": project_id,
            "threads": threads,
        }))
    }

    fn thread_read(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let limit = optional_u64(args, &["limit"])?;
        let parent = self.parent_thread()?;
        let mut detail = self
            .orchestrator
            .get_thread_detail(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
        if detail.thread.project_id != parent.project_id {
            return Err(McpToolError::forbidden(
                "Thread belongs to a different project.",
            ));
        }
        if let Some(n) = limit {
            let n = n as usize;
            if detail.items.len() > n {
                detail.items = detail.items.split_off(detail.items.len() - n);
            }
        }
        serde_json::to_value(&detail).map_err(|e| McpToolError::internal(e.to_string()))
    }

    async fn thread_send(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let text = required_str(args, &["text"])?;
        let mode = optional_str(args, &["mode"])?.unwrap_or_else(|| "auto".to_owned());
        self.ensure_thread_accessible(&thread_id)?;

        let target = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
        let active_run = target.active_run_id.clone().filter(|_| {
            matches!(
                target.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            )
        });
        let ceiling = self.scope.effective_runtime_mode;

        match mode.as_str() {
            "steer" if active_run.is_some() => {
                let target_run_id = active_run.expect("checked active run");
                let receipt = self
                    .orchestrator
                    .dispatch_with_ceiling(
                        OrchestrationCommand::RunSteer {
                            command_id: mmq_contracts::CommandId::generate(),
                            thread_id: thread_id.clone(),
                            target_run_id: target_run_id.clone(),
                            text,
                            created_by: Actor::Agent,
                            creation_source: CreationSource::Mcp,
                        },
                        ceiling,
                    )
                    .await
                    .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    return Err(McpToolError::new(
                        "orchestration_error",
                        receipt.error.unwrap_or_else(|| "steer rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "threadId": thread_id,
                    "mode": "steer",
                    "targetRunId": target_run_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            "restart" => {
                if let Some(active) = active_run {
                    let receipt = self
                        .orchestrator
                        .dispatch_with_ceiling(
                            OrchestrationCommand::RunInterrupt {
                                command_id: mmq_contracts::CommandId::generate(),
                                thread_id: thread_id.clone(),
                                run_id: Some(active),
                                reason: Some("Restarted by agent".to_owned()),
                            },
                            ceiling,
                        )
                        .await
                        .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
                    if receipt.status == CommandReceiptStatus::Rejected {
                        return Err(McpToolError::new(
                            "orchestration_error",
                            receipt
                                .error
                                .unwrap_or_else(|| "interrupt rejected".to_owned()),
                        ));
                    }
                }
                let run_id = RunId::generate();
                let receipt = self
                    .orchestrator
                    .dispatch_with_ceiling(
                        OrchestrationCommand::RunSendMessage {
                            command_id: mmq_contracts::CommandId::generate(),
                            thread_id: thread_id.clone(),
                            run_id: run_id.clone(),
                            text,
                            created_by: Actor::Agent,
                            creation_source: CreationSource::Mcp,
                            sender_thread_id: Some(self.scope.parent_thread_id.clone()),
                            model_selection: None,
                            queue_if_running: false,
                        },
                        ceiling,
                    )
                    .await
                    .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    return Err(McpToolError::new(
                        "orchestration_error",
                        receipt.error.unwrap_or_else(|| "send rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "threadId": thread_id,
                    "mode": "restart",
                    "runId": run_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            "auto" | "queue" | "steer" => {
                let run_id = RunId::generate();
                let queue_if_running = mode == "queue" || (mode == "auto" && active_run.is_some());
                let receipt = self
                    .orchestrator
                    .dispatch_with_ceiling(
                        OrchestrationCommand::RunSendMessage {
                            command_id: mmq_contracts::CommandId::generate(),
                            thread_id: thread_id.clone(),
                            run_id: run_id.clone(),
                            text,
                            created_by: Actor::Agent,
                            creation_source: CreationSource::Mcp,
                            sender_thread_id: Some(self.scope.parent_thread_id.clone()),
                            model_selection: None,
                            queue_if_running,
                        },
                        ceiling,
                    )
                    .await
                    .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    return Err(McpToolError::new(
                        "orchestration_error",
                        receipt.error.unwrap_or_else(|| "send rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "threadId": thread_id,
                    "mode": mode,
                    "runId": run_id,
                    "queued": queue_if_running && active_run.is_some(),
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            other => Err(McpToolError::invalid(format!(
                "Unknown send mode `{other}`; expected auto, queue, steer, or restart."
            ))),
        }
    }

    async fn thread_interrupt(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let run_id = optional_str(args, &["runId", "run_id"])?.map(RunId::new);
        let reason = optional_str(args, &["reason"])?;
        self.ensure_thread_accessible(&thread_id)?;
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::RunInterrupt {
                    command_id: mmq_contracts::CommandId::generate(),
                    thread_id: thread_id.clone(),
                    run_id,
                    reason,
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
                    .unwrap_or_else(|| "interrupt rejected".to_owned()),
            ));
        }
        Ok(json!({
            "threadId": thread_id,
            "commandId": receipt.command_id,
            "status": receipt.status,
        }))
    }

    fn ensure_thread_accessible(&self, thread_id: &ThreadId) -> Result<(), McpToolError> {
        let parent = self.parent_thread()?;
        let target = self
            .orchestrator
            .get_thread_shell(thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
        if target.project_id != parent.project_id {
            return Err(McpToolError::forbidden(
                "Thread belongs to a different project.",
            ));
        }
        if thread_id != &self.scope.parent_thread_id
            && target
                .runtime_mode
                .is_above(self.scope.effective_runtime_mode)
        {
            return Err(McpToolError::forbidden(
                "Target thread runtime mode is above this session's ceiling.",
            ));
        }
        Ok(())
    }

    async fn resolve_model_selection(&self, args: &Value) -> Result<ModelSelection, McpToolError> {
        let requested_model = optional_str(args, &["model"])?;
        let thinking = optional_str(args, &["thinking"])?;
        let descriptors = self.registry.list_descriptors().await;

        let provider = if let Some(ref model) = requested_model {
            descriptors
                .iter()
                .find(|p| p.enabled && p.models.iter().any(|m| m.id == *model))
                .or_else(|| descriptors.iter().find(|p| p.enabled))
        } else {
            descriptors
                .iter()
                .find(|p| p.enabled && !p.models.is_empty())
                .or_else(|| descriptors.iter().find(|p| p.enabled))
        };
        let Some(provider) = provider else {
            return Err(McpToolError::new(
                "provider_unavailable",
                "No enabled provider is registered.",
            ));
        };

        let model_id = match requested_model {
            Some(model) => {
                if provider.models.is_empty() || provider.models.iter().any(|info| info.id == model)
                {
                    model
                } else {
                    let available = provider
                        .models
                        .iter()
                        .map(|info| info.id.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(McpToolError::new(
                        "model_unavailable",
                        format!(
                            "Model `{model}` is not advertised by provider `{}`. Available: {available}",
                            provider.instance_id
                        ),
                    ));
                }
            }
            None => provider
                .models
                .iter()
                .find(|info| info.is_default == Some(true))
                .map(|info| info.id.clone())
                .or_else(|| provider.models.first().map(|info| info.id.clone()))
                .unwrap_or_else(|| "default".to_owned()),
        };

        let mut options = Vec::new();
        if let Some(level) = thinking {
            let model_info = provider.models.iter().find(|info| info.id == model_id);
            if let Some(thinking_opt) =
                model_info.and_then(|info| info.options.iter().find(|opt| opt.id == "thinking"))
            {
                let allowed: Vec<&str> = thinking_opt
                    .values
                    .iter()
                    .filter_map(|value| match value {
                        ProviderOptionValue::String(s) => Some(s.as_str()),
                        ProviderOptionValue::Bool(_) => None,
                    })
                    .collect();
                if !allowed.iter().any(|v| *v == level) {
                    return Err(McpToolError::invalid(format!(
                        "Invalid thinking level `{level}` for model `{model_id}`. Allowed: {}",
                        allowed.join(", ")
                    )));
                }
            } else if !is_pi_thinking_level(&level) {
                return Err(McpToolError::invalid(format!(
                    "Invalid thinking level `{level}`. Allowed: {}",
                    PI_THINKING_LEVELS.join(", ")
                )));
            }
            options.push(ProviderOptionSelection {
                id: "thinking".to_owned(),
                value: ProviderOptionValue::String(level),
            });
        }

        Ok(ModelSelection {
            instance_id: provider.instance_id.clone(),
            model: model_id,
            options,
        })
    }
}

// `orchestrator_capabilities` needs the async provider catalog; keep the trait object clean
// by having `call_tool` special-case it through `capabilities_full`.
impl OrchestratorMcpService {
    pub async fn capabilities_tool(&self) -> Result<Value, McpToolError> {
        let providers = self.registry.list_descriptors().await;
        let max_rank = self.scope.effective_runtime_mode.rank();
        let runtime_modes: Vec<&'static str> = [
            RuntimeMode::ApprovalRequired,
            RuntimeMode::AutoAcceptEdits,
            RuntimeMode::Auto,
            RuntimeMode::FullAccess,
        ]
        .into_iter()
        .filter(|mode| mode.rank() <= max_rank)
        .map(runtime_mode_to_str)
        .collect();
        Ok(json!({
            "parentThreadId": self.scope.parent_thread_id,
            "parentRunId": self.scope.parent_run_id,
            "maxRuntimeMode": runtime_mode_to_str(self.scope.effective_runtime_mode),
            "runtimeModes": runtime_modes,
            "thinkingLevels": PI_THINKING_LEVELS,
            "providers": providers,
        }))
    }
}

fn task_json_with(
    task: &mmq_contracts::DelegatedTaskRecord,
    extra: Value,
) -> Result<Value, McpToolError> {
    let mut base = serde_json::to_value(task).map_err(|e| McpToolError::internal(e.to_string()))?;
    if let (Value::Object(map), Value::Object(extras)) = (&mut base, extra) {
        for (key, value) in extras {
            map.insert(key, value);
        }
    }
    Ok(base)
}

fn derive_title(task: &str) -> String {
    let first_line = task
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Delegated task");
    let cleaned = first_line.trim_start_matches('#').trim();
    let title: String = cleaned.chars().take(80).collect();
    if title.is_empty() {
        "Delegated task".to_owned()
    } else {
        title
    }
}

fn parse_runtime_mode_arg(raw: &str) -> Result<RuntimeMode, McpToolError> {
    runtime_mode_from_str(raw).ok_or_else(|| {
        McpToolError::invalid(format!(
            "Invalid runtimeMode `{raw}`; expected approval-required, auto-accept-edits, auto, or full-access."
        ))
    })
}

fn parse_interaction_mode_arg(raw: &str) -> Result<InteractionMode, McpToolError> {
    match raw {
        "default" => Ok(InteractionMode::Default),
        "plan" => Ok(InteractionMode::Plan),
        other => Err(McpToolError::invalid(format!(
            "Invalid interactionMode `{other}`; expected default or plan."
        ))),
    }
}

fn arg_value<'a>(args: &'a Value, names: &[&str]) -> Option<&'a Value> {
    let obj = args.as_object()?;
    names
        .iter()
        .find_map(|name| obj.get(*name))
        .filter(|value| !value.is_null())
}

fn required_str(args: &Value, names: &[&str]) -> Result<String, McpToolError> {
    match arg_value(args, names).and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => Ok(value.to_owned()),
        _ => Err(McpToolError::invalid(format!(
            "Missing required string argument `{}`.",
            names[0]
        ))),
    }
}

fn optional_str(args: &Value, names: &[&str]) -> Result<Option<String>, McpToolError> {
    match arg_value(args, names) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(McpToolError::invalid(format!(
            "Argument `{}` must be a string.",
            names[0]
        ))),
    }
}

fn optional_u64(args: &Value, names: &[&str]) -> Result<Option<u64>, McpToolError> {
    match arg_value(args, names) {
        None => Ok(None),
        Some(Value::Number(n)) => n.as_u64().map(Some).ok_or_else(|| {
            McpToolError::invalid(format!(
                "Argument `{}` must be a non-negative integer.",
                names[0]
            ))
        }),
        Some(_) => Err(McpToolError::invalid(format!(
            "Argument `{}` must be a non-negative integer.",
            names[0]
        ))),
    }
}

/// MCP `tools/list` catalog for the eight MVP orchestration tools.
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "orchestrator_capabilities",
            "description": "List registered providers, available models, options, and the runtime modes available to delegate_task.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            },
            "annotations": {
                "title": "Get orchestration capabilities",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "delegate_task",
            "description": "Start one child agent with only `task` and no parent history. Returns a taskId for task_status and task_cancel. Runtime mode is strictly narrowed against this session and the parent thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string", "description": "The complete task prompt for the child agent." },
                    "title": { "type": "string", "description": "Short child thread title." },
                    "role": { "type": "string", "description": "Optional child role label." },
                    "clientRequestId": { "type": "string", "description": "Idempotency key for this parent run." },
                    "requestId": { "type": "string", "description": "Alias for clientRequestId." },
                    "model": { "type": "string", "description": "Model id advertised by orchestrator_capabilities." },
                    "thinking": { "type": "string", "description": "Thinking level supported by the chosen model." },
                    "runtimeMode": { "type": "string", "enum": ["approval-required", "auto-accept-edits", "auto", "full-access"] },
                    "interactionMode": { "type": "string", "enum": ["default", "plan"] }
                },
                "required": ["task"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Delegate a child task",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "task_status",
            "description": "Read one delegated task started by this run. Reading a finished result marks it delivered.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string" }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Get delegated task status",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "task_cancel",
            "description": "Stop one delegated task by taskId, including running and queued turns in its child thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Cancel delegated task",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "t3_thread_list",
            "description": "List threads in the current project, newest first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "includeArchived": { "type": "boolean" },
                    "limit": { "type": "integer", "minimum": 0 }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List threads",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "t3_thread_read",
            "description": "Read one thread with its runs, items, pending requests, and delegated tasks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 0 }
                },
                "required": ["threadId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read a thread",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "t3_thread_send",
            "description": "Send a message to another thread. mode auto queues when the target is running; queue always queues; steer steers an active run; restart interrupts then sends.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "text": { "type": "string" },
                    "mode": { "type": "string", "enum": ["auto", "queue", "steer", "restart"] }
                },
                "required": ["threadId", "text"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Send to a thread",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "t3_thread_interrupt",
            "description": "Interrupt a thread's running turn. No runId targets the active run.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "runId": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["threadId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Interrupt a thread",
                "destructiveHint": true
            }
        }),
    ]
}

fn json_response(status: StatusCode, payload: &Value, extra_headers: &[(&str, &str)]) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    for (name, value) in extra_headers {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.insert(name, value);
        }
    }
    (status, headers, payload.to_string()).into_response()
}

fn rpc_result(id: Value, result: Value) -> Response {
    json_response(
        StatusCode::OK,
        &json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        &[],
    )
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Response {
    json_response(
        StatusCode::OK,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message.into() }
        }),
        &[],
    )
}

fn mcp_unauthorized() -> Response {
    let payload = json!({
        "error": "invalid_mcp_credential",
        "message": "A valid mmq MCP credential is required."
    });
    json_response(
        StatusCode::UNAUTHORIZED,
        &payload,
        &[("www-authenticate", "Bearer")],
    )
}

fn mcp_accepted() -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (StatusCode::ACCEPTED, headers).into_response()
}

/// Axum handler for `POST /mcp`.
pub async fn handle_mcp(state: &AppState, headers: &HeaderMap, body: &str) -> Response {
    if headers.contains_key("origin") {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": "forbidden_origin",
                "message": "Browser Origin headers are not allowed on /mcp."
            }),
            &[],
        );
    }

    let token = match extract_bearer_token(headers) {
        Some(token) => token,
        None => return mcp_unauthorized(),
    };
    let Some(scope) = state.mcp_registry.resolve(&token) else {
        return mcp_unauthorized();
    };

    let request: Value = match serde_json::from_str(body) {
        Ok(value) => value,
        Err(err) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {err}") }
                }),
                &[],
            );
        }
    };

    let id = request.get("id").cloned();
    let method = request.get("method").and_then(Value::as_str);

    // JSON-RPC notification (no `id`): acknowledge without a response body.
    if id.is_none() {
        return mcp_accepted();
    }
    let id = id.unwrap_or(Value::Null);
    let Some(method) = method else {
        return rpc_error(id, -32600, "Invalid Request: missing method.");
    };

    match method {
        "initialize" => {
            let requested = request
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(MCP_PROTOCOL_VERSION);
            let protocol_version = if SUPPORTED_PROTOCOL_VERSIONS.contains(&requested) {
                requested
            } else {
                MCP_PROTOCOL_VERSION
            };
            rpc_result(
                id,
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": {
                        "name": "mmq-studio-orchestrator",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": "Orchestrator MCP endpoint for mmq-studio. Use orchestrator_capabilities before delegate_task."
                }),
            )
        }
        "ping" => rpc_result(id, json!({})),
        "tools/list" => rpc_result(id, json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return rpc_error(id, -32602, "Invalid params: missing tool name.");
            };
            if !TOOL_NAMES.contains(&name) {
                return rpc_error(id, -32602, format!("Unknown tool: {name}"));
            }
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let service = OrchestratorMcpService::new(
                state.orchestrator.clone(),
                state.registry.clone(),
                scope,
            );
            let result = service.call_tool(name, &args).await;
            match result {
                Ok(value) => rpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": value.to_string() }],
                        "structuredContent": value,
                        "isError": false
                    }),
                ),
                Err(err) => rpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": err.message }],
                        "structuredContent": {
                            "error": { "code": err.code, "message": err.message }
                        },
                        "isError": true
                    }),
                ),
            }
        }
        other => rpc_error(id, -32601, format!("Method not found: {other}")),
    }
}
