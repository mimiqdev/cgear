//! Shared strict LF-delimited JSONL stdio JSON-RPC 2.0 transport for ACP v1 agents.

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
const CHILD_EXIT_DRAIN_WAIT: Duration = Duration::from_millis(100);
const ACP_ERROR_DETAIL_MAX_CHARS: usize = 400;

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
            Self::Spawn(detail) => write!(f, "ACP spawn failed: {detail}"),
            Self::Write(detail) => write!(f, "ACP write failed: {detail}"),
            Self::Read(detail) => write!(f, "ACP read failed: {detail}"),
            Self::Timeout {
                operation,
                timeout_ms,
            } => write!(f, "ACP {operation} timed out after {timeout_ms}ms"),
            Self::Remote {
                operation,
                code,
                detail,
            } => match code {
                Some(code) => write!(f, "ACP {operation} failed ({code}): {detail}"),
                None => write!(f, "ACP {operation} failed: {detail}"),
            },
            Self::Protocol(detail) => write!(f, "ACP protocol error: {detail}"),
            Self::Closed(detail) => write!(f, "ACP transport closed: {detail}"),
        }
    }
}

impl std::error::Error for AcpRpcError {}

/// Incoming server-initiated ACP JSON-RPC 2.0 message ordered by stdout arrival `seq`.
#[derive(Debug, Clone, PartialEq)]
pub enum AcpIncomingEvent {
    Notification {
        seq: u64,
        method: String,
        params: Value,
    },
    Request {
        seq: u64,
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
    i32::try_from(json_i64(input, key)?).ok()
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

struct PendingRequest {
    operation: String,
    tx: oneshot::Sender<Result<Value, AcpRpcError>>,
    seq_tx: Option<oneshot::Sender<u64>>,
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
                    "ACP command (`{}`) is not installed or not on PATH: {err}",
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
                pid,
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
                .unwrap_or_else(|| AcpRpcError::Closed("ACP stdin writer closed".into()))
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

    pub async fn request_unbounded(&self, method: &str, params: Value) -> Result<Value, AcpRpcError> {
        let (key, rx) = self.register_and_send(method, params).await?;
        self.await_response(&key, rx).await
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

    /// Sends a JSON-RPC request and returns both its response payload and its monotonic
    /// stdout arrival sequence number (comparable against `AcpIncomingEvent` `seq`).
    pub async fn request_with_timeout_and_seq(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<(Value, u64), AcpRpcError> {
        let (key, rx, seq_rx) = self.register_and_send_inner(method, params, true).await?;
        match tokio::time::timeout(timeout, self.await_response(&key, rx)).await {
            Ok(Ok(value)) => {
                let seq = seq_rx
                    .and_then(|mut s| s.try_recv().ok())
                    .ok_or_else(|| AcpRpcError::Closed("missing response sequence number".into()))?;
                Ok((value, seq))
            }
            Ok(Err(err)) => Err(err),
            Err(_) => {
                self.state.lock().await.pending.remove(&key);
                Err(AcpRpcError::Timeout {
                    operation: method.to_owned(),
                    timeout_ms: timeout.as_millis() as u64,
                })
            }
        }
    }

    pub async fn register_and_send(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(String, oneshot::Receiver<Result<Value, AcpRpcError>>), AcpRpcError> {
        let (key, rx, _) = self.register_and_send_inner(method, params, false).await?;
        Ok((key, rx))
    }

    async fn register_and_send_inner(
        &self,
        method: &str,
        params: Value,
        track_seq: bool,
    ) -> Result<
        (
            String,
            oneshot::Receiver<Result<Value, AcpRpcError>>,
            Option<oneshot::Receiver<u64>>,
        ),
        AcpRpcError,
    > {
        let (tx, rx) = oneshot::channel();
        let (seq_tx, seq_rx) = if track_seq {
            let (stx, srx) = oneshot::channel();
            (Some(stx), Some(srx))
        } else {
            (None, None)
        };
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
                    seq_tx,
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

        Ok((key, rx, seq_rx))
    }

    pub fn closed_error(&self) -> AcpRpcError {
        self.down_rx
            .borrow()
            .clone()
            .unwrap_or_else(|| AcpRpcError::Closed("response channel dropped".into()))
    }

    pub async fn await_response(
        &self,
        _key: &str,
        rx: oneshot::Receiver<Result<Value, AcpRpcError>>,
    ) -> Result<Value, AcpRpcError> {
        // `fail_transport()` resolves every pending sender with an error, so awaiting
        // `rx` directly guarantees an already-delivered response is never discarded.
        match rx.await {
            Ok(result) => result,
            Err(_) => Err(self.closed_error()),
        }
    }

    /// Gracefully terminates the ACP process group (idempotent).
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
            st.fail_transport(AcpRpcError::Closed("ACP process was stopped".into()));
        }

        let Some(pid) = self.pid else {
            return;
        };

        #[cfg(unix)]
        {
            if self.exit_rx.borrow().is_some() {
                if process_group_alive(pid) {
                    let _ = signal_process_group(pid, libc::SIGKILL);
                }
                return;
            }
            if !signal_process_group(pid, libc::SIGTERM) {
                return;
            }
            let deadline = tokio::time::Instant::now() + TERMINATION_GRACE;
            while tokio::time::Instant::now() < deadline {
                if self.exit_rx.borrow().is_some() || !process_group_alive(pid) {
                    if process_group_alive(pid) {
                        let _ = signal_process_group(pid, libc::SIGKILL);
                    }
                    return;
                }
                tokio::time::sleep(TERMINATION_POLL_INTERVAL).await;
            }
            if process_group_alive(pid) {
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
            st.fail_transport(AcpRpcError::Closed("ACP connection dropped".into()));
        }
    }
}

async fn watch_child_exit(mut child: Child, exit_tx: watch::Sender<Option<Option<i32>>>) {
    let code = match child.wait().await {
        Ok(status) => status.code(),
        Err(err) => {
            debug!("ACP wait error: {err}");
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
        debug!(stderr_bytes = n, "ACP stderr");
    }
}

async fn read_stdout(
    mut stdout: tokio::process::ChildStdout,
    pid: Option<u32>,
    max_line_bytes: usize,
    state: Arc<Mutex<TransportState>>,
    down_tx: watch::Sender<Option<AcpRpcError>>,
    mut exit_rx: watch::Receiver<Option<Option<i32>>>,
    events_tx: mpsc::UnboundedSender<AcpIncomingEvent>,
) {
    let mut framer = JsonlFramer::new(max_line_bytes);
    let mut buf = [0u8; 16 * 1024];
    let mut next_incoming_seq: u64 = 1;
    let mut exited_code: Option<Option<i32>> = *exit_rx.borrow();
    let mut exit_deadline: Option<tokio::time::Instant> =
        exited_code.map(|_| tokio::time::Instant::now() + CHILD_EXIT_DRAIN_WAIT);

    loop {
        tokio::select! {
            read_res = stdout.read(&mut buf) => {
                match read_res {
                    Ok(0) => {
                        let flushed = framer.flush();
                        if !route_batch(flushed, max_line_bytes, &mut next_incoming_seq, &state, &down_tx, &events_tx).await
                        {
                            #[cfg(unix)]
                            if let Some(child_pid) = pid
                                && process_group_alive(child_pid)
                            {
                                let _ = signal_process_group(child_pid, libc::SIGKILL);
                            }
                            return;
                        }
                        break;
                    }
                    Ok(n) => {
                        let batch = framer.push(&buf[..n]);
                        if !route_batch(batch, max_line_bytes, &mut next_incoming_seq, &state, &down_tx, &events_tx).await {
                            #[cfg(unix)]
                            if let Some(child_pid) = pid
                                && process_group_alive(child_pid)
                            {
                                let _ = signal_process_group(child_pid, libc::SIGKILL);
                            }
                            return;
                        }
                    }
                    Err(err) => {
                        #[cfg(unix)]
                        if let Some(child_pid) = pid
                            && process_group_alive(child_pid)
                        {
                            let _ = signal_process_group(child_pid, libc::SIGKILL);
                        }
                        let rpc_err = AcpRpcError::Read(err.to_string());
                        let mut st = state.lock().await;
                        if st.fail_transport(rpc_err.clone()) {
                            let _ = down_tx.send(Some(rpc_err));
                        }
                        return;
                    }
                }
            }
            changed = exit_rx.changed(), if exit_deadline.is_none() => {
                let code = if changed.is_ok() {
                    *exit_rx.borrow()
                } else {
                    Some(None)
                };
                if let Some(code) = code {
                    exited_code = Some(code);
                    exit_deadline = Some(tokio::time::Instant::now() + CHILD_EXIT_DRAIN_WAIT);
                }
            }
            _ = async {
                if let Some(deadline) = exit_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            }, if exit_deadline.is_some() => {
                let flushed = framer.flush();
                if !route_batch(flushed, max_line_bytes, &mut next_incoming_seq, &state, &down_tx, &events_tx).await {
                    #[cfg(unix)]
                    if let Some(child_pid) = pid
                        && process_group_alive(child_pid)
                    {
                        let _ = signal_process_group(child_pid, libc::SIGKILL);
                    }
                    return;
                }
                break;
            }
        }
    }

    // Reap any surviving descendants in the child's process group (e.g. a grandchild holding stdout open).
    #[cfg(unix)]
    if let Some(child_pid) = pid
        && process_group_alive(child_pid)
    {
        let _ = signal_process_group(child_pid, libc::SIGKILL);
    }

    {
        state.lock().await.diagnosing_stdout_close = true;
    }

    let maybe_code = if let Some(code) = exited_code.or(*exit_rx.borrow()) {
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
        Some(code) => format!("ACP process exited with code {code}"),
        None => "ACP process closed stdout".to_owned(),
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

fn oversized_record_error(max_line_bytes: usize, byte_len: usize) -> AcpRpcError {
    if max_line_bytes == MAX_ACP_RECORD_BYTES {
        AcpRpcError::Protocol(format!(
            "ACP RPC record exceeded 16 MiB limit ({byte_len} bytes)"
        ))
    } else {
        AcpRpcError::Protocol(format!(
            "ACP RPC record exceeded {max_line_bytes} byte limit ({byte_len} bytes)"
        ))
    }
}

async fn route_batch(
    batch: FramedBatch,
    max_line_bytes: usize,
    next_incoming_seq: &mut u64,
    state: &Arc<Mutex<TransportState>>,
    down_tx: &watch::Sender<Option<AcpRpcError>>,
    events_tx: &mpsc::UnboundedSender<AcpIncomingEvent>,
) -> bool {
    if let Some(dropped) = batch.dropped.first() {
        let err = oversized_record_error(max_line_bytes, dropped.byte_len);
        let mut st = state.lock().await;
        if st.fail_transport(err.clone()) {
            let _ = down_tx.send(Some(err));
        }
        return false;
    }

    for line in batch.lines {
        let Ok(mut record) = serde_json::from_slice::<Value>(line.as_bytes()) else {
            debug!(line_len = line.len(), "dropping non-JSON ACP stdout line");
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
                let seq = *next_incoming_seq;
                *next_incoming_seq += 1;
                let _ = events_tx.send(AcpIncomingEvent::Request {
                    seq,
                    id,
                    method,
                    params,
                });
            }
            (true, false) => {
                let Some(Value::String(method)) = obj.remove("method") else {
                    continue;
                };
                let params = obj.remove("params").unwrap_or(Value::Null);
                let seq = *next_incoming_seq;
                *next_incoming_seq += 1;
                let _ = events_tx.send(AcpIncomingEvent::Notification {
                    seq,
                    method,
                    params,
                });
            }
            (false, true) => {
                let Some(key) = obj.get("id").and_then(id_to_key) else {
                    continue;
                };
                let seq = *next_incoming_seq;
                *next_incoming_seq += 1;
                let pending = state.lock().await.pending.remove(&key);
                if let Some(pending) = pending {
                    if let Some(error) = obj.get("error") {
                        let code = json_i64(error, "code");
                        let detail = summarize_acp_error(error);
                        if let Some(seq_tx) = pending.seq_tx {
                            let _ = seq_tx.send(seq);
                        }
                        let _ = pending.tx.send(Err(AcpRpcError::Remote {
                            operation: pending.operation,
                            code,
                            detail,
                        }));
                    } else {
                        let result = obj.remove("result").unwrap_or(Value::Null);
                        if let Some(seq_tx) = pending.seq_tx {
                            let _ = seq_tx.send(seq);
                        }
                        let _ = pending.tx.send(Ok(result));
                    }
                }
            }
            (false, false) => {}
        }
    }

    true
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn oversized_rpc_record_fails_pending_request_immediately() {
        let mut opts = AcpRpcSpawnOptions::new(
            "sh",
            vec![
                "-c".to_owned(),
                "read _line; printf '%0512d\\n' 0; sleep 30".to_owned(),
            ],
        );
        opts.max_line_bytes = 256;
        let (conn, _rx) = AcpRpcConnection::spawn(opts).await.expect("spawn");
        let err = tokio::time::timeout(
            Duration::from_secs(2),
            conn.request("test/ping", json!({})),
        )
        .await
        .expect("oversized record must fail pending request promptly")
        .expect_err("oversized record must return error");
        assert!(
            matches!(err, AcpRpcError::Protocol(ref m) if m.contains("exceeded")),
            "unexpected error: {err:?}"
        );
        conn.terminate().await;
    }
}
