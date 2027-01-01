use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use cgear_contracts::settings::{McpServerConfig, McpTransport};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use tracing::debug;

pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const DEFAULT_INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
/// Caps a single LF-delimited JSONL frame so malformed stdout cannot exhaust memory.
pub const MAX_CODEX_RECORD_BYTES: usize = 32 * 1024 * 1024;
pub const CGEAR_MCP_URL_ENV: &str = "CGEAR_MCP_URL";
pub const CGEAR_MCP_BEARER_TOKEN_ENV: &str = "CGEAR_MCP_BEARER_TOKEN";
pub const CODEX_CLIENT_NAME: &str = "c-gear";
pub const CODEX_CLIENT_VERSION: &str = "0.1.0";

const TERMINATION_GRACE: Duration = Duration::from_secs(1);
const TERMINATION_POLL_INTERVAL: Duration = Duration::from_millis(20);
const STDOUT_CLOSE_EXIT_WAIT: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, PartialEq)]
pub enum CodexRpcError {
    Spawn(String),
    Write(String),
    Read(String),
    Timeout {
        method: String,
        timeout_ms: u64,
    },
    Remote {
        method: String,
        code: i64,
        message: String,
        data: Option<Value>,
    },
    Protocol(String),
    Closed(String),
}

impl fmt::Display for CodexRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Spawn(detail) => write!(f, "Codex RPC spawn failed: {detail}"),
            Self::Write(detail) => write!(f, "Codex RPC write failed: {detail}"),
            Self::Read(detail) => write!(f, "Codex RPC read failed: {detail}"),
            Self::Timeout { method, timeout_ms } => {
                write!(f, "Codex RPC {method} timed out after {timeout_ms}ms")
            }
            Self::Remote {
                method,
                code,
                message,
                ..
            } => write!(f, "Codex RPC {method} failed ({code}): {message}"),
            Self::Protocol(detail) => write!(f, "Codex RPC protocol error: {detail}"),
            Self::Closed(detail) => write!(f, "Codex RPC transport closed: {detail}"),
        }
    }
}

impl std::error::Error for CodexRpcError {}

/// An unsolicited JSON-RPC message sent by `codex app-server`.
#[derive(Debug, Clone, PartialEq)]
pub enum CodexRpcIncoming {
    Notification {
        method: String,
        params: Value,
    },
    Request {
        id: Value,
        method: String,
        params: Value,
    },
}

/// Builds the `initialize` request parameters sent after spawning `codex app-server`.
pub fn build_initialize_params() -> Value {
    json!({
        "clientInfo": {
            "name": CODEX_CLIENT_NAME,
            "version": CODEX_CLIENT_VERSION,
        },
        "capabilities": {
            "experimentalApi": true,
        },
    })
}

/// Builds `-c` config override flags to attach c-gear's MCP server when
/// both `CGEAR_MCP_URL` and `CGEAR_MCP_BEARER_TOKEN` are present and non-empty.
pub fn build_mcp_config_args(env: &BTreeMap<String, String>) -> Vec<String> {
    let url = env
        .get(CGEAR_MCP_URL_ENV)
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let token = env
        .get(CGEAR_MCP_BEARER_TOKEN_ENV)
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (Some(url), Some(_token)) = (url, token) else {
        return Vec::new();
    };

    let quoted_url = serde_json::to_string(url).unwrap_or_else(|_| format!("\"{url}\""));
    vec![
        "-c".to_owned(),
        format!("mcp_servers.cgear.url={quoted_url}"),
        "-c".to_owned(),
        format!("mcp_servers.cgear.bearer_token_env_var={CGEAR_MCP_BEARER_TOKEN_ENV}"),
    ]
}

fn sanitize_mcp_key(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn quoted_toml_string(value: &str) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"")))
}

