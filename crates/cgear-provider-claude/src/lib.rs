//! Claude Code stream-json transport. A native session persists across CLI processes.
use ProviderAdapterError as Error;
use async_trait::async_trait;
use cgear_contracts::*;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{Mutex, mpsc, oneshot},
    time::timeout,
};
use uuid::Uuid;

mod attachments;
mod catalog;
mod mcp;
mod stream;
type Events = mpsc::UnboundedSender<ProviderEvent>;
type Reply = oneshot::Sender<Result<(), Error>>;
enum Action {
    Respond(ProviderRespondRequestInput, Reply),
    Stop(Reply),
}
struct Session {
    open: ProviderOpenSessionInput,
    events: Events,
    native: String,
    resume: bool,
    active: Option<(RunId, mpsc::UnboundedSender<Action>)>,
}
type Sessions = Arc<Mutex<HashMap<SessionId, Session>>>;
#[derive(Clone)]
pub struct ClaudeAdapter {
    instance: ProviderInstanceId,
    binary: String,
    extra_args: Vec<String>,
    extra_env: BTreeMap<String, String>,
    sessions: Sessions,
}

fn permission(policy: &ProviderRuntimePolicy) -> &'static str {
    if policy.interaction_mode == InteractionMode::Plan {
        return "plan";
    }
    match narrow_runtime_mode(
        policy.runtime_mode,
        policy.max_runtime_mode.unwrap_or(RuntimeMode::FullAccess),
    ) {
        RuntimeMode::ApprovalRequired => "manual",
        RuntimeMode::AutoAcceptEdits => "acceptEdits",
        RuntimeMode::Auto => "auto",
        RuntimeMode::FullAccess => "bypassPermissions",
    }
}

async fn terminate(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // SAFETY: this child leads a private process group created above.
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
    let _ = child.kill().await;
}

impl ClaudeAdapter {
    pub fn new(instance: ProviderInstanceId, binary: String) -> Self {
        Self {
            instance,
            binary,
            extra_args: Vec::new(),
            extra_env: BTreeMap::new(),
            sessions: Default::default(),
        }
    }

    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    pub fn with_extra_env(mut self, extra_env: BTreeMap<String, String>) -> Self {
        self.extra_env = extra_env;
        self
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.binary);
        cmd.kill_on_drop(true).stderr(Stdio::null());
        if !self.extra_env.is_empty() {
            cmd.envs(&self.extra_env);
        }
        cmd.env_remove("CGEAR_MCP_BEARER_TOKEN")
            .env_remove("CGEAR_MCP_URL");
        #[cfg(unix)]
        cmd.process_group(0);
        cmd.args([
            "--print",
            "--verbose",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
            "--strict-mcp-config",
            "--setting-sources",
            "user",
        ]);
        if !self.extra_args.is_empty() {
            cmd.args(&self.extra_args);
        }
        cmd
    }
    fn launch(&self, session: &Session, input: &ProviderStartTurnInput) -> Result<Child, Error> {
        let mut cmd = self.command();
        let is_lead = session.open.runtime_policy.lead_gating
            == Some(LeadGatingPolicy::CoordinatorReadOnly)
            || input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
        let mut policy = input.runtime_policy.clone();
        let opened = &session.open.runtime_policy;
        policy.runtime_mode = narrow_runtime_mode(policy.runtime_mode, opened.runtime_mode);
        if let Some(limit) = opened.max_runtime_mode {
            policy.runtime_mode = narrow_runtime_mode(policy.runtime_mode, limit);
        }
        if opened.interaction_mode == InteractionMode::Plan {
            policy.interaction_mode = InteractionMode::Plan;
        }
        if is_lead {
            policy.runtime_mode = RuntimeMode::ApprovalRequired;
            cmd.args(["--tools", "Read,Grep,Glob"]);
        }
        cmd.args(["--permission-mode", permission(&policy)])
            .arg(if session.resume {
                "--resume"
            } else {
                "--session-id"
            })
            .arg(&session.native);
        if let Some(cwd) = &input.runtime_policy.cwd {
            cmd.current_dir(cwd);
        }
        // Forward the workspace build cache without forwarding the MCP credentials.
        if let Some(target) = policy.env.get("CARGO_BUILD_TARGET_DIR")
            && !self.extra_env.contains_key("CARGO_BUILD_TARGET_DIR")
        {
            cmd.env("CARGO_BUILD_TARGET_DIR", target);
        }
        if let Some(instructions) = &session.open.developer_instructions {
            cmd.arg("--append-system-prompt").arg(instructions);
        }
        if input.model_selection.model != "default" {
            cmd.arg("--model").arg(&input.model_selection.model);
        }
        for option in &input.model_selection.options {
            match (option.id.as_str(), &option.value) {
                ("effort", ProviderOptionValue::String(s)) if catalog::valid_effort(s) => {
                    cmd.arg("--effort").arg(s);
                }
                _ => {
                    return Err(Error::TurnStartFailed(
                        "Unsupported Claude model option".into(),
                    ));
                }
            }
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| Error::TurnStartFailed(e.to_string()))
    }
}

