use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow};
use cgear_contracts::{
    Actor, AggregateKind, AuthScope, CommandId, CommandOutputKind, CreationSource, InteractionMode,
    IsoDateTime, ModelSelection, OrchestrationCommand, OrchestrationEvent, ProjectId,
    ProviderInstanceId, RunId, RuntimeMode, SessionId, ThreadId, ToolCallStatus, TurnItem,
    TurnItemId, WsClientFrame, WsServerFrame,
};
use cgear_core::event_sink::{InternalWrite, PendingEvent};
use cgear_core::{Database, EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_provider_codex::{CodexAdapterConfig, CodexProviderAdapter};
use cgear_server::auth::{create_invite, default_scopes, revoke_session};
use cgear_server::{AppState, start_server};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);
const TAIL_LIMIT_BYTES: usize = 64 * 1024;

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

type WsConn = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Fake `codex app-server` script that streams real `item/started`,
/// `item/commandExecution/outputDelta` and `item/completed` events gated by a
/// control file so the test can deterministically subscribe, reconnect,
/// unsubscribe, and inspect intermediate states without sleeps/races.
fn write_fake_codex_script(dir: &Path, gate_dir: &Path) -> PathBuf {
    let script_path = dir.join("fake-codex");
    let script = format!(
        r#"#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const gateDir = {gate_dir_json};
const args = process.argv.slice(2);
if (args.includes("--version")) {{
  process.stdout.write("codex-cli 0.99.0\n");
  process.exit(0);
}}

function send(obj) {{
  process.stdout.write(JSON.stringify(obj) + "\n");
}}

function waitForFile(name, cb) {{
  const target = path.join(gateDir, name);
  const timer = setInterval(() => {{
    if (fs.existsSync(target)) {{
      clearInterval(timer);
      cb();
    }}
  }}, 15);
}}

let buffer = "";
let threadCounter = 0;
let turnCounter = 0;
let activeThreadId = null;

function handleMsg(msg) {{
  if (msg.method === "initialize") {{
    send({{ id: msg.id, result: {{ userAgent: "fake-codex/0.99.0" }} }});
    return;
  }}
  if (msg.method === "model/list") {{
    send({{
      id: msg.id,
      result: {{
        data: [
          {{
            id: "codex-mini",
            displayName: "Codex Mini",
            isDefault: true,
            supportedReasoningEfforts: [{{ reasoningEffort: "low", description: "Low" }}],
            defaultReasoningEffort: "low",
          }},
        ],
      }},
    }});
    return;
  }}
  if (msg.method === "thread/start") {{
    threadCounter += 1;
    activeThreadId = `codex-thr-${{threadCounter}}`;
    send({{ id: msg.id, result: {{ thread: {{ id: activeThreadId }} }} }});
    return;
  }}
  if (msg.method === "turn/start") {{
    turnCounter += 1;
    const tid = (msg.params && msg.params.threadId) || activeThreadId || "codex-thr-1";
    const turnId = `codex-turn-${{turnCounter}}`;
    const cmdId = `cmd-${{turnCounter}}`;
    send({{ id: msg.id, result: {{ turn: {{ id: turnId, status: "inProgress" }} }} }});
    send({{ method: "turn/started", params: {{ threadId: tid, turn: {{ id: turnId }} }} }});
    send({{
      method: "item/started",
      params: {{
        threadId: tid,
        turnId,
        item: {{
          id: cmdId,
          type: "commandExecution",
          command: "echo stream",
          status: "inProgress",
        }},
      }},
    }});
    send({{
      method: "item/commandExecution/outputDelta",
      params: {{ threadId: tid, turnId, itemId: cmdId, delta: "chunk-1\n" }},
    }});
    waitForFile("step2", () => {{
      send({{
        method: "item/commandExecution/outputDelta",
        params: {{ threadId: tid, turnId, itemId: cmdId, delta: "chunk-2\n" }},
      }});
      waitForFile("step3", () => {{
        send({{
          method: "item/commandExecution/outputDelta",
          params: {{ threadId: tid, turnId, itemId: cmdId, delta: "chunk-3\n" }},
        }});
        waitForFile("finish", () => {{
          send({{
            method: "item/completed",
            params: {{
              threadId: tid,
              turnId,
              item: {{
                id: cmdId,
                type: "commandExecution",
                command: "echo stream",
                status: "completed",
                exitCode: 0,
                aggregatedOutput: "chunk-1\nchunk-2\nchunk-3\ndone\n",
              }},
            }},
          }});
          send({{
            method: "turn/completed",
            params: {{ threadId: tid, turn: {{ id: turnId, status: "completed" }} }},
          }});
        }});
      }});
    }});
    return;
  }}
  if (msg.id !== undefined) {{
    send({{ id: msg.id, result: {{}} }});
  }}
}}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {{
  buffer += chunk;
  while (true) {{
    const idx = buffer.indexOf("\n");
    if (idx === -1) break;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    handleMsg(JSON.parse(line));
  }}
}});
"#,
        gate_dir_json = serde_json::to_string(&gate_dir.display().to_string()).unwrap(),
    );
    std::fs::write(&script_path, script).expect("write fake codex");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script_path, perms).unwrap();
    }
    script_path
}