/// Builds `-c` config override flags for user-configured custom MCP servers.
/// Skips disabled servers and any sanitized key that would overwrite built-in `cgear`.
pub fn build_extra_mcp_config_args(servers: &[McpServerConfig]) -> Vec<String> {
    let mut args = Vec::new();
    for server in servers {
        if !server.enabled {
            continue;
        }
        let key = sanitize_mcp_key(server.name.trim());
        if key.is_empty() || key == "cgear" {
            continue;
        }
        match &server.transport {
            McpTransport::Http { url, headers } => {
                args.push("-c".to_owned());
                args.push(format!(
                    "mcp_servers.{key}.url={}",
                    quoted_toml_string(url)
                ));
                for (header, value) in headers {
                    let header_key = sanitize_mcp_key(header.trim());
                    if header_key.is_empty() {
                        continue;
                    }
                    args.push("-c".to_owned());
                    args.push(format!(
                        "mcp_servers.{key}.http_headers.{header_key}={}",
                        quoted_toml_string(value)
                    ));
                }
            }
            McpTransport::Stdio {
                command,
                args: command_args,
                env,
            } => {
                args.push("-c".to_owned());
                args.push(format!(
                    "mcp_servers.{key}.command={}",
                    quoted_toml_string(command)
                ));
                let args_json =
                    serde_json::to_string(command_args).unwrap_or_else(|_| "[]".to_owned());
                args.push("-c".to_owned());
                args.push(format!("mcp_servers.{key}.args={args_json}"));
                for (env_key, env_value) in env {
                    let env_key = sanitize_mcp_key(env_key.trim());
                    if env_key.is_empty() {
                        continue;
                    }
                    args.push("-c".to_owned());
                    args.push(format!(
                        "mcp_servers.{key}.env.{env_key}={}",
                        quoted_toml_string(env_value)
                    ));
                }
            }
        }
    }
    args
}

/// Strict LF-delimited JSONL framer.
///
/// Splits only on `0x0A` (`\n`) and strips a single trailing `0x0D` (`\r`).
/// Never splits on Unicode line separators U+2028 or U+2029.
#[derive(Debug)]
pub struct JsonlFramer {
    max_line_bytes: usize,
    buffer: Vec<u8>,
    dropping: bool,
}

impl JsonlFramer {
    pub fn new(max_line_bytes: usize) -> Self {
        Self {
            max_line_bytes,
            buffer: Vec::new(),
            dropping: false,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        let mut start = 0;
        while start < chunk.len() {
            let rel_nl = chunk[start..].iter().position(|&b| b == b'\n');
            let end = rel_nl.map_or(chunk.len(), |i| start + i);
            let slice = &chunk[start..end];

            if !self.dropping {
                if self.buffer.len() + slice.len() > self.max_line_bytes {
                    self.buffer.clear();
                    self.dropping = true;
                } else {
                    self.buffer.extend_from_slice(slice);
                }
            }

            let Some(offset) = rel_nl else {
                break;
            };

            if self.dropping {
                self.dropping = false;
            } else if !self.buffer.is_empty() {
                if self.buffer.last() == Some(&b'\r') {
                    self.buffer.pop();
                }
                if !self.buffer.is_empty() {
                    lines.push(String::from_utf8_lossy(&self.buffer).into_owned());
                }
                self.buffer.clear();
            }

            start = start + offset + 1;
        }
        lines
    }

    pub fn flush(&mut self) -> Vec<String> {
        self.push(b"\n")
    }
}

#[derive(Debug, Clone)]
pub struct CodexRpcSpawnOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub max_line_bytes: usize,
}

impl CodexRpcSpawnOptions {
    pub fn new(command: impl Into<String>, args: Vec<String>) -> Self {
        Self {
            command: command.into(),
            args,
            cwd: None,
            env: BTreeMap::new(),
            max_line_bytes: MAX_CODEX_RECORD_BYTES,
        }
    }
}

struct PendingRequest {
    method: String,
    tx: oneshot::Sender<Result<Value, CodexRpcError>>,
}

struct TransportState {
    next_request_id: u64,
    pending: HashMap<String, PendingRequest>,
    down: Option<CodexRpcError>,
    diagnosing_stdout_close: bool,
}

impl TransportState {
    fn fail_transport(&mut self, err: CodexRpcError) -> bool {
        if self.down.is_some() {
            return false;
        }
        self.down = Some(err.clone());
        for (_, pending) in self.pending.drain() {
            let _ = pending.tx.send(Err(err.clone()));
        }
        true
    }
}

