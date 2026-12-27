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
pub const MAX_PI_RECORD_BYTES: usize = 16 * 1024 * 1024;
const DROPPED_RECORD_HEAD_BYTES: usize = 256;
const TERMINATION_GRACE: Duration = Duration::from_secs(1);
const TERMINATION_POLL_INTERVAL: Duration = Duration::from_millis(20);
const STDOUT_CLOSE_EXIT_WAIT: Duration = Duration::from_millis(250);
const PI_ERROR_DETAIL_MAX_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PiRpcError {
    Spawn(String),
    Write(String),
    Read(String),
    Timeout { operation: String, timeout_ms: u64 },
    Remote { operation: String, detail: String },
    Protocol(String),
    Closed(String),
}

impl fmt::Display for PiRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Spawn(detail) => write!(f, "Pi RPC spawn failed: {detail}"),
            Self::Write(detail) => write!(f, "Pi RPC write failed: {detail}"),
            Self::Read(detail) => write!(f, "Pi RPC read failed: {detail}"),
            Self::Timeout {
                operation,
                timeout_ms,
            } => write!(f, "Pi RPC {operation} timed out after {timeout_ms}ms"),
            Self::Remote { operation, detail } => {
                write!(f, "Pi RPC {operation} failed: {detail}")
            }
            Self::Protocol(detail) => write!(f, "Pi RPC protocol error: {detail}"),
            Self::Closed(detail) => write!(f, "Pi RPC transport closed: {detail}"),
        }
    }
}

impl std::error::Error for PiRpcError {}

pub fn pi_record_str<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.as_object()?.get(key)?.as_str()
}

pub fn pi_record_u64(input: &Value, key: &str) -> Option<u64> {
    input.as_object()?.get(key)?.as_u64()
}

pub fn pi_record_i64(input: &Value, key: &str) -> Option<i64> {
    input.as_object()?.get(key)?.as_i64()
}