struct TestServer {
    addr: SocketAddr,
    state: AppState,
    orchestrator: Orchestrator,
    worker: EffectWorker,
    server_handle: tokio::task::JoinHandle<()>,
    _temp: TempDir,
    gate_dir: PathBuf,
}

impl TestServer {
    async fn start() -> Result<Self> {
        let temp = TempDir::new("cgear-cmd-out");
        let gate_dir = temp.path().join("gates");
        std::fs::create_dir_all(&gate_dir)?;
        let db_path = temp.path().join("cgear.db");
        let db = Database::open(&db_path)?;
        let registry = ProviderRegistry::new();
        let codex_bin = write_fake_codex_script(temp.path(), &gate_dir);
        let adapter = Arc::new(CodexProviderAdapter::new(
            CodexAdapterConfig::new(ProviderInstanceId::new("codex-fake"))
                .with_binary_path(codex_bin.display().to_string()),
        ));
        registry.register(adapter, "Fake Codex", true);

        let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
        let worker = EffectWorker::start(orchestrator.clone(), registry.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let state = AppState::new_with_worktrees_root(
            orchestrator.clone(),
            registry,
            addr,
            temp.path().join("worktrees"),
        );
        let state_clone = state.clone();
        let server_handle = tokio::spawn(async move {
            let _ = start_server(listener, state_clone).await;
        });

        Ok(Self {
            addr,
            state,
            orchestrator,
            worker,
            server_handle,
            _temp: temp,
            gate_dir,
        })
    }

    fn touch_gate(&self, name: &str) {
        std::fs::write(self.gate_dir.join(name), "1").expect("touch gate");
    }

    fn exchange_token(&self, scopes: Vec<AuthScope>, label: &str) -> Result<(SessionId, String)> {
        let mut db = self.state.orchestrator.db().lock().unwrap();
        let invite = create_invite(
            &mut db,
            Some(label.to_owned()),
            scopes,
            RuntimeMode::FullAccess,
            300,
        )?;
        let env = cgear_contracts::EnvironmentDescriptor {
            environment_id: cgear_contracts::EnvironmentId::new("env_test"),
            name: "test".to_owned(),
            version: "0.1.0".to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION,
            listen_addr: self.addr.to_string(),
            requires_pairing: true,
            server_public_key: None,
            providers: vec![],
        };
        let exchanged = cgear_server::auth::exchange_invite(
            &mut db,
            &cgear_contracts::PairingExchangeRequest {
                code: invite.code,
                device_label: label.to_owned(),
                device_os: None,
                device_type: None,
            },
            env,
        )?;
        Ok((exchanged.session_id, exchanged.access_token))
    }

    async fn connect_ws(&self, token: &str) -> Result<WsConn> {
        let url = format!("ws://{}/ws", self.addr);
        let mut req = url.into_client_request()?;
        req.headers_mut()
            .insert("Authorization", format!("Bearer {token}").parse()?);
        let (ws, _) = connect_async(req).await?;
        Ok(ws)
    }

    async fn create_project_and_thread(&self, name: &str) -> Result<(ProjectId, ThreadId)> {
        let workspace = self._temp.path().join(name);
        std::fs::create_dir_all(&workspace)?;
        let project_id = ProjectId::generate();
        self.orchestrator
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title: name.to_owned(),
                workspace_root: workspace.display().to_string(),
                default_model_selection: None,
            })
            .await?;
        let thread_id = ThreadId::generate();
        self.orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                project_id: Some(project_id.clone()),
                title: format!("{name} thread"),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("codex-fake"),
                    model: "codex-mini".to_owned(),
                    options: vec![],
                },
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
            .await?;
        Ok((project_id, thread_id))
    }

    fn upsert_turn_item(&self, thread_id: &ThreadId, item: TurnItem) -> Result<u64> {
        let stored = self.orchestrator.event_sink().write_internal_with(|_tx| {
            Ok(InternalWrite {
                events: vec![PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread_id.as_str().to_owned(),
                    event: OrchestrationEvent::TurnItemUpserted { item },
                }],
                ..Default::default()
            })
        })?;
        Ok(stored.last().map(|e| e.seq).unwrap_or(0))
    }

    async fn shutdown(self) {
        self.server_handle.abort();
        self.worker.shutdown().await;
    }
}

async fn send_frame(ws: &mut WsConn, frame: &WsClientFrame) -> Result<()> {
    let text = serde_json::to_string(frame)?;
    ws.send(Message::Text(text.into())).await?;
    Ok(())
}

async fn recv_raw_json(ws: &mut WsConn, timeout: Duration) -> Result<Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(anyhow!("timed out waiting for WS frame"));
        }
        let next = tokio::time::timeout(remaining, ws.next())
            .await
            .map_err(|_| anyhow!("timed out waiting for WS frame"))?;
        match next {
            Some(Ok(Message::Text(text))) => return Ok(serde_json::from_str(text.as_str())?),
            Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => continue,
            Some(Ok(other)) => return Err(anyhow!("unexpected WS message: {other:?}")),
            Some(Err(err)) => return Err(anyhow!("WS error: {err}")),
            None => return Err(anyhow!("WS closed unexpectedly")),
        }
    }
}

