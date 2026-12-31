use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use tracing::debug;

pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Caps a single LF-delimited JSONL frame so malformed stdout cannot exhaust memory.
pub const MAX_ACP_RECORD_BYTES: usize = 16 * 1024 * 1024;
const DROPPED_RECORD_HEAD_BYTES: usize = 256;
const TERMINATION_GRACE: Duration = Duration::from_secs(1);
const TERMINATION_POLL_INTERVAL: Duration = Duration::from_millis(20);
const STDOUT_CLOSE_EXIT_WAIT: Duration = Duration::from_millis(250);
const ACP_ERROR_DETAIL_MAX_CHARS: usize = 400;

/// Environment variables stripped when isolating an Antigravity profile directory.
/// Matches `removedEnvironmentKeys` in T3 Code's `antigravityAuthSupport.ts`.
const REMOVED_ENV_KEYS: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "BROWSER",
    "PYTHONUNBUFFERED",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpRpcError {
    Spawn(String),
    Write(String),
    Read(String),
    Timeout {
        operation: String,
        timeout_ms: u64,
    },
    Remote {
        operation: String,
        code: Option<i64>,
        detail: String,
    },
    Protocol(String),
    Closed(String),
}

impl fmt::Display for AcpRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Spawn(detail) => write!(f, "Antigravity ACP spawn failed: {detail}"),
            Self::Write(detail) => write!(f, "Antigravity ACP write failed: {detail}"),
            Self::Read(detail) => write!(f, "Antigravity ACP read failed: {detail}"),
            Self::Timeout {
                operation,
                timeout_ms,
            } => write!(
                f,
                "Antigravity ACP {operation} timed out after {timeout_ms}ms"
            ),
            Self::Remote {
                operation,
                code,
                detail,
            } => match code {
                Some(code) => write!(f, "Antigravity ACP {operation} failed ({code}): {detail}"),
                None => write!(f, "Antigravity ACP {operation} failed: {detail}"),
            },
            Self::Protocol(detail) => write!(f, "Antigravity ACP protocol error: {detail}"),
            Self::Closed(detail) => write!(f, "Antigravity ACP transport closed: {detail}"),
        }
    }
}

impl std::error::Error for AcpRpcError {}

/// Incoming server-initiated ACP JSON-RPC 2.0 message.
#[derive(Debug, Clone, PartialEq)]
pub enum AcpIncomingEvent {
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

pub fn json_str<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.as_object()?.get(key)?.as_str()
}

pub fn json_i64(input: &Value, key: &str) -> Option<i64> {
    input.as_object()?.get(key)?.as_i64()
}

