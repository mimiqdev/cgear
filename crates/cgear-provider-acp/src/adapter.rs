//! Generic ACP v1 (+ optional `_meta.lody` v1) `ProviderAdapter` facade.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::adapter::{
    LeadGatingPolicy, NativeForkAtTurnRequest, NativeForkAtTurnResult, ProviderAdapter,
    ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput, ProviderOpenSessionInput,
    ProviderOpenSessionOutput, ProviderRateLimitWindow, ProviderRespondRequestInput,
    ProviderStartTurnInput, ProviderSteerTurnInput, SessionOpenDisposition,
};
use cgear_contracts::ids::{IsoDateTime, ProviderInstanceId, RequestId, SessionId};
use cgear_contracts::orchestration::ApprovalDecision;
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::{
    ModelSelection, ProviderCapabilities, ProviderDriverKind, ProviderModelInfo, ProviderStatus,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc, oneshot};

use crate::attachments::build_acp_prompt_blocks;
use crate::capabilities::{LodyCapabilities, LodySteeringTransport, base_acp_capabilities};
use crate::event_pump::{
    AcpSessionHandle, PromptCompletion, SessionRegistry, prompt_outcome_from_rpc, spawn_event_pump,
    spawn_prompt_completion,
};
use crate::handshake::{
    OpenSessionParams, discover_models, fork_with_fresh_connection, initialize_agent,
    open_or_load_session,
};
use crate::protocol::permission_response_for_decision;
use cgear_acp_rpc::{AcpRpcError, AcpRpcSpawnOptions, DEFAULT_REQUEST_TIMEOUT};
use crate::session_state::{PromoteOutcome, SessionState, SessionStateInit};

/// Bounded wait for `_lody/session/steer_applied` or immediate `session/prompt` response
/// before releasing `EffectWorker`'s serial per-thread `Control` lane.
pub const DEFAULT_PROMPT_STEER_ACK_WINDOW: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone)]
pub struct AcpAdapterConfig {
    pub instance_id: ProviderInstanceId,
    pub display_name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub default_model: Option<String>,
    pub origin_project_path: Option<String>,
    pub request_timeout: Duration,
    pub prompt_steer_ack_window: Duration,
}

fn classify_prompt_steer_result(
    result: &Result<Value, AcpRpcError>,
    already_acked: bool,
) -> Result<(), ProviderAdapterError> {
    match result {
        Ok(resp) => {
            if resp.get("stopReason").and_then(Value::as_str) == Some("cancelled") {
                Err(ProviderAdapterError::SteerFailed(
                    "steering prompt cancelled".into(),
                ))
            } else {
                Ok(())
            }
        }
        Err(AcpRpcError::Closed(_)) if already_acked => Ok(()),
        Err(err) => Err(ProviderAdapterError::SteerFailed(err.to_string())),
    }
}

fn resolve_command_path(command: String) -> String {
    let trimmed = command.trim();
    let path = Path::new(trimmed);
    if !trimmed.is_empty()
        && !path.is_absolute()
        && trimmed.chars().any(std::path::is_separator)
        && let Ok(cwd) = std::env::current_dir()
    {
        return cwd.join(path).to_string_lossy().into_owned();
    }
    trimmed.to_owned()
}

impl AcpAdapterConfig {
    pub fn new(instance_id: ProviderInstanceId, command: impl Into<String>) -> Self {
        let display_name = instance_id.as_str().to_owned();
        Self {
            instance_id,
            display_name,
            command: resolve_command_path(command.into()),
            args: Vec::new(),
            env: BTreeMap::new(),
            default_model: None,
            origin_project_path: None,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            prompt_steer_ack_window: DEFAULT_PROMPT_STEER_ACK_WINDOW,
        }
    }

    pub fn with_display_name(mut self, name: impl Into<String>) -> Self {
        self.display_name = name.into();
        self
    }

    pub fn with_args(mut self, args: Vec<String>) -> Self {
        self.args = args;
        self
    }

    pub fn with_env(mut self, env: BTreeMap<String, String>) -> Self {
        self.env = env;
        self
    }