#[async_trait]
impl ProviderAdapter for ClaudeAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance
    }
    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::ClaudeAgent
    }
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: false,
                supports_runtime_mode_switch_in_session: false,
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
                streams_reasoning: true,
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
            lead_enforcement: LeadEnforcementLevel::Enforced,
            emits_compaction_signal: true,
            supports_checkpoint_rewind: false,
            session_activity: false,
            structured_usage: true,
            rate_limits: false,
            subagent_events: true,
            native_fork_at_turn: false,
            source: Some(ProviderCapabilitiesSource::Static),
        }
    }
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, Error> {
        catalog::probe(self).await
    }
    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: Events,
    ) -> Result<ProviderOpenSessionOutput, Error> {
        let mut sessions = self.sessions.lock().await;
        if input.model_selection.instance_id != self.instance
            || sessions.contains_key(&input.session_id)
        {
            return Err(Error::SessionOpenFailed(
                "Invalid Claude session binding".into(),
            ));
        }
        let resume = input.native_thread_id.is_some();
        let native = input
            .native_thread_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        Uuid::parse_str(&native)
            .map_err(|_| Error::SessionOpenFailed("Invalid Claude session UUID".into()))?;
        sessions.insert(
            input.session_id.clone(),
            Session {
                open: input,
                events,
                native: native.clone(),
                resume,
                active: None,
            },
        );
        // Claude defers `--resume` until `start_turn`, so open_session cannot confirm resume.
        Ok(ProviderOpenSessionOutput::unconfirmed(native))
    }
    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), Error> {
        let (input, body) = if input.attachments.is_empty() {
            let body = attachments::prompt(&input)?;
            (input, body)
        } else {
            tokio::task::spawn_blocking(move || {
                let body = attachments::prompt(&input)?;
                Ok::<_, Error>((input, body))
            })
            .await
            .map_err(|_| Error::TurnStartFailed("Claude attachment processing failed".into()))??
        };
        let mut sessions = self.sessions.lock().await;
        let s = sessions
            .get_mut(&input.session_id)
            .ok_or(Error::SessionClosed("Claude".into()))?;
        if s.active.is_some()
            || s.open.thread_id != input.thread_id
            || s.open.model_selection.instance_id != input.model_selection.instance_id
            || s.open.runtime_policy.cwd != input.runtime_policy.cwd
        {
            return Err(Error::TurnStartFailed(
                "Busy or mismatched Claude session".into(),
            ));
        }
        let is_lead = s.open.runtime_policy.lead_gating
            == Some(LeadGatingPolicy::CoordinatorReadOnly)
            || input.runtime_policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly);
        let isolate_mcp = is_lead
            || s.open.runtime_policy.isolate_external_mcp
            || input.runtime_policy.isolate_external_mcp;
        let mut mcp_policy = input.runtime_policy.clone();
        if is_lead {
            mcp_policy.lead_gating = Some(LeadGatingPolicy::CoordinatorReadOnly);
        }
        if isolate_mcp {
            mcp_policy.isolate_external_mcp = true;
        }
        let servers = mcp::servers(&mcp_policy, &s.open.extra_mcp_servers)?;
        let mut child = self.launch(s, &input)?;
        let mut stdin = child.stdin.take().unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        let events = s.events.clone();
        let sessions_ref = Arc::downgrade(&self.sessions);
        let native = s.native.clone();
        s.active = Some((input.run_id.clone(), tx));
        tokio::spawn(async move {
            let mut stream = stream::Stream::new(input, events, is_lead);
            let result = stream
                .run(&mut child, &mut stdin, rx, body, &native, servers)
                .await;
            drop(stdin);
            if !matches!(result, Ok(None))
                || timeout(Duration::from_secs(2), child.wait()).await.is_err()
            {
                terminate(&mut child).await;
            }
            let Some(registry) = sessions_ref.upgrade() else {
                return;
            };
            let mut sessions = registry.lock().await;
            if let Some(s) = sessions.get_mut(&stream.input.session_id)
                && s.active
                    .as_ref()
                    .is_some_and(|(id, _)| id == &stream.input.run_id)
            {
                s.active = None;
                s.resume |= stream.initialized;
            }
            drop(sessions);
            stream.finish(result);
        });
        Ok(())
    }
    async fn steer_turn(&self, _: ProviderSteerTurnInput) -> Result<(), Error> {
        Err(Error::SteerUnsupported("Queue the message instead".into()))
    }
    async fn interrupt_turn(&self, i: ProviderInterruptTurnInput) -> Result<(), Error> {
        let (send, recv) = oneshot::channel();
        {
            let map = self.sessions.lock().await;
            let s = map
                .get(&i.session_id)
                .ok_or(Error::SessionClosed("Claude".into()))?;
            let Some((run, tx)) = &s.active else {
                return Ok(());
            };
            if run != &i.run_id || s.open.thread_id != i.thread_id {
                return Err(Error::InterruptFailed("Wrong Claude turn".into()));
            }
            tx.send(Action::Stop(send))
                .map_err(|_| Error::SessionClosed("Claude".into()))?;
        }
        recv.await
            .map_err(|_| Error::SessionClosed("Claude".into()))?
    }
    async fn respond_to_request(&self, i: ProviderRespondRequestInput) -> Result<(), Error> {
        let (send, recv) = oneshot::channel();
        {
            let map = self.sessions.lock().await;
            let (_, tx) = map
                .get(&i.session_id)
                .and_then(|s| s.active.as_ref())
                .ok_or(Error::SessionClosed("Claude".into()))?;
            tx.send(Action::Respond(i, send))
                .map_err(|_| Error::SessionClosed("Claude".into()))?;
        }
        recv.await
            .map_err(|_| Error::SessionClosed("Claude".into()))?
    }
    async fn close_session(&self, id: &SessionId) -> Result<(), Error> {
        let session = self.sessions.lock().await.remove(id);
        if let Some(s) = session
            && let Some((_, tx)) = s.active
        {
            let (send, recv) = oneshot::channel();
            if tx.send(Action::Stop(send)).is_ok() {
                let _ = recv.await;
            }
        }
        Ok(())
    }
}