pub struct CodexRpcConnection {
    pid: Option<u32>,
    outgoing: mpsc::UnboundedSender<Vec<u8>>,
    state: Arc<Mutex<TransportState>>,
    down_rx: watch::Receiver<Option<CodexRpcError>>,
    exit_rx: watch::Receiver<Option<Option<i32>>>,
    terminated: Arc<AtomicBool>,
}

// Public RPC users receive the complete original record. The adapter only
// consumes these fields on the token path; other messages use normal routing.
pub(crate) trait Incoming: From<CodexRpcIncoming> + Send + 'static {
    fn parse_delta(_line: &[u8]) -> Option<Self> {
        None
    }
}
impl Incoming for CodexRpcIncoming {}

pub(crate) enum AdapterEvent {
    Delta {
        item_id: String,
        reasoning: bool,
        delta: String,
    },
    Other(CodexRpcIncoming),
}

impl From<CodexRpcIncoming> for AdapterEvent {
    fn from(value: CodexRpcIncoming) -> Self {
        Self::Other(value)
    }
}

impl Incoming for AdapterEvent {
    fn parse_delta(line: &[u8]) -> Option<Self> {
        #[derive(serde::Deserialize)]
        struct Notification<'a> {
            method: &'a str,
            // A non-null id belongs to a request, never a notification.
            id: Option<()>,
            params: Chunk,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Chunk {
            item_id: String,
            delta: String,
        }
        let notification: Notification = serde_json::from_slice(line).ok()?;
        let reasoning = match (notification.id, notification.method) {
            (None, "item/agentMessage/delta") => false,
            (None, "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta") => true,
            _ => return None,
        };
        let Chunk { item_id, delta } = notification.params;
        Some(Self::Delta {
            item_id,
            reasoning,
            delta,
        })
    }
}

impl CodexRpcConnection {
    pub async fn spawn(
        options: CodexRpcSpawnOptions,
    ) -> Result<(Self, mpsc::UnboundedReceiver<CodexRpcIncoming>), CodexRpcError> {
        Self::spawn_for(options).await
    }