    pub fn with_default_model(mut self, model: Option<String>) -> Self {
        self.default_model = model;
        self
    }

    pub fn with_origin_project_path(mut self, path: Option<String>) -> Self {
        self.origin_project_path = path;
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    pub fn with_prompt_steer_ack_window(mut self, window: Duration) -> Self {
        self.prompt_steer_ack_window = window;
        self
    }
}

/// Probes whether the configured ACP command exists and is executable.
pub async fn probe_status_with_timeout(
    command: &str,
    env: &BTreeMap<String, String>,
    _timeout: Duration,
) -> ProviderStatus {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return ProviderStatus::Error {
            message: "ACP command path is empty".to_owned(),
        };
    }
    if trimmed.chars().any(std::path::is_separator) {
        let path = Path::new(trimmed);
        match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if meta.permissions().mode() & 0o111 == 0 {
                        return ProviderStatus::Error {
                            message: format!("ACP command `{trimmed}` is not executable"),
                        };
                    }
                }
                ProviderStatus::Ready
            }
            Ok(_) => ProviderStatus::Error {
                message: format!("ACP command `{trimmed}` is not a regular file"),
            },
            Err(err) => ProviderStatus::Error {
                message: format!("ACP command `{trimmed}` is not accessible: {err}"),
            },
        }
    } else {
        let path_var = env
            .get("PATH")
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os("PATH"));
        if let Some(paths) = path_var {
            for dir in std::env::split_paths(&paths) {
                let candidate = dir.join(trimmed);
                if let Ok(meta) = std::fs::metadata(&candidate)
                    && meta.is_file()
                {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        if meta.permissions().mode() & 0o111 == 0 {
                            continue;
                        }
                    }
                    return ProviderStatus::Ready;
                }
            }
        }
        ProviderStatus::Error {
            message: format!("ACP command `{trimmed}` was not found on PATH"),
        }
    }
}

pub struct AcpProviderAdapter {
    config: AcpAdapterConfig,
    sessions: SessionRegistry,
    negotiated_capabilities: Arc<RwLock<Option<ProviderCapabilities>>>,
    cwd_caps: Arc<RwLock<HashMap<PathBuf, ProviderCapabilities>>>,
    negotiated_lody: Arc<RwLock<LodyCapabilities>>,
    cached_rate_limits: Arc<RwLock<Option<Vec<ProviderRateLimitWindow>>>>,
}

impl AcpProviderAdapter {
    pub fn new(config: AcpAdapterConfig) -> Self {
        Self {
            config,
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
            negotiated_capabilities: Arc::new(RwLock::new(None)),
            cwd_caps: Arc::new(RwLock::new(HashMap::new())),
            negotiated_lody: Arc::new(RwLock::new(LodyCapabilities::default())),
            cached_rate_limits: Arc::new(RwLock::new(None)),
        }
    }

    pub fn config(&self) -> &AcpAdapterConfig {
        &self.config
    }

    pub fn negotiated_lody(&self) -> LodyCapabilities {
        self.negotiated_lody
            .read()
            .map(|g| *g)
            .unwrap_or_default()
    }

    fn record_negotiated(&self, caps: &ProviderCapabilities, lody: LodyCapabilities) {
        if let Ok(mut guard) = self.negotiated_capabilities.write() {
            *guard = Some(caps.clone());
        }
        if let Ok(mut guard) = self.negotiated_lody.write() {
            *guard = lody;
        }
    }

    fn record_probe_negotiated(&self, caps: &ProviderCapabilities, lody: LodyCapabilities) {
        let mut updated = false;
        if let Ok(mut guard) = self.negotiated_capabilities.write()
            && guard.is_none()
        {
            *guard = Some(caps.clone());
            updated = true;
        }
        if updated
            && let Ok(mut guard) = self.negotiated_lody.write()
        {
            *guard = lody;
        }
    }