async fn recv_frame(ws: &mut WsConn, timeout: Duration) -> Result<WsServerFrame> {
    let val = recv_raw_json(ws, timeout).await?;
    Ok(serde_json::from_value(val)?)
}

async fn expect_no_command_output(ws: &mut WsConn, timeout: Duration) -> Result<()> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Ok(());
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Err(_) => return Ok(()),
            Ok(None) => return Ok(()),
            Ok(Some(Ok(Message::Text(text)))) => {
                let frame: WsServerFrame = serde_json::from_str(text.as_str())?;
                if matches!(frame, WsServerFrame::CommandOutput { .. }) {
                    return Err(anyhow!("unexpected commandOutput frame: {frame:?}"));
                }
            }
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(err))) => return Err(anyhow!("WS error: {err}")),
        }
    }
}

fn make_tool_item(
    thread_id: &ThreadId,
    item_id: &TurnItemId,
    output: Option<Value>,
    status: ToolCallStatus,
) -> TurnItem {
    let now = IsoDateTime::now();
    TurnItem::ToolCall {
        id: item_id.clone(),
        thread_id: thread_id.clone(),
        run_id: None,
        native_item_id: None,
        tool_name: "shell".to_owned(),
        input: json!({ "command": "test" }),
        output,
        status,
        exit_code: if matches!(status, ToolCallStatus::Completed) {
            Some(0)
        } else {
            None
        },
        details_truncated: false,
        started_at: Some(now.clone()),
        completed_at: if matches!(
            status,
            ToolCallStatus::Completed
                | ToolCallStatus::Failed
                | ToolCallStatus::Declined
                | ToolCallStatus::Cancelled
        ) {
            Some(now.clone())
        } else {
            None
        },
        updated_at: now,
    }
}