    pub(crate) async fn spawn_for<T: Incoming>(
        options: CodexRpcSpawnOptions,
    ) -> Result<(Self, mpsc::UnboundedReceiver<T>), CodexRpcError> {
        let mut cmd = Command::new(&options.command);
        cmd.args(&options.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(cwd) = &options.cwd {
            cmd.current_dir(cwd);
        }
        if !options.env.is_empty() {
            cmd.envs(&options.env);
        }

        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().map_err(|err| {
            CodexRpcError::Spawn(format!("failed to spawn '{}': {err}", options.command))
        })?;

        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| CodexRpcError::Spawn("missing child stdin pipe".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| CodexRpcError::Spawn("missing child stdout pipe".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| CodexRpcError::Spawn("missing child stderr pipe".into()))?;

        let (outgoing_tx, mut outgoing_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (incoming_tx, incoming_rx) = mpsc::unbounded_channel::<T>();
        let (down_tx, down_rx) = watch::channel::<Option<CodexRpcError>>(None);
        let (exit_tx, exit_rx) = watch::channel::<Option<Option<i32>>>(None);

        let state = Arc::new(Mutex::new(TransportState {
            next_request_id: 1,
            pending: HashMap::new(),
            down: None,
            diagnosing_stdout_close: false,
        }));

        tokio::spawn(watch_child_exit(child, exit_tx));
        tokio::spawn(drain_stderr(stderr));

        let reader_state = Arc::clone(&state);
        let reader_down_tx = down_tx.clone();
        let reader_exit_rx = exit_rx.clone();
        let max_line_bytes = options.max_line_bytes;
        tokio::spawn(async move {
            read_stdout(
                stdout,
                max_line_bytes,
                reader_state,
                reader_down_tx,
                reader_exit_rx,
                incoming_tx,
            )
            .await;
        });

        let writer_state = Arc::clone(&state);
        let writer_down_tx = down_tx;
        tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(frame) = outgoing_rx.recv().await {
                if let Err(err) = stdin.write_all(&frame).await {
                    let mut st = writer_state.lock().await;
                    if !st.diagnosing_stdout_close {
                        let rpc_err = CodexRpcError::Write(err.to_string());
                        if st.fail_transport(rpc_err.clone()) {
                            let _ = writer_down_tx.send(Some(rpc_err));
                        }
                    }
                    break;
                }
                if let Err(err) = stdin.flush().await {
                    let mut st = writer_state.lock().await;
                    if !st.diagnosing_stdout_close {
                        let rpc_err = CodexRpcError::Write(err.to_string());
                        if st.fail_transport(rpc_err.clone()) {
                            let _ = writer_down_tx.send(Some(rpc_err));
                        }
                    }
                    break;
                }
            }
        });

        Ok((
            Self {
                pid,
                outgoing: outgoing_tx,
                state,
                down_rx,
                exit_rx,
                terminated: Arc::new(AtomicBool::new(false)),
            },
            incoming_rx,
        ))
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub async fn exit_code(&self) -> Option<i32> {
        let mut rx = self.exit_rx.clone();
        loop {
            if let Some(code) = *rx.borrow() {
                return code;
            }
            if rx.changed().await.is_err() {
                return None;
            }
        }
    }

    /// Runs the `initialize` → `initialized` Codex app-server handshake.
    pub async fn initialize(&self, timeout: Duration) -> Result<Value, CodexRpcError> {
        let result = self
            .request_with_timeout("initialize", build_initialize_params(), timeout)
            .await?;
        self.notify("initialized", Value::Object(serde_json::Map::new()))
            .await?;
        Ok(result)
    }

    async fn send_raw(&self, message: Value) -> Result<(), CodexRpcError> {
        if let Some(err) = self.state.lock().await.down.clone() {
            return Err(err);
        }
        let mut bytes =
            serde_json::to_vec(&message).map_err(|err| CodexRpcError::Protocol(err.to_string()))?;
        bytes.push(b'\n');
        self.outgoing.send(bytes).map_err(|_| {
            self.down_rx
                .borrow()
                .clone()
                .unwrap_or_else(|| CodexRpcError::Closed("codex stdin writer closed".into()))
        })
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, CodexRpcError> {
        self.request_with_timeout(method, params, DEFAULT_REQUEST_TIMEOUT)
            .await
    }

    pub async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CodexRpcError> {
        let (tx, rx) = oneshot::channel();
        let (id_num, id_key) = {
            let mut st = self.state.lock().await;
            if let Some(err) = st.down.clone() {
                return Err(err);
            }
            let id_num = st.next_request_id;
            st.next_request_id += 1;
            let id_key = id_num.to_string();
            st.pending.insert(
                id_key.clone(),
                PendingRequest {
                    method: method.to_owned(),
                    tx,
                },
            );
            (id_num, id_key)
        };

        let message = json!({
            "jsonrpc": "2.0",
            "id": id_num,
            "method": method,
            "params": params,
        });

        if let Err(err) = self.send_raw(message).await {
            self.state.lock().await.pending.remove(&id_key);
            return Err(err);
        }

        let mut down_rx = self.down_rx.clone();
        let wait_fut = async {
            tokio::select! {
                res = rx => res.unwrap_or_else(|_| Err(CodexRpcError::Closed("response channel dropped".into()))),
                _ = async {
                    loop {
                        if down_rx.borrow().is_some() {
                            break;
                        }
                        if down_rx.changed().await.is_err() {
                            break;
                        }
                    }
                } => {
                    Err(down_rx.borrow().clone().unwrap_or_else(|| CodexRpcError::Closed("codex transport closed".into())))
                }
            }
        };

        match tokio::time::timeout(timeout, wait_fut).await {
            Ok(res) => res,
            Err(_) => {
                self.state.lock().await.pending.remove(&id_key);
                Err(CodexRpcError::Timeout {
                    method: method.to_owned(),
                    timeout_ms: timeout.as_millis() as u64,
                })
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), CodexRpcError> {
        let message = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.send_raw(message).await
    }

    pub async fn respond(&self, id: &Value, result: Value) -> Result<(), CodexRpcError> {
        let message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        });
        self.send_raw(message).await
    }

    pub async fn respond_error(
        &self,
        id: &Value,
        code: i64,
        message: &str,
    ) -> Result<(), CodexRpcError> {
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message,
            },
        });
        self.send_raw(payload).await
    }

