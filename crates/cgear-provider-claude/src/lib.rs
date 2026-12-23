//! Claude Code stream-json transport. A native session persists across CLI processes.
use ProviderAdapterError as Error;
use async_trait::async_trait;
use cgear_contracts::*;
use serde_json::{Value, json};
use std::{collections::HashMap, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{Mutex, mpsc, oneshot},
    time::timeout,
};
use uuid::Uuid;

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

fn prompt(input: &ProviderStartTurnInput) -> Result<Value, Error> {
    let mut blocks = Vec::new();
    for a in &input.attachments {
        let kind = match a.mime_type.as_str() {
            "image/jpeg" | "image/png" | "image/webp" | "image/gif" => "image",
            "application/pdf" => "document",
            _ => {
                return Err(Error::TurnStartFailed(
                    "Claude supports inline images and PDF attachments".into(),
                ));
            }
        };
        let data = a
            .data_base64
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| Error::TurnStartFailed("Missing Claude attachment bytes".into()))?;
        blocks.push(
            json!({"type":kind,"source":{"type":"base64","media_type":a.mime_type,"data":data}}),
        );
    }
    if !input.message.text.is_empty() {
        blocks.push(json!({"type":"text","text":input.message.text}));
    }
    Ok(json!({"type":"user","message":{"role":"user","content":blocks}}))
}

impl ClaudeAdapter {
    pub fn new(instance: ProviderInstanceId, binary: String) -> Self {
        Self {
            instance,
            binary,
            sessions: Default::default(),
        }
    }
    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.binary);
        cmd.kill_on_drop(true)
            .stderr(Stdio::null())
            .env_remove("CGEAR_MCP_BEARER_TOKEN")
            .env_remove("CGEAR_MCP_URL");
        #[cfg(unix)]
        cmd.process_group(0);
        cmd
    }
    fn launch(&self, session: &Session, input: &ProviderStartTurnInput) -> Result<Child, Error> {
        let mut cmd = self.command();
        let mut policy = input.runtime_policy.clone();
        let opened = &session.open.runtime_policy;
        policy.runtime_mode = narrow_runtime_mode(policy.runtime_mode, opened.runtime_mode);
        if let Some(limit) = opened.max_runtime_mode {
            policy.runtime_mode = narrow_runtime_mode(policy.runtime_mode, limit);
        }
        if opened.interaction_mode == InteractionMode::Plan {
            policy.interaction_mode = InteractionMode::Plan;
        }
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
            "--permission-mode",
            permission(&policy),
        ])
        .arg(if session.resume {
            "--resume"
        } else {
            "--session-id"
        })
        .arg(&session.native);
        if let Some(cwd) = &input.runtime_policy.cwd {
            cmd.current_dir(cwd);
        }
        if let Some(instructions) = &session.open.developer_instructions {
            cmd.arg("--append-system-prompt").arg(instructions);
        }
        if input.model_selection.model != "default" {
            cmd.arg("--model").arg(&input.model_selection.model);
        }
        for option in &input.model_selection.options {
            match (option.id.as_str(), &option.value) {
                ("effort", ProviderOptionValue::String(s))
                    if matches!(s.as_str(), "low" | "medium" | "high" | "xhigh" | "max") =>
                {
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
        }
    }
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, Error> {
        let status = timeout(
            Duration::from_secs(5),
            self.command()
                .arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .status(),
        )
        .await;
        if !matches!(status,Ok(Ok(s)) if s.success()) {
            return Err(Error::SessionOpenFailed("Claude CLI unavailable".into()));
        }
        Ok(["default", "sonnet", "opus", "haiku"]
            .into_iter()
            .map(|id| ProviderModelInfo {
                id: id.into(),
                label: Some(format!("Claude {id}")),
                description: Some("Claude Code alias".into()),
                is_default: Some(id == "default"),
                context_window: None,
                options: if id == "haiku" {
                    vec![]
                } else {
                    vec![ProviderModelOption {
                        id: "effort".into(),
                        values: ["low", "medium", "high"]
                            .into_iter()
                            .map(|v| ProviderOptionValue::String(v.into()))
                            .collect(),
                        default: None,
                    }]
                },
            })
            .collect())
    }
    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: Events,
    ) -> Result<String, Error> {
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
        Ok(native)
    }
    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), Error> {
        let body = prompt(&input)?;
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
        let servers = mcp::servers(&input.runtime_policy, &s.open.extra_mcp_servers)?;
        let mut child = self.launch(s, &input)?;
        let mut stdin = child.stdin.take().unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        let events = s.events.clone();
        let sessions_ref = Arc::downgrade(&self.sessions);
        let native = s.native.clone();
        s.active = Some((input.run_id.clone(), tx));
        tokio::spawn(async move {
            let mut stream = stream::Stream::new(input, events);
            let result = stream
                .run(&mut child, &mut stdin, rx, body, &native, servers)
                .await;
            drop(stdin);
            if !matches!(result, Ok(None))
                || timeout(Duration::from_secs(2), child.wait()).await.is_err()
            {
                #[cfg(unix)]
                if let Some(pid) = child.id() {
                    // SAFETY: this child leads a private process group created above.
                    unsafe {
                        libc::kill(-(pid as i32), libc::SIGKILL);
                    }
                }
                let _ = child.kill().await;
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