#[tokio::test]
async fn live_codex_tool_output_multi_client_reconnect_and_unsubscribe() -> Result<()> {
    let srv = TestServer::start().await?;
    let (_, op_token) = srv.exchange_token(default_scopes(), "operator")?;
    let (_, ro_token) = srv.exchange_token(vec![AuthScope::OrchestrationRead], "viewer")?;

    let (_, thread_id) = srv.create_project_and_thread("codex-live").await?;
    let mut op_ws = srv.connect_ws(&op_token).await?;
    let mut ro_ws = srv.connect_ws(&ro_token).await?;
    let mut unsub_ws = srv.connect_ws(&ro_token).await?;

    // Operator subscribes to thread stream to discover the real tool item ID.
    send_frame(
        &mut op_ws,
        &WsClientFrame::SubscribeThread {
            thread_id: thread_id.clone(),
            after_seq: None,
        },
    )
    .await?;

    // Start a real turn through fake Codex CLI.
    srv.orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            text: "run command".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: vec![],
            output_schema: None,
        })
        .await?;

    // Wait for the real ToolCall item with chunk-1 to appear on the thread stream.
    let (item_id, first_seq) = loop {
        match recv_frame(&mut op_ws, Duration::from_secs(10)).await? {
            WsServerFrame::ThreadEvent {
                message:
                    cgear_contracts::ThreadStreamMessage::ItemUpserted {
                        seq,
                        item: TurnItem::ToolCall { id, output: Some(out), .. },
                    },
                ..
            } if out.as_str().is_some_and(|s| s.contains("chunk-1")) => {
                break (id, seq);
            }
            _ => continue,
        }
    };

    // Unsubscribe from thread stream so we only inspect commandOutput frames on op_ws.
    send_frame(
        &mut op_ws,
        &WsClientFrame::UnsubscribeThread {
            thread_id: thread_id.clone(),
        },
    )
    .await?;

    // Verify NO PTY session was created for command execution.
    assert!(
        srv.state.pty_manager.list_sessions(&thread_id).is_empty(),
        "command output subscription must not allocate PTY sessions"
    );

    // All three clients subscribe (operator + read-only viewer + soon-to-unsubscribe viewer).
    for ws in [&mut op_ws, &mut ro_ws, &mut unsub_ws] {
        send_frame(
            ws,
            &WsClientFrame::SubscribeCommandOutput {
                thread_id: thread_id.clone(),
                item_id: item_id.clone(),
                after_seq: None,
            },
        )
        .await?;
    }

    // Verify wire JSON shape strictly matches coordinator spec on op_ws.
    let raw = recv_raw_json(&mut op_ws, Duration::from_secs(5)).await?;
    assert_eq!(raw["type"], "commandOutput");
    assert_eq!(raw["threadId"], thread_id.as_str());
    assert_eq!(raw["itemId"], item_id.as_str());
    assert_eq!(raw["kind"], "replace");
    assert_eq!(raw["text"], "chunk-1\n");
    assert_eq!(raw["truncated"], false);
    assert_eq!(raw["running"], true);
    let initial_seq = raw["seq"].as_u64().expect("seq u64");
    assert!(initial_seq >= first_seq);

    // Verify read-only viewer and unsub_ws got the same initial snapshot.
    for ws in [&mut ro_ws, &mut unsub_ws] {
        let frame = recv_frame(ws, Duration::from_secs(5)).await?;
        assert!(matches!(
            frame,
            WsServerFrame::CommandOutput {
                kind: CommandOutputKind::Replace,
                ref text,
                truncated: false,
                running: true,
                ..
            } if text == "chunk-1\n"
        ));
    }

    // Unsubscribe unsub_ws before chunk-2 fires.
    send_frame(
        &mut unsub_ws,
        &WsClientFrame::UnsubscribeCommandOutput {
            thread_id: thread_id.clone(),
            item_id: item_id.clone(),
        },
    )
    .await?;
    // Idempotent unsubscribe on unknown item.
    send_frame(
        &mut unsub_ws,
        &WsClientFrame::UnsubscribeCommandOutput {
            thread_id: thread_id.clone(),
            item_id: TurnItemId::new("missing_item"),
        },
    )
    .await?;
    // Send a ping to guarantee the server processed unsubscribe before gate flip.
    send_frame(&mut unsub_ws, &WsClientFrame::Ping { ts: 1 }).await?;
    assert!(matches!(
        recv_frame(&mut unsub_ws, Duration::from_secs(5)).await?,
        WsServerFrame::Pong { ts: 1 }
    ));

    // Trigger chunk-2.
    srv.touch_gate("step2");
    let mut seq_after_step2 = initial_seq;
    for ws in [&mut op_ws, &mut ro_ws] {
        let frame = recv_frame(ws, Duration::from_secs(5)).await?;
        match frame {
            WsServerFrame::CommandOutput {
                seq,
                kind: CommandOutputKind::Append,
                text,
                truncated: false,
                running: true,
                ..
            } => {
                assert_eq!(text, "chunk-2\n");
                assert!(seq > initial_seq);
                seq_after_step2 = seq;
            }
            other => return Err(anyhow!("expected append chunk-2, got {other:?}")),
        }
    }
    expect_no_command_output(&mut unsub_ws, Duration::from_millis(150)).await?;

    // Reconnect client A at exact current head_seq: must NOT duplicate chunk-1/chunk-2.
    let mut reconnect_synced = srv.connect_ws(&ro_token).await?;
    send_frame(
        &mut reconnect_synced,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_id.clone(),
            item_id: item_id.clone(),
            after_seq: Some(seq_after_step2),
        },
    )
    .await?;
    send_frame(&mut reconnect_synced, &WsClientFrame::Ping { ts: 2 }).await?;
    assert!(matches!(
        recv_frame(&mut reconnect_synced, Duration::from_secs(5)).await?,
        WsServerFrame::Pong { ts: 2 }
    ));
    expect_no_command_output(&mut reconnect_synced, Duration::from_millis(100)).await?;

    // Reconnect client B with stale cursor (behind current head): must immediately receive replace.
    let mut reconnect_stale = srv.connect_ws(&ro_token).await?;
    send_frame(
        &mut reconnect_stale,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_id.clone(),
            item_id: item_id.clone(),
            after_seq: Some(initial_seq.saturating_sub(1)),
        },
    )
    .await?;
    match recv_frame(&mut reconnect_stale, Duration::from_secs(5)).await? {
        WsServerFrame::CommandOutput {
            kind: CommandOutputKind::Replace,
            text,
            running: true,
            truncated: false,
            ..
        } => {
            assert_eq!(text, "chunk-1\nchunk-2\n");
        }
        other => return Err(anyhow!("expected catch-up replace, got {other:?}")),
    }

    // Trigger chunk-3: reconnect_synced should receive ONLY append "chunk-3\n".
    srv.touch_gate("step3");
    match recv_frame(&mut reconnect_synced, Duration::from_secs(5)).await? {
        WsServerFrame::CommandOutput {
            seq,
            kind: CommandOutputKind::Append,
            text,
            running: true,
            truncated: false,
            ..
        } => {
            assert!(seq > seq_after_step2);
            assert_eq!(text, "chunk-3\n");
        }
        other => return Err(anyhow!("expected append chunk-3 after synced reconnect, got {other:?}")),
    }

    // Finish command: all active clients must receive terminal `replace` with `running: false`.
    srv.touch_gate("finish");
    let expected_final = "chunk-1\nchunk-2\nchunk-3\ndone\n";
    for ws in [&mut op_ws, &mut ro_ws, &mut reconnect_synced, &mut reconnect_stale] {
        loop {
            match recv_frame(ws, Duration::from_secs(5)).await? {
                WsServerFrame::CommandOutput {
                    kind: CommandOutputKind::Replace,
                    text,
                    running: false,
                    truncated: false,
                    ..
                } => {
                    assert_eq!(text, expected_final);
                    break;
                }
                WsServerFrame::CommandOutput { running: true, .. } => continue,
                other => return Err(anyhow!("expected terminal commandOutput, got {other:?}")),
            }
        }
    }

    // Reconnecting after completion sends only one terminal `replace` frame and releases.
    let mut after_done = srv.connect_ws(&ro_token).await?;
    send_frame(
        &mut after_done,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_id.clone(),
            item_id: item_id.clone(),
            after_seq: None,
        },
    )
    .await?;
    match recv_frame(&mut after_done, Duration::from_secs(5)).await? {
        WsServerFrame::CommandOutput {
            kind: CommandOutputKind::Replace,
            text,
            running: false,
            truncated: false,
            ..
        } => assert_eq!(text, expected_final),
        other => return Err(anyhow!("expected settled replace, got {other:?}")),
    }
    expect_no_command_output(&mut after_done, Duration::from_millis(120)).await?;
    assert!(srv.state.pty_manager.list_sessions(&thread_id).is_empty());

    srv.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn validation_permissions_cross_thread_isolation_and_revocation() -> Result<()> {
    let srv = TestServer::start().await?;
    let (_, ro_token) = srv.exchange_token(vec![AuthScope::OrchestrationRead], "ro")?;
    let (_, no_read_token) = srv.exchange_token(vec![AuthScope::AccessRead], "no-read")?;
    let (rev_sid, rev_token) = srv.exchange_token(vec![AuthScope::OrchestrationRead], "revocable")?;

    let (_, thread_a) = srv.create_project_and_thread("proj-a").await?;
    let (_, thread_b) = srv.create_project_and_thread("proj-b").await?;

    let user_item_id = TurnItemId::new("item_user_a");
    srv.upsert_turn_item(
        &thread_a,
        TurnItem::UserMessage {
            id: user_item_id.clone(),
            thread_id: thread_a.clone(),
            run_id: None,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            notification: None,
            sender_thread_id: None,
            text: "not a tool call".to_owned(),
            attachments: vec![],
            created_at: IsoDateTime::now(),
        },
    )?;
    let tool_b_id = TurnItemId::new("item_tool_b");
    srv.upsert_turn_item(
        &thread_b,
        make_tool_item(&thread_b, &tool_b_id, Some(json!("secret b")), ToolCallStatus::InProgress),
    )?;
    let tool_a_id = TurnItemId::new("item_tool_a");
    srv.upsert_turn_item(
        &thread_a,
        make_tool_item(&thread_a, &tool_a_id, Some(json!("start a\n")), ToolCallStatus::InProgress),
    )?;

    // 1. Missing orchestration:read scope is rejected with forbidden.
    let mut no_read_ws = srv.connect_ws(&no_read_token).await?;
    send_frame(
        &mut no_read_ws,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_a.clone(),
            item_id: tool_a_id.clone(),
            after_seq: None,
        },
    )
    .await?;
    match recv_frame(&mut no_read_ws, Duration::from_secs(5)).await? {
        WsServerFrame::Error { error, .. } => assert_eq!(error.code, "forbidden"),
        other => return Err(anyhow!("expected forbidden error, got {other:?}")),
    }

    // 2. Non-existent thread -> thread_not_found.
    let mut ro_ws = srv.connect_ws(&ro_token).await?;
    send_frame(
        &mut ro_ws,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: ThreadId::new("missing_thread"),
            item_id: tool_a_id.clone(),
            after_seq: None,
        },
    )
    .await?;
    match recv_frame(&mut ro_ws, Duration::from_secs(5)).await? {
        WsServerFrame::Error { error, .. } => assert_eq!(error.code, "thread_not_found"),
        other => return Err(anyhow!("expected thread_not_found, got {other:?}")),
    }

    // 3. Cross-thread item ID -> command_not_found (no leak).
    send_frame(
        &mut ro_ws,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_a.clone(),
            item_id: tool_b_id.clone(),
            after_seq: None,
        },
    )
    .await?;
    match recv_frame(&mut ro_ws, Duration::from_secs(5)).await? {
        WsServerFrame::Error { error, .. } => assert_eq!(error.code, "command_not_found"),
        other => return Err(anyhow!("expected cross-thread command_not_found, got {other:?}")),
    }

    // 4. Non-tool item -> invalid_command_item.
    send_frame(
        &mut ro_ws,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_a.clone(),
            item_id: user_item_id,
            after_seq: None,
        },
    )
    .await?;
    match recv_frame(&mut ro_ws, Duration::from_secs(5)).await? {
        WsServerFrame::Error { error, .. } => assert_eq!(error.code, "invalid_command_item"),
        other => return Err(anyhow!("expected invalid_command_item, got {other:?}")),
    }

    // 5. Read-only client receives ONLY tool_a updates, never tool_b updates.
    send_frame(
        &mut ro_ws,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_a.clone(),
            item_id: tool_a_id.clone(),
            after_seq: None,
        },
    )
    .await?;
    assert!(matches!(
        recv_frame(&mut ro_ws, Duration::from_secs(5)).await?,
        WsServerFrame::CommandOutput {
            ref item_id,
            ref text,
            running: true,
            ..
        } if item_id == &tool_a_id && text == "start a\n"
    ));
    srv.upsert_turn_item(
        &thread_b,
        make_tool_item(&thread_b, &tool_b_id, Some(json!("secret b updated")), ToolCallStatus::InProgress),
    )?;
    expect_no_command_output(&mut ro_ws, Duration::from_millis(120)).await?;

    // 6. Revoked session stops receiving updates and is closed with session_revoked.
    let mut rev_ws = srv.connect_ws(&rev_token).await?;
    send_frame(
        &mut rev_ws,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_a.clone(),
            item_id: tool_a_id.clone(),
            after_seq: None,
        },
    )
    .await?;
    assert!(matches!(
        recv_frame(&mut rev_ws, Duration::from_secs(5)).await?,
        WsServerFrame::CommandOutput { running: true, .. }
    ));
    {
        let mut db = srv.state.orchestrator.db().lock().unwrap();
        revoke_session(&mut db, &rev_sid)?;
    }
    srv.upsert_turn_item(
        &thread_a,
        make_tool_item(
            &thread_a,
            &tool_a_id,
            Some(json!("start a\nafter revoke\n")),
            ToolCallStatus::InProgress,
        ),
    )?;
    // rev_ws should see session_revoked error and close, not the new output.
    match recv_frame(&mut rev_ws, Duration::from_secs(5)).await? {
        WsServerFrame::Error { error, .. } => assert_eq!(error.code, "session_revoked"),
        other => return Err(anyhow!("expected session_revoked error, got {other:?}")),
    }

    srv.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn bounded_tail_truncation_coalescing_and_future_cursor_resync() -> Result<()> {
    let srv = TestServer::start().await?;
    let (_, ro_token) = srv.exchange_token(vec![AuthScope::OrchestrationRead], "viewer")?;
    let (_, thread_id) = srv.create_project_and_thread("bounded-tail").await?;
    let item_id = TurnItemId::new("item_big");

    // Seed with > 64 KiB of UTF-8 lines.
    let mut big = String::new();
    for i in 0..4_000 {
        big.push_str(&format!("line-{i:04}-数据🚀\n"));
    }
    assert!(big.len() > TAIL_LIMIT_BYTES);
    let initial_seq = srv.upsert_turn_item(
        &thread_id,
        make_tool_item(&thread_id, &item_id, Some(json!(big)), ToolCallStatus::InProgress),
    )?;

    // Future cursor must resync cleanly with a bounded `replace`.
    let mut ws = srv.connect_ws(&ro_token).await?;
    send_frame(
        &mut ws,
        &WsClientFrame::SubscribeCommandOutput {
            thread_id: thread_id.clone(),
            item_id: item_id.clone(),
            after_seq: Some(initial_seq + 999),
        },
    )
    .await?;

    match recv_frame(&mut ws, Duration::from_secs(5)).await? {
        WsServerFrame::CommandOutput {
            seq,
            kind: CommandOutputKind::Replace,
            text,
            truncated,
            running,
            ..
        } => {
            assert_eq!(seq, initial_seq);
            assert!(truncated);
            assert!(running);
            assert!(text.len() <= TAIL_LIMIT_BYTES);
            assert!(text.ends_with("line-3999-数据🚀\n"));
        }
        other => return Err(anyhow!("expected bounded truncated replace, got {other:?}")),
    }

    // Emit a rapid burst of 5 running updates; throttling must coalesce them
    // without losing the latest line.
    let mut acc = big;
    for i in 0..5 {
        acc.push_str(&format!("burst-{i}\n"));
        srv.upsert_turn_item(
            &thread_id,
            make_tool_item(&thread_id, &item_id, Some(json!(acc)), ToolCallStatus::InProgress),
        )?;
    }

    let mut burst_frames = 0;
    let mut saw_last_burst = false;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(450);
    while tokio::time::Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(rem, ws.next()).await {
            Ok(Some(Ok(Message::Text(raw)))) => {
                if let WsServerFrame::CommandOutput { text, truncated, running, .. } =
                    serde_json::from_str(raw.as_str())?
                {
                    burst_frames += 1;
                    assert!(truncated);
                    assert!(running);
                    assert!(text.len() <= TAIL_LIMIT_BYTES);
                    if text.contains("burst-4\n") {
                        saw_last_burst = true;
                    }
                }
            }
            _ => break,
        }
    }
    assert!(saw_last_burst, "coalesced burst must include latest line burst-4");
    assert!(
        burst_frames < 5,
        "expected throttled coalescing (< 5 frames), got {burst_frames}"
    );

    // Terminal update flushes immediately even inside throttle window.
    acc.push_str("FINAL-SENTINEL\n");
    srv.upsert_turn_item(
        &thread_id,
        make_tool_item(&thread_id, &item_id, Some(json!(acc)), ToolCallStatus::Completed),
    )?;
    match recv_frame(&mut ws, Duration::from_secs(2)).await? {
        WsServerFrame::CommandOutput {
            kind: CommandOutputKind::Replace,
            text,
            truncated,
            running,
            ..
        } => {
            assert!(truncated);
            assert!(!running);
            assert!(text.len() <= TAIL_LIMIT_BYTES);
            assert!(text.ends_with("FINAL-SENTINEL\n"));
        }
        other => return Err(anyhow!("expected final truncated replace, got {other:?}")),
    }

    srv.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn vcs_status_readers_share_local_changes_and_reconnect_with_fresh_snapshot() -> Result<()> {
    let srv = TestServer::start().await?;
    let (_, token) = srv.exchange_token(vec![AuthScope::OrchestrationRead], "viewer")?;
    let (_, thread_id) = srv.create_project_and_thread("vcs-status").await?;
    let root = srv._temp.path().join("vcs-status");
    for args in [
        vec!["init", "-b", "main"],
        vec![
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--allow-empty",
            "-m",
            "first",
        ],
    ] {
        assert!(
            std::process::Command::new("git")
                .args(args)
                .current_dir(&root)
                .output()?
                .status
                .success()
        );
    }
    let mut a = srv.connect_ws(&token).await?;
    let mut b = srv.connect_ws(&token).await?;
    let subscribe = |id: &str| WsClientFrame::SubscribeVcsStatus {
        thread_id: thread_id.clone(),
        subscription_id: id.into(),
    };
    let unsubscribe = |id: &str| WsClientFrame::UnsubscribeVcsStatus {
        thread_id: thread_id.clone(),
        subscription_id: id.into(),
    };
    let timeout = Duration::from_secs(5);
    send_frame(&mut a, &subscribe("a")).await?;
    send_frame(&mut b, &subscribe("b")).await?;
    for (socket, id) in [(&mut a, "a"), (&mut b, "b")] {
        let frame = recv_raw_json(socket, timeout).await?;
        assert_eq!(frame["type"], "vcsStatus", "{frame}");
        assert_eq!(frame["subscriptionId"], id);
        assert_eq!(frame["snapshot"]["status"]["branch"], "main");
        assert_eq!(frame["snapshot"]["branches"]["current"], "main");
        assert_eq!(frame["snapshot"]["checkpoints"], json!([]));
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(1200), a.next())
            .await
            .is_err()
    );
    send_frame(&mut a, &unsubscribe("a")).await?;
    send_frame(&mut b, &unsubscribe("obsolete")).await?;
    std::fs::write(root.join("new.txt"), "new")?;
    let changed = recv_raw_json(&mut b, timeout).await?;
    assert_eq!(
        changed["snapshot"]["status"]["entries"][0]["path"],
        "new.txt"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(200), a.next())
            .await
            .is_err()
    );
    // Keep b subscribed so c reconnects to an existing shared feed.
    std::fs::remove_file(root.join("new.txt"))?;
    let mut c = srv.connect_ws(&token).await?;
    send_frame(&mut c, &subscribe("c")).await?;
    let fresh = recv_raw_json(&mut c, timeout).await?;
    assert_eq!(fresh["subscriptionId"], "c");
    assert_eq!(fresh["snapshot"]["status"]["entries"], json!([]), "{fresh}");
    send_frame(
        &mut c,
        &WsClientFrame::SubscribeVcsStatus {
            thread_id: ThreadId::generate(),
            subscription_id: "missing".into(),
        },
    )
    .await?;
    let missing = recv_raw_json(&mut c, timeout).await?;
    assert_eq!(missing["type"], "error");
    b.close(None).await?;
    srv.shutdown().await;
    Ok(())
}
#[tokio::test]
async fn vcs_remote_fetch_requires_operator_and_preserves_checkout_and_fetch_head() -> Result<()> {
    use cgear_core::SettingsStore;
    use std::process::Command;
    let srv = TestServer::start().await?;
    let (_, reader) = srv.exchange_token(vec![AuthScope::OrchestrationRead], "reader")?;
    let (_, operator) = srv.exchange_token(
        vec![
            AuthScope::OrchestrationRead,
            AuthScope::OrchestrationOperate,
        ],
        "operator",
    )?;
    let (_, thread_id) = srv.create_project_and_thread("remote-watch").await?;
    let root = srv._temp.path().join("remote-watch");
    let upstream = srv._temp.path().join("upstream");
    std::fs::create_dir(&upstream)?;
    let git = |dir: &Path, args: &[&str]| -> Result<String> {
        let out = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.org"])
            .args(args)
            .output()?;
        assert!(
            out.status.success(),
            "{:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(String::from_utf8(out.stdout)?.trim().to_owned())
    };
    git(&upstream, &["init", "-b", "main"])?;
    git(&upstream, &["commit", "--allow-empty", "-m", "initial"])?;
    git(&root, &["init", "-b", "main"])?;
    git(
        &root,
        &["remote", "add", "team", upstream.to_str().unwrap()],
    )?;
    git(&root, &["fetch", "team"])?;
    git(&root, &["checkout", "-B", "main", "--track", "team/main"])?;
    let old = git(&root, &["rev-parse", "HEAD"])?;
    let fetch_head = std::fs::read(root.join(".git/FETCH_HEAD"))?;
    std::fs::write(root.join("local.txt"), "staged")?;
    git(&root, &["add", "local.txt"])?;
    git(&upstream, &["commit", "--allow-empty", "-m", "remote only"])?;
    git(&upstream, &["tag", "remote-tag"])?;
    let new = git(&upstream, &["rev-parse", "HEAD"])?;
    let settings = |interval: u64| -> Result<()> {
        let db = srv.orchestrator.db().lock().unwrap();
        let mut value = SettingsStore::get_server_settings(db.connection())?;
        value.automatic_git_fetch_interval = interval;
        SettingsStore::save_server_settings(db.connection(), &value)
    };
    let subscribe = |id: &str| WsClientFrame::SubscribeVcsStatus {
        thread_id: thread_id.clone(),
        subscription_id: id.into(),
    };
    let mut a = srv.connect_ws(&reader).await?;
    let timeout = Duration::from_secs(6);
    send_frame(&mut a, &subscribe("reader")).await?;
    assert_eq!(
        recv_raw_json(&mut a, timeout).await?["snapshot"]["status"]["behind"],
        0
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(1300), a.next())
            .await
            .is_err()
    );
    assert_eq!(git(&root, &["rev-parse", "team/main"])?, old);
    settings(0)?;
    let mut b = srv.connect_ws(&operator).await?;
    send_frame(&mut b, &subscribe("operator")).await?;
    assert_eq!(
        recv_raw_json(&mut b, timeout).await?["snapshot"]["status"]["behind"],
        0
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(1300), b.next())
            .await
            .is_err()
    );
    assert_eq!(git(&root, &["rev-parse", "team/main"])?, old);
    settings(1000)?;
    for receiver in [&mut a, &mut b] {
        let change = recv_raw_json(receiver, timeout).await?;
        assert_eq!(change["snapshot"]["status"]["behind"], 1, "{change}");
    }
    // A new remote-only branch does not affect the current branch or its counts.
    // Both sockets must still get the same invalidation without exposing remote rows.
    git(&upstream, &["branch", "background-only"])?;
    let mut revision = None;
    for receiver in [&mut a, &mut b] {
        let change = recv_raw_json(receiver, timeout).await?;
        let branches = &change["snapshot"]["branches"];
        let updated = branches["refsRevision"].as_u64().expect("missing refsRevision");
        assert_eq!(change["snapshot"]["status"]["behind"], 1);
        assert_eq!(branches["branches"].as_array().unwrap().len(), 1);
        assert_eq!(revision.get_or_insert(updated), &updated);
    }
    assert_eq!(git(&root, &["rev-parse", "team/background-only"])?, new);
    assert_eq!(git(&root, &["rev-parse", "team/main"])?, new);
    assert_eq!(git(&root, &["rev-parse", "HEAD"])?, old);
    assert_eq!(git(&root, &["status", "--porcelain"])?, "A  local.txt");
    assert_eq!(git(&root, &["tag"])?, "");
    assert_eq!(std::fs::read(root.join(".git/FETCH_HEAD"))?, fetch_head);
    send_frame(
        &mut b,
        &WsClientFrame::UnsubscribeVcsStatus {
            thread_id,
            subscription_id: "operator".into(),
        },
    )
    .await?;
    git(
        &upstream,
        &["commit", "--allow-empty", "-m", "after unsubscribe"],
    )?;
    assert!(
        tokio::time::timeout(Duration::from_secs(3), a.next())
            .await
            .is_err()
    );
    assert_eq!(git(&root, &["rev-parse", "team/main"])?, new);
    Ok(())
}