pub fn pi_record_bool(input: &Value, key: &str) -> Option<bool> {
    input.as_object()?.get(key)?.as_bool()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DroppedPiRecord {
    pub byte_len: usize,
    pub head: String,
}

impl DroppedPiRecord {
    /// Pi serializes responses as `{"id":"...","type":"response",...}`, so the id survives in the head.
    pub fn response_id(&self) -> Option<&str> {
        let rest = self.head.strip_prefix("{\"id\":\"")?;
        let end = rest.find('"')?;
        let id = &rest[..end];
        let after = &rest[end..];
        if after.starts_with("\",\"type\":\"response\"") && !id.contains('\\') {
            Some(id)
        } else {
            None
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct FramedBatch {
    pub lines: Vec<String>,
    pub dropped: Vec<DroppedPiRecord>,
}

/// Strict LF-delimited JSONL framer matching T3 Code's `rpc.ts`.
///
/// Splits only on `0x0A` (`\n`) and strips a single trailing `0x0D` (`\r`).
/// Never splits on Unicode line separators U+2028 or U+2029.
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
                batch.dropped.push(DroppedPiRecord {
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
pub struct PiRpcSpawnOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub max_line_bytes: usize,
}

impl PiRpcSpawnOptions {
    pub fn new(command: impl Into<String>, args: Vec<String>) -> Self {
        Self {
            command: command.into(),
            args,
            cwd: None,
            env: BTreeMap::new(),
            max_line_bytes: MAX_PI_RECORD_BYTES,
        }
    }
}

struct PendingRequest {
    operation: String,
    tx: oneshot::Sender<Result<Value, PiRpcError>>,
}

struct TransportState {
    next_request_id: u64,
    pending: HashMap<String, PendingRequest>,
    down: Option<PiRpcError>,
    diagnosing_stdout_close: bool,
}

impl TransportState {
    fn fail_transport(&mut self, err: PiRpcError) -> bool {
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

pub struct PiRpcConnection {
    pid: Option<u32>,
    outgoing: mpsc::UnboundedSender<Vec<u8>>,
    state: Arc<Mutex<TransportState>>,
    down_rx: watch::Receiver<Option<PiRpcError>>,
    exit_rx: watch::Receiver<Option<Option<i32>>>,
    kill_notify: Arc<tokio::sync::Notify>,
    terminated: Arc<Mutex<bool>>,
}

impl PiRpcConnection {
    pub async fn spawn(
        options: PiRpcSpawnOptions,
    ) -> Result<(Self, mpsc::UnboundedReceiver<Value>), PiRpcError> {
        let mut cmd = Command::new(&options.command);
        cmd.args(&options.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(cwd) = &options.cwd {
            cmd.current_dir(cwd);
        }
        // Clear sensitive C-Gear extension env vars inherited from parent before applying per-session env.
        cmd.env_remove("CGEAR_MCP_URL")
            .env_remove("CGEAR_MCP_BEARER_TOKEN")
            .env_remove("CGEAR_EXTRA_MCP_SERVERS")
            .env_remove("CGEAR_DEVELOPER_INSTRUCTIONS")
            .env_remove("CGEAR_LEAD_MODE")
            .env_remove("CGEAR_PI_EXTENSION_PATH");
        if !options.env.is_empty() {
            cmd.envs(&options.env);
        }

        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd
            .spawn()
            .map_err(|err| PiRpcError::Spawn(format!("failed to spawn '{}': {err}", options.command)))?;

        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| PiRpcError::Spawn("missing child stdin pipe".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| PiRpcError::Spawn("missing child stdout pipe".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| PiRpcError::Spawn("missing child stderr pipe".into()))?;

        let (outgoing_tx, mut outgoing_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (events_tx, events_rx) = mpsc::unbounded_channel::<Value>();
        let (down_tx, down_rx) = watch::channel::<Option<PiRpcError>>(None);
        let (exit_tx, exit_rx) = watch::channel::<Option<Option<i32>>>(None);

        let state = Arc::new(Mutex::new(TransportState {
            next_request_id: 0,
            pending: HashMap::new(),
            down: None,
            diagnosing_stdout_close: false,
        }));

        let kill_notify = Arc::new(tokio::sync::Notify::new());

        // Exit watcher owns `child` and actively kills + reaps it if `kill_notify` fires.
        tokio::spawn(watch_child_exit(child, exit_tx, Arc::clone(&kill_notify)));

        // Stderr drain prevents pipe deadlock; log length only to avoid leaking prompts/secrets.
        tokio::spawn(drain_stderr(stderr));

        // Stdout reader parses LF-delimited JSONL and routes responses vs events.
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

        // Stdin writer stays alive until transport failure or explicit termination so Pi receives SIGTERM cleanly.
        let writer_state = Arc::clone(&state);
        let writer_down_tx = down_tx;
        tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(frame) = outgoing_rx.recv().await {
                if let Err(err) = stdin.write_all(&frame).await {
                    let mut st = writer_state.lock().await;
                    if !st.diagnosing_stdout_close {
                        let rpc_err = PiRpcError::Write(err.to_string());
                        if st.fail_transport(rpc_err.clone()) {
                            let _ = writer_down_tx.send(Some(rpc_err));
                        }
                    }
                    break;
                }
                if let Err(err) = stdin.flush().await {
                    let mut st = writer_state.lock().await;
                    if !st.diagnosing_stdout_close {
                        let rpc_err = PiRpcError::Write(err.to_string());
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
                kill_notify,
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

    pub async fn send(&self, record: Value) -> Result<(), PiRpcError> {
        if let Some(err) = self.state.lock().await.down.clone() {
            return Err(err);
        }
        let mut bytes =
            serde_json::to_vec(&record).map_err(|err| PiRpcError::Protocol(err.to_string()))?;
        bytes.push(b'\n');
        self.outgoing.send(bytes).map_err(|_| {
            self.down_rx
                .borrow()
                .clone()
                .unwrap_or_else(|| PiRpcError::Closed("pi stdin writer closed".into()))
        })
    }

    pub async fn request(&self, record: Value) -> Result<Value, PiRpcError> {
        self.request_with_timeout(record, DEFAULT_REQUEST_TIMEOUT)
            .await
    }

    pub async fn request_with_timeout(
        &self,
        mut record: Value,
        timeout: Duration,
    ) -> Result<Value, PiRpcError> {
        let operation = pi_record_str(&record, "type")
            .unwrap_or("request")
            .to_owned();
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut st = self.state.lock().await;
            if let Some(err) = st.down.clone() {
                return Err(err);
            }
            let id = format!("cgear-{}", st.next_request_id);
            st.next_request_id += 1;
            st.pending.insert(
                id.clone(),
                PendingRequest {
                    operation: operation.clone(),
                    tx,
                },
            );
            id
        };

        let obj = record
            .as_object_mut()
            .ok_or_else(|| PiRpcError::Protocol("RPC request must be a JSON object".into()))?;
        obj.insert("id".into(), json!(id));

        if let Err(err) = self.send(record).await {
            self.state.lock().await.pending.remove(&id);
            return Err(err);
        }

        let mut down_rx = self.down_rx.clone();
        let wait_fut = async {
            tokio::select! {
                res = rx => res.unwrap_or_else(|_| Err(PiRpcError::Closed("response channel dropped".into()))),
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
                    Err(down_rx.borrow().clone().unwrap_or_else(|| PiRpcError::Closed("pi transport closed".into())))
                }
            }
        };

        match tokio::time::timeout(timeout, wait_fut).await {
            Ok(res) => res,
            Err(_) => {
                self.state.lock().await.pending.remove(&id);
                Err(PiRpcError::Timeout {
                    operation,
                    timeout_ms: timeout.as_millis() as u64,
                })
            }
        }
    }

    /// Gracefully terminates the Pi process / process group (idempotent).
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
            st.fail_transport(PiRpcError::Closed("pi process was stopped".into()));
        }

        let Some(pid) = self.pid else {
            return;
        };

        #[cfg(unix)]
        {
            // Keep signaling the process group even if the direct child already exited,
            // so SIGTERM-ignoring descendants in the group cannot survive.
            if !process_group_alive(pid) {
                return;
            }
            let _ = signal_process_group(pid, libc::SIGTERM);
            let deadline = tokio::time::Instant::now() + TERMINATION_GRACE;
            while tokio::time::Instant::now() < deadline {
                if !process_group_alive(pid) {
                    return;
                }
                tokio::time::sleep(TERMINATION_POLL_INTERVAL).await;
            }
            // Escalate to SIGKILL for the entire process group and wait until gone (bounded).
            if process_group_alive(pid) {
                let _ = signal_process_group(pid, libc::SIGKILL);
                self.kill_notify.notify_one();
                let kill_deadline = tokio::time::Instant::now() + TERMINATION_GRACE;
                while tokio::time::Instant::now() < kill_deadline {
                    if !process_group_alive(pid) {
                        break;
                    }
                    tokio::time::sleep(TERMINATION_POLL_INTERVAL).await;
                }
                let mut exit_rx = self.exit_rx.clone();
                let _ = tokio::time::timeout(STDOUT_CLOSE_EXIT_WAIT, exit_rx.changed()).await;
            }
        }

        #[cfg(not(unix))]
        {
            let _ = pid;
            self.kill_notify.notify_one();
            let mut exit_rx = self.exit_rx.clone();
            let _ = tokio::time::timeout(TERMINATION_GRACE, exit_rx.changed()).await;
        }
    }
}

impl Drop for PiRpcConnection {
    fn drop(&mut self) {
        if let Ok(mut st) = self.state.try_lock() {
            st.fail_transport(PiRpcError::Closed("pi connection dropped".into()));
        }
        // Only terminate if the connection was not already explicitly terminated;
        // watcher task receives `kill_notify` and reaps the child immediately.
        if let Some(pid) = self.pid {
            let _ = pid;
            // Watcher task wakes immediately, kills the entire process group, and reaps `child`.
            self.kill_notify.notify_one();
        }
    }
}

async fn watch_child_exit(
    mut child: Child,
    exit_tx: watch::Sender<Option<Option<i32>>>,
    kill_notify: Arc<tokio::sync::Notify>,
) {
    let pgid = child.id();
    let (code, killed_early) = tokio::select! {
        res = child.wait() => match res {
            Ok(status) => (status.code(), false),
            Err(err) => {
                debug!("pi wait error: {err}");
                (None, false)
            }
        },
        _ = kill_notify.notified() => {
            #[cfg(unix)]
            if let Some(pid) = pgid {
                let _ = signal_process_group(pid, libc::SIGKILL);
            }
            let _ = child.kill().await;
            let code = match child.wait().await {
                Ok(status) => status.code(),
                Err(err) => {
                    debug!("pi wait after kill error: {err}");
                    None
                }
            };
            (code, true)
        }
    };
    let _ = exit_tx.send(Some(code));

    // POSIX guarantees a PGID is not recycled while any member process remains alive.
    // Keep owning process-group cleanup even after the direct child exits so surviving
    // SIGTERM-ignoring descendants are killed when `kill_notify` fires.
    #[cfg(unix)]
    if let Some(pid) = pgid {
        if killed_early {
            let kill_deadline = tokio::time::Instant::now() + TERMINATION_GRACE;
            while tokio::time::Instant::now() < kill_deadline && process_group_alive(pid) {
                let _ = signal_process_group(pid, libc::SIGKILL);
                tokio::time::sleep(TERMINATION_POLL_INTERVAL).await;
            }
        } else {
            while process_group_alive(pid) {
                tokio::select! {
                    _ = kill_notify.notified() => {
                        let _ = signal_process_group(pid, libc::SIGKILL);
                        let kill_deadline = tokio::time::Instant::now() + TERMINATION_GRACE;
                        while tokio::time::Instant::now() < kill_deadline && process_group_alive(pid) {
                            let _ = signal_process_group(pid, libc::SIGKILL);
                            tokio::time::sleep(TERMINATION_POLL_INTERVAL).await;
                        }
                        break;
                    }
                    _ = tokio::time::sleep(TERMINATION_POLL_INTERVAL) => {}
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = killed_early;
}

async fn drain_stderr(mut stderr: tokio::process::ChildStderr) {
    let mut buf = [0u8; 4096];
    while let Ok(n) = stderr.read(&mut buf).await {
        if n == 0 {
            break;
        }
        debug!(stderr_bytes = n, "pi stderr");
    }
}

async fn read_stdout(
    mut stdout: tokio::process::ChildStdout,
    max_line_bytes: usize,
    state: Arc<Mutex<TransportState>>,
    down_tx: watch::Sender<Option<PiRpcError>>,
    mut exit_rx: watch::Receiver<Option<Option<i32>>>,
    events_tx: mpsc::UnboundedSender<Value>,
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
                let rpc_err = PiRpcError::Read(err.to_string());
                let mut st = state.lock().await;
                if st.fail_transport(rpc_err.clone()) {
                    let _ = down_tx.send(Some(rpc_err));
                }
                return;
            }
        }
    }

    // Claim stdout-close diagnosis before waiting so broken stdin cannot replace the exit message.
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
        Some(code) => format!("pi process exited with code {code}"),
        None => "pi process closed stdout".to_owned(),
    };
    let rpc_err = PiRpcError::Closed(detail);
    let mut st = state.lock().await;
    if st.fail_transport(rpc_err.clone()) {
        let _ = down_tx.send(Some(rpc_err));
    }
}

async fn route_batch(
    batch: FramedBatch,
    max_line_bytes: usize,
    state: &Arc<Mutex<TransportState>>,
    events_tx: &mpsc::UnboundedSender<Value>,
) {
    for dropped in batch.dropped {
        debug!(
            record_bytes = dropped.byte_len,
            max_bytes = max_line_bytes,
            "dropping oversized pi stdout record"
        );
        if let Some(id) = dropped.response_id() {
            let pending = state.lock().await.pending.remove(id);
            if let Some(pending) = pending {
                let _ = pending.tx.send(Err(PiRpcError::Remote {
                    operation: pending.operation,
                    detail: format!("response exceeds {max_line_bytes}-byte limit"),
                }));
            }
        }
    }

    for line in batch.lines {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            debug!(line_len = line.len(), "dropping non-JSON pi stdout line");
            continue;
        };
        if !record.is_object() {
            continue;
        }
        if pi_record_str(&record, "type") == Some("response")
            && let Some(id) = pi_record_str(&record, "id")
        {
            let pending = state.lock().await.pending.remove(id);
            if let Some(pending) = pending {
                if pi_record_bool(&record, "success") == Some(true) {
                    let data = record.get("data").cloned().unwrap_or(Value::Null);
                    let _ = pending.tx.send(Ok(data));
                } else {
                    let op = pi_record_str(&record, "command")
                        .unwrap_or(&pending.operation)
                        .to_owned();
                    let detail = summarize_pi_error(record.get("error"));
                    let _ = pending.tx.send(Err(PiRpcError::Remote {
                        operation: op,
                        detail,
                    }));
                }
                continue;
            }
        }
        let _ = events_tx.send(record);
    }
}

pub(crate) fn summarize_pi_error(error: Option<&Value>) -> String {
    let text = match error {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => "unknown error".to_owned(),
    };
    if text.chars().count() > PI_ERROR_DETAIL_MAX_CHARS {
        let truncated: String = text.chars().take(PI_ERROR_DETAIL_MAX_CHARS).collect();
        format!("{truncated}…")
    } else {
        text
    }
}

#[cfg(unix)]
fn signal_process_group(pid: u32, signal: libc::c_int) -> Result<(), i32> {
    let Ok(pgid) = i32::try_from(pid) else {
        return Err(libc::ESRCH);
    };
    if pgid <= 0 {
        return Err(libc::ESRCH);
    }
    // SAFETY: kill(-pgid, signal) signals the child's own process group (created via process_group(0)).
    if unsafe { libc::kill(-pgid, signal) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EINVAL))
    }
}

#[cfg(unix)]
fn process_group_alive(pid: u32) -> bool {
    match signal_process_group(pid, 0) {
        Ok(()) => true,
        // Only ESRCH proves the process group no longer exists; errors like EPERM mean it is still alive.
        Err(code) => code != libc::ESRCH,
    }
}