    /// Gracefully terminates the Codex process group (idempotent).
    pub async fn terminate(&self) {
        if self.terminated.swap(true, Ordering::SeqCst) {
            return;
        }

        {
            let mut st = self.state.lock().await;
            st.fail_transport(CodexRpcError::Closed("codex process was stopped".into()));
        }

        let Some(pid) = self.pid else {
            return;
        };
        if self.exit_rx.borrow().is_some() {
            return;
        }

        #[cfg(unix)]
        {
            if !signal_process_group(pid, libc::SIGTERM) {
                return;
            }
            let deadline = tokio::time::Instant::now() + TERMINATION_GRACE;
            while tokio::time::Instant::now() < deadline {
                if self.exit_rx.borrow().is_some() || !process_group_alive(pid) {
                    return;
                }
                tokio::time::sleep(TERMINATION_POLL_INTERVAL).await;
            }
            // Re-check exit state before SIGKILL to avoid signaling a recycled pgid.
            if self.exit_rx.borrow().is_none() && process_group_alive(pid) {
                let _ = signal_process_group(pid, libc::SIGKILL);
            }
        }

        #[cfg(not(unix))]
        {
            let _ = pid;
        }
    }
}

impl Drop for CodexRpcConnection {
    fn drop(&mut self) {
        if let Ok(mut st) = self.state.try_lock() {
            st.fail_transport(CodexRpcError::Closed("codex connection dropped".into()));
        }
        if !self.terminated.swap(true, Ordering::SeqCst)
            && self.exit_rx.borrow().is_none()
            && let Some(pid) = self.pid
        {
            #[cfg(unix)]
            {
                let _ = signal_process_group(pid, libc::SIGTERM);
            }
            #[cfg(not(unix))]
            {
                let _ = pid;
            }
        }
    }
}

async fn watch_child_exit(mut child: Child, exit_tx: watch::Sender<Option<Option<i32>>>) {
    let code = match child.wait().await {
        Ok(status) => status.code(),
        Err(err) => {
            debug!("codex wait error: {err}");
            None
        }
    };
    let _ = exit_tx.send(Some(code));
}

async fn drain_stderr(mut stderr: tokio::process::ChildStderr) {
    let mut buf = [0u8; 4096];
    while let Ok(n) = stderr.read(&mut buf).await {
        if n == 0 {
            break;
        }
        debug!(stderr_bytes = n, "codex stderr");
    }
}

async fn read_stdout<T: Incoming>(
    mut stdout: tokio::process::ChildStdout,
    max_line_bytes: usize,
    state: Arc<Mutex<TransportState>>,
    down_tx: watch::Sender<Option<CodexRpcError>>,
    mut exit_rx: watch::Receiver<Option<Option<i32>>>,
    incoming_tx: mpsc::UnboundedSender<T>,
) {
    let mut framer = JsonlFramer::new(max_line_bytes);
    let mut buf = [0u8; 16 * 1024];

    loop {
        match stdout.read(&mut buf).await {
            Ok(0) => {
                let flushed = framer.flush();
                route_lines(flushed, &state, &incoming_tx).await;
                break;
            }
            Ok(n) => {
                let lines = framer.push(&buf[..n]);
                route_lines(lines, &state, &incoming_tx).await;
            }
            Err(err) => {
                let rpc_err = CodexRpcError::Read(err.to_string());
                let mut st = state.lock().await;
                if st.fail_transport(rpc_err.clone()) {
                    let _ = down_tx.send(Some(rpc_err));
                }
                return;
            }
        }
    }

    {
        state.lock().await.diagnosing_stdout_close = true;
    }

    let maybe_code = if let Some(code) = *exit_rx.borrow() {
        code
    } else {
        tokio::time::timeout(STDOUT_CLOSE_EXIT_WAIT, async {
            loop {
                if let Some(code) = *exit_rx.borrow() {
                    return code;
                }
                if exit_rx.changed().await.is_err() {
                    return None;
                }
            }
        })
        .await
        .unwrap_or_default()
    };

    let detail = match maybe_code {
        Some(code) => format!("codex process exited with code {code}"),
        None => "codex process closed stdout".to_owned(),
    };
    let rpc_err = CodexRpcError::Closed(detail);
    let mut st = state.lock().await;
    if st.fail_transport(rpc_err.clone()) {
        let _ = down_tx.send(Some(rpc_err));
    }
}