    fn normalize_cwd_key(cwd: &Path) -> PathBuf {
        std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf())
    }

    fn record_cwd_capabilities(&self, cwd: &Path, caps: &ProviderCapabilities) {
        let key = Self::normalize_cwd_key(cwd);
        if let Ok(mut guard) = self.cwd_caps.write() {
            guard.insert(key, caps.clone());
        }
    }

    fn merged_env(&self, extra: &BTreeMap<String, String>) -> BTreeMap<String, String> {
        let mut env = self.config.env.clone();
        for (k, v) in extra {
            env.insert(k.clone(), v.clone());
        }
        env
    }

    fn spawn_options(
        &self,
        cwd: Option<PathBuf>,
        env: BTreeMap<String, String>,
    ) -> AcpRpcSpawnOptions {
        let mut opts = AcpRpcSpawnOptions::new(&self.config.command, self.config.args.clone());
        opts.cwd = cwd;
        opts.env = env;
        opts
    }

    async fn get_session(
        &self,
        session_id: &SessionId,
    ) -> Result<Arc<AcpSessionHandle>, ProviderAdapterError> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                ProviderAdapterError::SessionClosed(format!(
                    "ACP session `{session_id}` is not open"
                ))
            })
    }

    async fn apply_mode(
        &self,
        handle: &Arc<AcpSessionHandle>,
        runtime_mode: RuntimeMode,
        interaction_mode: InteractionMode,
    ) -> Result<(), ProviderAdapterError> {
        let Some(plan) = handle
            .lock_state()
            .plan_mode_change(runtime_mode, interaction_mode)?
        else {
            return Ok(());
        };

        let response = if let Some(config_id) = plan.config_option_id {
            handle
                .conn
                .request_with_timeout(
                    "session/set_config_option",
                    json!({
                        "sessionId": plan.native_session_id,
                        "configId": config_id,
                        "value": plan.target_mode,
                    }),
                    self.config.request_timeout,
                )
                .await
        } else {
            handle
                .conn
                .request_with_timeout(
                    "session/set_mode",
                    json!({
                        "sessionId": plan.native_session_id,
                        "modeId": plan.target_mode,
                    }),
                    self.config.request_timeout,
                )
                .await
        };

        match response {
            Ok(resp) => {
                let config_options = resp.get("configOptions").and_then(Value::as_array).cloned();
                handle.lock_state().record_mode_applied(
                    runtime_mode,
                    interaction_mode,
                    plan.target_mode,
                    config_options,
                )
            }
            Err(err) => Err(ProviderAdapterError::SessionOpenFailed(format!(
                "failed to set session mode `{}`: {err}",
                plan.target_mode
            ))),
        }
    }

    async fn apply_model_selection(
        &self,
        handle: &Arc<AcpSessionHandle>,
        selection: &ModelSelection,
    ) -> Result<(), ProviderAdapterError> {
        let (model_plan, pre_switch_thinking) = {
            let st = handle.lock_state();
            let plan = st.plan_model_change(selection)?;
            let pre_thinking = st.extract_requested_thinking(selection);
            (plan, pre_thinking)
        };

        if let Some(model_to_apply) = model_plan.target_model {
            let result = if let Some(config_id) = model_plan.model_config_id {
                handle
                    .conn
                    .request_with_timeout(
                        "session/set_config_option",
                        json!({
                            "sessionId": model_plan.native_session_id,
                            "configId": config_id,
                            "value": model_to_apply,
                        }),
                        self.config.request_timeout,
                    )
                    .await
            } else {
                handle
                    .conn
                    .request_with_timeout(
                        "session/set_model",
                        json!({
                            "sessionId": model_plan.native_session_id,
                            "modelId": model_to_apply,
                        }),
                        self.config.request_timeout,
                    )
                    .await
            };

            match result {
                Ok(resp) => {
                    let config_options =
                        resp.get("configOptions").and_then(Value::as_array).cloned();
                    handle
                        .lock_state()
                        .record_model_applied(model_to_apply, config_options);
                }
                Err(err) => {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "failed to select ACP model `{model_to_apply}`: {err}"
                    )));
                }
            }
        }

        // Recompute thinking/reasoning option ID and current value after any model switch,
        // preserving a custom-ID request captured before the switch.
        let Some(thinking_plan) = handle
            .lock_state()
            .plan_thinking_change(selection, pre_switch_thinking.as_deref())
        else {
            return Ok(());
        };

        let resp = handle
            .conn
            .request_with_timeout(
                "session/set_config_option",
                json!({
                    "sessionId": thinking_plan.native_session_id,
                    "configId": thinking_plan.config_option_id,
                    "value": thinking_plan.target_level,
                }),
                self.config.request_timeout,
            )
            .await;

        match resp {
            Ok(value) => {
                let config_options = value.get("configOptions").and_then(Value::as_array).cloned();
                handle
                    .lock_state()
                    .record_thinking_applied(thinking_plan.target_level, config_options);
                Ok(())
            }
            Err(err) => Err(ProviderAdapterError::TurnStartFailed(format!(
                "failed to set ACP reasoning option `{}` to `{}`: {err}",
                thinking_plan.config_option_id, thinking_plan.target_level
            ))),
        }
    }
}