#[tokio::test]
async fn vcs_branch_observes_checkout_without_file_updates_or_detailed_subscription() -> Result<()> {
    let srv = TestServer::start().await?;
    let (_, token) = srv.exchange_token(vec![AuthScope::OrchestrationRead], "branch reader")?;
    let (_, thread_id) = srv.create_project_and_thread("branch-only").await?;
    let root = srv._temp.path().join("branch-only");
    let git = |args: &[&str]| -> Result<()> {
        let result = std::process::Command::new("git")
            .current_dir(&root)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.org"])
            .args(args)
            .output()?;
        assert!(result.status.success(), "{result:?}");
        Ok(())
    };
    git(&["init", "-b", "main"])?;
    git(&["commit", "--allow-empty", "-m", "initial"])?;
    let mut ws = srv.connect_ws(&token).await?;
    let subscribe = WsClientFrame::SubscribeVcsBranch {
        thread_id: thread_id.clone(),
        subscription_id: "toolbar".into(),
    };
    let unsubscribe = |id: &str| WsClientFrame::UnsubscribeVcsBranch {
        thread_id: thread_id.clone(),
        subscription_id: id.into(),
    };
    let timeout = Duration::from_secs(7);
    send_frame(&mut ws, &subscribe).await?;
    let first = recv_raw_json(&mut ws, timeout).await?;
    assert_eq!(first["type"], "vcsBranch");
    assert_eq!(first["subscriptionId"], "toolbar");
    assert_eq!(first["snapshot"], json!({"isRepo":true,"current":"main"}));
    send_frame(&mut ws, &unsubscribe("expired")).await?;
    git(&["switch", "-c", "feature"])?;
    assert_eq!(recv_raw_json(&mut ws, timeout).await?["snapshot"]["current"], "feature");
    std::fs::write(root.join("local.txt"), "untracked")?;
    git(&["switch", "--detach"])?;
    let detached = recv_raw_json(&mut ws, timeout).await?;
    assert_eq!(detached["snapshot"], json!({"isRepo":true,"current":null}));
    send_frame(&mut ws, &unsubscribe("toolbar")).await?;
    send_frame(&mut ws, &WsClientFrame::SubscribeVcsStatus {
        thread_id: thread_id.clone(),
        subscription_id: "detail".into(),
    }).await?;
    assert_eq!(recv_raw_json(&mut ws, timeout).await?["type"], "vcsStatus");
    git(&["switch", "main"])?;
    let detail = recv_raw_json(&mut ws, timeout).await?;
    assert_eq!(detail["type"], "vcsStatus");
    assert_eq!(detail["snapshot"]["status"]["branch"], "main");
    srv.shutdown().await;
    Ok(())
}