pub fn json_i32(input: &Value, key: &str) -> Option<i32> {
    let val = json_i64(input, key)?;
    i32::try_from(val).ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DroppedAcpRecord {
    pub byte_len: usize,
    pub head: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct FramedBatch {
    pub lines: Vec<String>,
    pub dropped: Vec<DroppedAcpRecord>,
}

/// Strict LF-delimited JSONL framer matching ACP stdio framing.
#[derive(Debug)]
pub struct JsonlFramer {
    max_line_bytes: usize,
    buffer: Vec<u8>,
    dropping: bool,
    dropped_len: usize,
    dropped_head: Vec<u8>,
}

impl JsonlFramer {
    pub fn new(max_line_bytes: usize) -> Self {
        Self {
            max_line_bytes,
            buffer: Vec::new(),
            dropping: false,
            dropped_len: 0,
            dropped_head: Vec::new(),
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> FramedBatch {
        let mut batch = FramedBatch::default();
        let mut start = 0;
        while start < chunk.len() {
            let rel_nl = chunk[start..].iter().position(|&b| b == b'\n');
            let end = rel_nl.map_or(chunk.len(), |i| start + i);
            let slice = &chunk[start..end];

            if !self.dropping {
                if self.buffer.len() + slice.len() > self.max_line_bytes {
                    self.dropped_len = self.buffer.len() + slice.len();
                    self.dropped_head.clear();
                    let from_buf = self.buffer.len().min(DROPPED_RECORD_HEAD_BYTES);
                    self.dropped_head.extend_from_slice(&self.buffer[..from_buf]);
                    let rem = DROPPED_RECORD_HEAD_BYTES.saturating_sub(self.dropped_head.len());
                    let from_slice = slice.len().min(rem);
                    self.dropped_head.extend_from_slice(&slice[..from_slice]);
                    self.buffer.clear();
                    self.dropping = true;
                } else {
                    self.buffer.extend_from_slice(slice);
                }
            } else {
                self.dropped_len += slice.len();
            }

            let Some(offset) = rel_nl else {
                break;
            };

            if self.dropping {
                let head = String::from_utf8_lossy(&self.dropped_head).into_owned();
                batch.dropped.push(DroppedAcpRecord {
                    byte_len: self.dropped_len,
                    head,
                });
                self.dropped_head.clear();
                self.dropped_len = 0;
                self.dropping = false;
            } else if !self.buffer.is_empty() {
                if self.buffer.last() == Some(&b'\r') {
                    self.buffer.pop();
                }
                if !self.buffer.is_empty() {
                    let line = String::from_utf8_lossy(&self.buffer).into_owned();
                    batch.lines.push(line);
                }
                self.buffer.clear();
            }

            start = start + offset + 1;
        }
        batch
    }

    pub fn flush(&mut self) -> FramedBatch {
        self.push(b"\n")
    }
}

#[derive(Debug, Clone)]
pub struct AcpRpcSpawnOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub env_remove: Vec<String>,
    pub max_line_bytes: usize,
}

impl AcpRpcSpawnOptions {
    pub fn new(command: impl Into<String>, args: Vec<String>) -> Self {
        Self {
            command: command.into(),
            args,
            cwd: None,
            env: BTreeMap::new(),
            env_remove: Vec::new(),
            max_line_bytes: MAX_ACP_RECORD_BYTES,
        }
    }
}

/// Builds `agy acp` spawn options matching T3 Code's `buildAntigravityAcpSpawnInput`.
pub fn build_antigravity_acp_spawn_options(
    binary_path: impl Into<String>,
    gemini_dir: Option<&PathBuf>,
    log_file: Option<&PathBuf>,
    extra_args: &[String],
    cwd: Option<PathBuf>,
    env_overrides: &BTreeMap<String, String>,
) -> AcpRpcSpawnOptions {
    let mut args = vec!["acp".to_owned()];
    if let Some(dir) = gemini_dir {
        args.push("--gemini-dir".to_owned());
        args.push(dir.to_string_lossy().into_owned());
        args.push("--app-data-dir".to_owned());
        args.push("antigravity-acp".to_owned());
    }
    if let Some(log) = log_file {
        args.push("--log-file".to_owned());
        args.push(log.to_string_lossy().into_owned());
    }
    args.extend(extra_args.iter().cloned());

    let mut env_remove = Vec::new();
    let mut env = BTreeMap::new();

    if let Some(dir) = gemini_dir {
        env_remove.extend(REMOVED_ENV_KEYS.iter().map(|k| (*k).to_owned()));
        env.insert("GEMINI_HOME".to_owned(), dir.to_string_lossy().into_owned());
        env.insert("AGY_ACP_FORCE_FILE_STORAGE".to_owned(), "1".to_owned());
        env.insert("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_owned(), "1".to_owned());
        if !env_overrides.contains_key("SSH_CONNECTION")
            && std::env::var_os("SSH_CONNECTION").is_none()
        {
            env.insert("SSH_CONNECTION".to_owned(), "127.0.0.1 0 127.0.0.1 0".to_owned());
        }
    }

    env.insert("AGY_CLI_DISABLE_AUTO_UPDATE".to_owned(), "true".to_owned());
    env.insert("PYTHONUNBUFFERED".to_owned(), "1".to_owned());

    if std::env::var_os("SSL_CERT_FILE").is_none()
        && std::env::var_os("SSL_CERT_DIR").is_none()
        && !env_overrides.contains_key("SSL_CERT_FILE")
        && !env_overrides.contains_key("SSL_CERT_DIR")
        && let Some(ca_bundle) = resolve_linux_ca_bundle()
    {
        env.insert("SSL_CERT_FILE".to_owned(), ca_bundle);
    }

    for (key, value) in env_overrides {
        env.insert(key.clone(), value.clone());
    }

    AcpRpcSpawnOptions {
        command: binary_path.into(),
        args,
        cwd,
        env,
        env_remove,
        max_line_bytes: MAX_ACP_RECORD_BYTES,
    }
}

fn resolve_linux_ca_bundle() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let nix = std::env::var("NIX_SSL_CERT_FILE").ok();
    let candidates = [
        nix.as_deref(),
        Some("/etc/ssl/certs/ca-bundle.crt"),
        Some("/etc/ssl/certs/ca-certificates.crt"),
        Some("/etc/pki/tls/certs/ca-bundle.crt"),
        Some("/etc/ssl/cert.pem"),
    ];
    for candidate in candidates.into_iter().flatten() {
        let path = std::path::Path::new(candidate);
        if path.is_absolute() && path.exists() {
            return Some(candidate.to_owned());
        }
    }
    None
}

struct PendingRequest {
    operation: String,
    tx: oneshot::Sender<Result<Value, AcpRpcError>>,
}

struct TransportState {
    next_request_id: u64,
    pending: HashMap<String, PendingRequest>,
    down: Option<AcpRpcError>,
    diagnosing_stdout_close: bool,
}

impl TransportState {
    fn fail_transport(&mut self, err: AcpRpcError) -> bool {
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

pub struct AcpRpcConnection {
    pid: Option<u32>,
    outgoing: mpsc::UnboundedSender<Vec<u8>>,
    state: Arc<Mutex<TransportState>>,
    down_rx: watch::Receiver<Option<AcpRpcError>>,
    exit_rx: watch::Receiver<Option<Option<i32>>>,
    terminated: Arc<Mutex<bool>>,
}

impl AcpRpcConnection {
    pub async fn spawn(
        options: AcpRpcSpawnOptions,
    ) -> Result<(Self, mpsc::UnboundedReceiver<AcpIncomingEvent>), AcpRpcError> {
        let mut cmd = Command::new(&options.command);
        cmd.args(&options.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(cwd) = &options.cwd {
            cmd.current_dir(cwd);
        }
        for key in &options.env_remove {
            cmd.env_remove(key);
        }
        if !options.env.is_empty() {
            cmd.envs(&options.env);
        }

        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                AcpRpcError::Spawn(format!(
                    "Antigravity CLI (`{}`) is not installed or not on PATH: {err}",
                    options.command
                ))
            } else {
                AcpRpcError::Spawn(format!("failed to spawn '{}': {err}", options.command))
            }
        })?;

        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AcpRpcError::Spawn("missing child stdin pipe".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AcpRpcError::Spawn("missing child stdout pipe".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| AcpRpcError::Spawn("missing child stderr pipe".into()))?;

        let (outgoing_tx, mut outgoing_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (events_tx, events_rx) = mpsc::unbounded_channel::<AcpIncomingEvent>();
        let (down_tx, down_rx) = watch::channel::<Option<AcpRpcError>>(None);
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
                events_tx,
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
                        let rpc_err = AcpRpcError::Write(err.to_string());
                        if st.fail_transport(rpc_err.clone()) {
                            let _ = writer_down_tx.send(Some(rpc_err));
                        }
                    }
                    break;
                }
                if let Err(err) = stdin.flush().await {
                    let mut st = writer_state.lock().await;
                    if !st.diagnosing_stdout_close {
                        let rpc_err = AcpRpcError::Write(err.to_string());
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
                terminated: Arc::new(Mutex::new(false)),
            },
            events_rx,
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

    async fn send_raw(&self, record: Value) -> Result<(), AcpRpcError> {
        if let Some(err) = self.state.lock().await.down.clone() {
            return Err(err);
        }
        let mut bytes =
            serde_json::to_vec(&record).map_err(|err| AcpRpcError::Protocol(err.to_string()))?;
        bytes.push(b'\n');
        self.outgoing.send(bytes).map_err(|_| {
            self.down_rx
                .borrow()
                .clone()
                .unwrap_or_else(|| AcpRpcError::Closed("agy stdin writer closed".into()))
        })
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), AcpRpcError> {
        self.send_raw(json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await
    }

    pub async fn respond(&self, id: Value, result: Value) -> Result<(), AcpRpcError> {
        self.send_raw(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
        .await
    }

    pub async fn respond_error(
        &self,
        id: Value,
        code: i64,
        message: &str,
    ) -> Result<(), AcpRpcError> {
        self.send_raw(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message,
            },
        }))
        .await
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, AcpRpcError> {
        self.request_with_timeout(method, params, DEFAULT_REQUEST_TIMEOUT)
            .await
    }

    /// Sends a JSON-RPC request and waits for its response without imposing a wall-clock timeout
    /// (used for long-running `session/prompt` calls whose lifetime is governed by cancellation).
    pub async fn request_unbounded(&self, method: &str, params: Value) -> Result<Value, AcpRpcError> {
        let (key, rx) = self.register_and_send(method, params).await?;
        let res = self.await_response(&key, rx).await;
        res
    }

    pub async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpRpcError> {
        let (key, rx) = self.register_and_send(method, params).await?;
        match tokio::time::timeout(timeout, self.await_response(&key, rx)).await {
            Ok(res) => res,
            Err(_) => {
                self.state.lock().await.pending.remove(&key);
                Err(AcpRpcError::Timeout {
                    operation: method.to_owned(),
                    timeout_ms: timeout.as_millis() as u64,
                })
            }
        }
    }

    pub(crate) async fn register_and_send(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(String, oneshot::Receiver<Result<Value, AcpRpcError>>), AcpRpcError> {
        let (tx, rx) = oneshot::channel();
        let (num_id, key) = {
            let mut st = self.state.lock().await;
            if let Some(err) = st.down.clone() {
                return Err(err);
            }
            let num_id = st.next_request_id;
            st.next_request_id += 1;
            let key = num_id.to_string();
            st.pending.insert(
                key.clone(),
                PendingRequest {
                    operation: method.to_owned(),
                    tx,
                },
            );
            (num_id, key)
        };

        let record = json!({
            "jsonrpc": "2.0",
            "id": num_id,
            "method": method,
            "params": params,
        });

        if let Err(err) = self.send_raw(record).await {
            self.state.lock().await.pending.remove(&key);
            return Err(err);
        }

        Ok((key, rx))
    }

    pub(crate) async fn await_response(
        &self,
        _key: &str,
        rx: oneshot::Receiver<Result<Value, AcpRpcError>>,
    ) -> Result<Value, AcpRpcError> {
        let mut down_rx = self.down_rx.clone();
        tokio::select! {
            res = rx => res.unwrap_or_else(|_| Err(AcpRpcError::Closed("response channel dropped".into()))),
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
                Err(down_rx.borrow().clone().unwrap_or_else(|| AcpRpcError::Closed("agy transport closed".into())))
            }
        }
    }

    /// Gracefully terminates the `agy` process group (idempotent).
    pub async fn terminate(&self) {
        {
            let mut terminated = self.terminated.lock().await;
            if *terminated {
                return;
            }
            *terminated = true;
        }

        {
            let mut st = self.state.lock().await;
            st.fail_transport(AcpRpcError::Closed("agy process was stopped".into()));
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

impl Drop for AcpRpcConnection {
    fn drop(&mut self) {
        if let Ok(mut st) = self.state.try_lock() {
            st.fail_transport(AcpRpcError::Closed("agy connection dropped".into()));
        }
    }
}

async fn watch_child_exit(mut child: Child, exit_tx: watch::Sender<Option<Option<i32>>>) {
    let code = match child.wait().await {
        Ok(status) => status.code(),
        Err(err) => {
            debug!("agy wait error: {err}");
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
        debug!(stderr_bytes = n, "agy stderr");
    }
}

async fn read_stdout(
    mut stdout: tokio::process::ChildStdout,
    max_line_bytes: usize,
    state: Arc<Mutex<TransportState>>,
    down_tx: watch::Sender<Option<AcpRpcError>>,
    mut exit_rx: watch::Receiver<Option<Option<i32>>>,
    events_tx: mpsc::UnboundedSender<AcpIncomingEvent>,
) {
    let mut framer = JsonlFramer::new(max_line_bytes);
    let mut buf = [0u8; 16 * 1024];

    loop {
        match stdout.read(&mut buf).await {
            Ok(0) => {
                let flushed = framer.flush();
                route_batch(flushed, max_line_bytes, &state, &events_tx).await;
                break;
            }
            Ok(n) => {
                let batch = framer.push(&buf[..n]);
                route_batch(batch, max_line_bytes, &state, &events_tx).await;
            }
            Err(err) => {
                let rpc_err = AcpRpcError::Read(err.to_string());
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
        Some(code) => format!("agy process exited with code {code}"),
        None => "agy process closed stdout".to_owned(),
    };
    let rpc_err = AcpRpcError::Closed(detail);
    let mut st = state.lock().await;
    if st.fail_transport(rpc_err.clone()) {
        let _ = down_tx.send(Some(rpc_err));
    }
}

fn id_to_key(id: &Value) -> Option<String> {
    match id {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

async fn route_batch(
    batch: FramedBatch,
    max_line_bytes: usize,
    state: &Arc<Mutex<TransportState>>,
    events_tx: &mpsc::UnboundedSender<AcpIncomingEvent>,
) {
    for dropped in batch.dropped {
        debug!(
            record_bytes = dropped.byte_len,
            max_bytes = max_line_bytes,
            "dropping oversized agy stdout record"
        );
    }

    for line in batch.lines {
        let Ok(mut record) = serde_json::from_slice::<Value>(line.as_bytes()) else {
            debug!(line_len = line.len(), "dropping non-JSON agy stdout line");
            continue;
        };
        let Some(obj) = record.as_object_mut() else {
            continue;
        };

        let has_method = obj.get("method").and_then(Value::as_str).is_some();
        let has_non_null_id = obj.get("id").is_some_and(|v| !v.is_null());

        match (has_method, has_non_null_id) {
            (true, true) => {
                let Some(Value::String(method)) = obj.remove("method") else {
                    continue;
                };
                let id = obj.remove("id").unwrap_or(Value::Null);
                let params = obj.remove("params").unwrap_or(Value::Null);
                let _ = events_tx.send(AcpIncomingEvent::Request { id, method, params });
            }
            (true, false) => {
                let Some(Value::String(method)) = obj.remove("method") else {
                    continue;
                };
                let params = obj.remove("params").unwrap_or(Value::Null);
                let _ = events_tx.send(AcpIncomingEvent::Notification { method, params });
            }
            (false, true) => {
                let Some(key) = obj.get("id").and_then(id_to_key) else {
                    continue;
                };
                let pending = state.lock().await.pending.remove(&key);
                if let Some(pending) = pending {
                    if let Some(error) = obj.get("error") {
                        let code = json_i64(error, "code");
                        let detail = summarize_acp_error(error);
                        let _ = pending.tx.send(Err(AcpRpcError::Remote {
                            operation: pending.operation,
                            code,
                            detail,
                        }));
                    } else {
                        let result = obj.remove("result").unwrap_or(Value::Null);
                        let _ = pending.tx.send(Ok(result));
                    }
                }
            }
            (false, false) => {}
        }
    }
}

fn summarize_acp_error(error: &Value) -> String {
    let text = match error.get("message").and_then(Value::as_str) {
        Some(msg) => msg.to_owned(),
        None => error.to_string(),
    };
    if text.chars().count() > ACP_ERROR_DETAIL_MAX_CHARS {
        let truncated: String = text.chars().take(ACP_ERROR_DETAIL_MAX_CHARS).collect();
        format!("{truncated}…")
    } else {
        text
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