#[async_trait]
impl ProviderAdapter for AcpProviderAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.config.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Acp
    }

    fn capabilities(&self) -> ProviderCapabilities {
        if let Ok(guard) = self.negotiated_capabilities.read()
            && let Some(caps) = guard.as_ref()
        {
            return caps.clone();
        }
        base_acp_capabilities()
    }

    async fn negotiate_capabilities(
        &self,
        cwd: &Path,
    ) -> Result<ProviderCapabilities, ProviderAdapterError> {
        let key = Self::normalize_cwd_key(cwd);
        if let Ok(guard) = self.cwd_caps.read()
            && let Some(cached) = guard.get(&key)
        {
            return Ok(cached.clone());
        }

        let options = self.spawn_options(Some(cwd.to_path_buf()), self.config.env.clone());
        let mut negotiated = None;
        let agent = initialize_agent(options, self.config.request_timeout, |caps, lody| {
            self.record_negotiated(caps, lody);
            negotiated = Some(caps.clone());
        })
        .await?;
        agent.conn.terminate().await;
        let caps = negotiated.unwrap_or_else(|| self.capabilities());
        self.record_cwd_capabilities(cwd, &caps);
        Ok(caps)
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        let probe_cwd = std::env::temp_dir();
        let probe_cwd_str = probe_cwd.to_string_lossy().into_owned();
        let options = self.spawn_options(Some(probe_cwd), self.config.env.clone());
        discover_models(
            options,
            &probe_cwd_str,
            self.config.default_model.as_deref(),
            |caps, lody| self.record_probe_negotiated(caps, lody),
        )
        .await
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        let merged_env = self.merged_env(&input.runtime_policy.env);
        let cwd_str = input.runtime_policy.cwd.clone().unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| ".".to_owned())
        });
        let is_lead =
            input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
        let options = self.spawn_options(Some(PathBuf::from(&cwd_str)), merged_env.clone());

        let opened = open_or_load_session(
            OpenSessionParams {
                options,
                timeout: self.config.request_timeout,
                instance_id: &self.config.instance_id,
                cwd: &cwd_str,
                origin_project_path: self.config.origin_project_path.as_deref(),
                merged_env: &merged_env,
                requested_native_id: input.native_thread_id.as_deref(),
                is_lead,
                extra_mcp_servers: &input.extra_mcp_servers,
            },
            |caps, lody| self.record_negotiated(caps, lody),
        )
        .await?;

        self.record_cwd_capabilities(Path::new(&cwd_str), &opened.agent.capabilities);

        if let Some(windows) = opened.replay_rate_limits
            && let Ok(mut guard) = self.cached_rate_limits.write()
        {
            *guard = Some(windows);
        }

        let pending_developer_instructions = if opened.disposition == SessionOpenDisposition::Created
        {
            input
                .developer_instructions
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        } else {
            None
        };

        let (prompt_done_tx, prompt_done_rx) = mpsc::unbounded_channel();
        let turn_state_notify = Arc::new(Notify::new());
        let state = Arc::new(StdMutex::new(SessionState::new(SessionStateInit {
            session_id: input.session_id.clone(),
            thread_id: input.thread_id.clone(),
            native_session_id: opened.native_session_id.clone(),
            runtime_mode: input.runtime_policy.runtime_mode,
            interaction_mode: input.runtime_policy.interaction_mode,
            lead_gating: input.runtime_policy.lead_gating,
            available_modes: opened.available_modes,
            current_mode: opened.current_mode,
            config_options: opened.config_options,
            initial_model_id: opened.initial_model_id,
            pending_developer_instructions,
            prompt_capabilities: opened.agent.prompt_capabilities,
            lody: opened.agent.lody,
        })));

        let conn = Arc::clone(&opened.agent.conn);
        let handle = Arc::new(AcpSessionHandle {
            instance_id: self.config.instance_id.clone(),
            conn: Arc::clone(&conn),
            state,
            events,
            prompt_done_tx,
            turn_state_notify,
            cached_rate_limits: Arc::clone(&self.cached_rate_limits),
        });

        spawn_event_pump(
            Arc::clone(&handle),
            opened.agent.incoming_rx,
            prompt_done_rx,
            Arc::downgrade(&self.sessions),
            input.session_id.clone(),
        );

        if let Err(err) = self
            .apply_mode(
                &handle,
                input.runtime_policy.runtime_mode,
                input.runtime_policy.interaction_mode,
            )
            .await
        {
            conn.terminate().await;
            return Err(err);
        }

        let previous = self
            .sessions
            .lock()
            .await
            .insert(input.session_id, Arc::clone(&handle));
        if let Some(prev) = previous {
            prev.conn.terminate().await;
        }

        Ok(ProviderOpenSessionOutput {
            native_thread_id: opened.native_session_id,
            disposition: opened.disposition,
        })
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        handle
            .lock_state()
            .reserve_turn(input.run_id.clone(), input.runtime_policy.interaction_mode)?;

        let prep = async {
            self.apply_model_selection(&handle, &input.model_selection)
                .await?;
            // Enforce native mode AFTER model/thinking updates so a model switch that resets
            // configOptions back to a permissive mode is lowered or fails closed before prompt.
            self.apply_mode(
                &handle,
                input.runtime_policy.runtime_mode,
                input.runtime_policy.interaction_mode,
            )
            .await
            .map_err(|err| match err {
                ProviderAdapterError::TurnStartFailed(_) => err,
                other => ProviderAdapterError::TurnStartFailed(other.to_string()),
            })?;

            let (prompt_capabilities, pending_instructions_preview) =
                handle.lock_state().starting_prompt_inputs(&input.run_id)?;

            let effective_text = match pending_instructions_preview.as_deref() {
                Some(instructions) if instructions.starts_with("<cgear_instructions>") => {
                    format!("{instructions}\n\n{}", input.message.text)
                }
                Some(instructions) => {
                    format!(
                        "<cgear_instructions>\n{instructions}\n</cgear_instructions>\n\n{}",
                        input.message.text
                    )
                }
                None => input.message.text.clone(),
            };

            // Build and validate prompt blocks before promoting to Active so rejected
            // attachments leave session state idle.
            build_acp_prompt_blocks(
                &effective_text,
                &input.attachments,
                input.runtime_policy.cwd.as_deref(),
                prompt_capabilities,
            )
        }
        .await;

        let prompt_blocks = match prep {
            Ok(blocks) => blocks,
            Err(err) => {
                handle.lock_state().rollback_starting_turn(&input.run_id);
                handle.notify_turn_state_changed();
                return Err(err);
            }
        };

        let promote_outcome = handle
            .lock_state()
            .promote_starting_to_active(input.thread_id.clone(), input.run_id.clone())?;
        let (native_session_id, pending_instructions) = match promote_outcome {
            PromoteOutcome::Started {
                native_session_id,
                pending_instructions,
            } => (native_session_id, pending_instructions),
            PromoteOutcome::Cancelled { settled } => {
                handle.notify_turn_state_changed();
                handle.dispatch_settled(settled, false).await;
                return Ok(());
            }
        };

        let prompt_params = json!({
            "sessionId": native_session_id,
            "prompt": prompt_blocks,
        });

        let (key, rx) = match handle
            .conn
            .register_and_send("session/prompt", prompt_params)
            .await
        {
            Ok(registered) => registered,
            Err(err) => {
                handle
                    .lock_state()
                    .rollback_begin_turn(&input.run_id, pending_instructions);
                handle.notify_turn_state_changed();
                return Err(ProviderAdapterError::TurnStartFailed(err.to_string()));
            }
        };

        let _ = handle.events.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id,
            run_id: input.run_id.clone(),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        });

        spawn_prompt_completion(Arc::clone(&handle), input.run_id, false, key, rx);
        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let (native_session_id, steering) =
            handle.lock_state().validate_steer_target(&input.run_id)?;

        let Some(steering) = steering else {
            return Err(ProviderAdapterError::Unsupported(
                "ACP agent did not negotiate _meta.lody.steering v1".into(),
            ));
        };

        match steering.transport {
            LodySteeringTransport::Request => {
                let steer_id = RequestId::generate().as_str().to_owned();
                let (ack_tx, mut ack_rx) = oneshot::channel();
                handle
                    .lock_state()
                    .register_steer_waiter(steer_id.clone(), ack_tx);
                let result = handle
                    .conn
                    .request_with_timeout(
                        "_lody/session/steer",
                        json!({
                            "sessionId": native_session_id,
                            "prompt": [{ "type": "text", "text": input.message.text }],
                            "steerId": steer_id,
                        }),
                        self.config.request_timeout,
                    )
                    .await;
                handle.lock_state().remove_steer_waiter(&steer_id);
                let resp = match result {
                    Ok(resp) => resp,
                    Err(AcpRpcError::Closed(_)) if ack_rx.try_recv().is_ok() => {
                        return Ok(());
                    }
                    Err(err) => return Err(ProviderAdapterError::SteerFailed(err.to_string())),
                };
                match resp.get("outcome").and_then(Value::as_str) {
                    Some("injected") => Ok(()),
                    Some("failed") => Err(ProviderAdapterError::SteerFailed(
                        "ACP agent rejected steer request (outcome=failed)".into(),
                    )),
                    other => Err(ProviderAdapterError::SteerFailed(format!(
                        "ACP agent returned unexpected steer outcome: {other:?}"
                    ))),
                }
            }
            LodySteeringTransport::Prompt => {
                let steer_id = RequestId::generate().as_str().to_owned();
                let (ack_tx, mut ack_rx) = oneshot::channel();
                handle.lock_state().begin_prompt_steer_with_waiter(
                    &input.run_id,
                    steer_id.clone(),
                    ack_tx,
                )?;

                let prompt_params = json!({
                    "sessionId": native_session_id,
                    "prompt": [{ "type": "text", "text": input.message.text }],
                    "_meta": { "lody": { "steer": { "id": steer_id } } },
                });

                let (key, mut rx) = match handle
                    .conn
                    .register_and_send("session/prompt", prompt_params)
                    .await
                {
                    Ok(registered) => registered,
                    Err(err) => {
                        handle.lock_state().remove_steer_waiter(&steer_id);
                        let settled = handle.lock_state().rollback_prompt_steer(&input.run_id);
                        if let Some(settled) = settled {
                            handle.notify_turn_state_changed();
                            handle.dispatch_settled(settled, true).await;
                        }
                        return Err(ProviderAdapterError::SteerFailed(err.to_string()));
                    }
                };

                let ack_window = self.config.prompt_steer_ack_window;
                tokio::select! {
                    biased;
                    ack_res = &mut ack_rx => {
                        if ack_res.is_ok() {
                            spawn_prompt_completion(Arc::clone(&handle), input.run_id, true, key, rx);
                            return Ok(());
                        }
                        handle.lock_state().remove_steer_waiter(&steer_id);
                        if let Ok(inner) = rx.try_recv() {
                            let status = classify_prompt_steer_result(&inner, false);
                            let _ = handle.prompt_done_tx.send(PromptCompletion {
                                run_id: input.run_id,
                                is_steering: true,
                                outcome: prompt_outcome_from_rpc(inner),
                            });
                            return status;
                        }
                        spawn_prompt_completion(Arc::clone(&handle), input.run_id, true, key, rx);
                        Err(ProviderAdapterError::SteerFailed(
                            "active turn ended before steering was acknowledged".into(),
                        ))
                    }
                    raw_res = &mut rx => {
                        handle.lock_state().remove_steer_waiter(&steer_id);
                        let result = match raw_res {
                            Ok(inner) => inner,
                            Err(_) => Err(handle.conn.closed_error()),
                        };
                        let acked = ack_rx.try_recv().is_ok();
                        let status = classify_prompt_steer_result(&result, acked);
                        let _ = handle.prompt_done_tx.send(PromptCompletion {
                            run_id: input.run_id,
                            is_steering: true,
                            outcome: prompt_outcome_from_rpc(result),
                        });
                        status
                    }
                    () = tokio::time::sleep(ack_window) => {
                        handle.lock_state().remove_steer_waiter(&steer_id);
                        spawn_prompt_completion(Arc::clone(&handle), input.run_id, true, key, rx);
                        Ok(())
                    }
                }
            }
        }
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let Some(plan) = handle.lock_state().interrupt_if_matching(&input.run_id) else {
            return Ok(());
        };

        for native_id in plan.cancel_ids {
            let _ = handle
                .conn
                .respond(native_id, json!({ "outcome": { "outcome": "cancelled" } }))
                .await;
        }

        handle
            .conn
            .notify(
                "session/cancel",
                json!({ "sessionId": plan.native_session_id }),
            )
            .await
            .map_err(|err| ProviderAdapterError::InterruptFailed(err.to_string()))
    }

    async fn respond_to_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        let handle = self.get_session(&input.session_id).await?;
        let pending = handle
            .lock_state()
            .take_pending_request(&input.request_id)
            .ok_or_else(|| {
                ProviderAdapterError::RequestResponseFailed(format!(
                    "no pending request `{}` found for session `{}`",
                    input.request_id, input.session_id
                ))
            })?;

        let decision = input.decision.unwrap_or(ApprovalDecision::Cancel);
        let response_body = permission_response_for_decision(&pending.options, decision);

        handle
            .conn
            .respond(pending.native_id, response_body)
            .await
            .map_err(|err| ProviderAdapterError::RequestResponseFailed(err.to_string()))
    }

    async fn query_rate_limits(
        &self,
    ) -> Result<Option<Vec<ProviderRateLimitWindow>>, ProviderAdapterError> {
        if !self.negotiated_lody().rate_limits {
            return Ok(None);
        }
        Ok(self.cached_rate_limits.read().ok().and_then(|g| g.clone()))
    }

    async fn native_fork_at_turn(
        &self,
        req: NativeForkAtTurnRequest,
    ) -> Result<NativeForkAtTurnResult, ProviderAdapterError> {
        if req.up_to_run_id.is_some() && req.up_to_native_turn_id.is_none() {
            return Err(ProviderAdapterError::Unsupported(
                "ACP native forkAtTurn requires a recorded native_turn_id for historical turn fork"
                    .into(),
            ));
        }

        let cwd_str = req.runtime_policy.cwd.clone().unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| ".".to_owned())
        });

        let mut params = json!({
            "sessionId": req.source_native_thread_id,
            "cwd": cwd_str,
        });
        if let Some(ref turn_id) = req.up_to_native_turn_id {
            params["_meta"] = json!({
                "lody": {
                    "forkAtTurn": {
                        "version": 1,
                        "turnId": turn_id,
                    }
                }
            });
        }

        let merged_env = self.merged_env(&req.runtime_policy.env);
        let options = self.spawn_options(Some(PathBuf::from(&cwd_str)), merged_env.clone());
        let native_thread_id = fork_with_fresh_connection(
            options,
            self.config.request_timeout,
            params,
            self.config.origin_project_path.as_deref(),
            &merged_env,
            |caps, lody| self.record_negotiated(caps, lody),
        )
        .await?;
        Ok(NativeForkAtTurnResult { native_thread_id })
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        let Some(handle) = self.sessions.lock().await.remove(session_id) else {
            return Ok(());
        };

        handle
            .settle_active_turn(None, Some("Session closed".into()), None, true)
            .await;
        handle.conn.terminate().await;
        handle.emit_session_closed_once(Some("closed by client".into()));
        Ok(())
    }
}