async fn route_lines<T: Incoming>(
    lines: Vec<String>,
    state: &Arc<Mutex<TransportState>>,
    incoming_tx: &mpsc::UnboundedSender<T>,
) {
    for line in lines {
        if let Some(event) = T::parse_delta(line.as_bytes()) {
            let _ = incoming_tx.send(event);
            continue;
        }
        let Ok(mut record) = serde_json::from_slice::<Value>(line.as_bytes()) else {
            debug!(line_len = line.len(), "dropping non-JSON codex stdout line");
            continue;
        };
        let Some(obj) = record.as_object_mut() else {
            continue;
        };

        let has_method = obj.get("method").and_then(Value::as_str).is_some();
        let has_id = obj
            .get("id")
            .is_some_and(|v| v.is_string() || v.is_number());

        match (has_method, has_id) {
            // Incoming server request (approvals, user input, etc.)
            (true, true) => {
                let Some(Value::String(method)) = obj.remove("method") else {
                    continue;
                };
                let id = obj.remove("id").unwrap_or(Value::Null);
                let params = obj.remove("params").unwrap_or(Value::Null);
                let _ = incoming_tx.send(CodexRpcIncoming::Request { id, method, params }.into());
            }
            // Incoming server notification
            (true, false) => {
                let Some(Value::String(method)) = obj.remove("method") else {
                    continue;
                };
                let params = obj.remove("params").unwrap_or(Value::Null);
                let _ = incoming_tx.send(CodexRpcIncoming::Notification { method, params }.into());
            }
            // Response to a client request
            (false, true) => {
                let id_key = match obj.get("id") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => continue,
                };
                let pending = state.lock().await.pending.remove(&id_key);
                let Some(pending) = pending else {
                    continue;
                };
                if let Some(err) = obj.get_mut("error").and_then(Value::as_object_mut) {
                    let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32000);
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown error")
                        .to_owned();
                    let data = err.remove("data");
                    let _ = pending.tx.send(Err(CodexRpcError::Remote {
                        method: pending.method,
                        code,
                        message,
                        data,
                    }));
                } else {
                    let result = obj.remove("result").unwrap_or(Value::Null);
                    let _ = pending.tx.send(Ok(result));
                }
            }
            (false, false) => {
                debug!("ignoring codex stdout JSON object without method or id");
            }
        }
    }
}

#[cfg(unix)]
fn signal_process_group(pid: u32, signal: libc::c_int) -> bool {
    let Ok(pgid) = i32::try_from(pid) else {
        return false;
    };
    if pgid <= 0 {
        return false;
    }
    // SAFETY: kill(-pgid, signal) signals the child's own process group (created via process_group(0)).
    unsafe { libc::kill(-pgid, signal) == 0 }
}

#[cfg(unix)]
fn process_group_alive(pid: u32) -> bool {
    signal_process_group(pid, 0)
}

#[test]
fn typed_notifications_keep_request_ids_on_the_rpc_path() {
    let event = AdapterEvent::parse_delta(
        br#"{"method":"item/agentMessage/delta","params":{"itemId":"x","delta":"a\nb"}}"#,
    );
    assert!(
        matches!(event, Some(AdapterEvent::Delta { item_id, reasoning: false, delta }) if item_id == "x" && delta == "a\nb")
    );
    assert!(
        AdapterEvent::parse_delta(
            br#"{"id":3,"method":"item/agentMessage/delta","params":{"itemId":"x","delta":"hi"}}"#
        )
        .is_none()
    );
}
