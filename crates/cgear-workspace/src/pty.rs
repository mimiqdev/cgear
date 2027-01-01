//! Unix PTY session manager: real `openpty` shells, a 256 KiB output ring buffer, and
//! broadcast output so reconnecting clients can replay history and follow live output.

use std::collections::{HashMap, VecDeque};
use std::ffi::CString;
use std::fs::File;
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use cgear_contracts::{
    IsoDateTime, TerminalContinuation, TerminalCreateRequest, TerminalId, TerminalSessionInfo, ThreadId,
};
use tokio::sync::broadcast;

/// Maximum bytes retained in a session's replay ring buffer.
pub const PTY_RING_BUFFER_BYTES: usize = 256 * 1024;
const PTY_BROADCAST_CAPACITY: usize = 1024;
const PTY_READ_BUFFER_BYTES: usize = 64 * 1024;
const PTY_COALESCE_MAX_BYTES: usize = 64 * 1024;
const PTY_COALESCE_WINDOW: Duration = Duration::from_millis(4);

/// Event streamed to attached terminal clients.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtyEvent {
    Replaced,
    Detached,
    Output { data: String, sequence: u64 },
    Exit(Option<i32>),
}

struct SessionState {
    generation: String,
    running: bool,
    exit_code: Option<i32>,
    cols: u16,
    rows: u16,
    prefix: ReplayPrefix,
    ring: VecDeque<u8>,
    sequence: u64,
}

impl SessionState {
    fn clear_history(&mut self) {
        // The next PTY read can still start inside an escape sequence.
        self.prefix = self.ring.iter().copied().fold(std::mem::take(&mut self.prefix), advance);
        self.ring.clear();
        self.generation = TerminalId::generate().to_string();
        self.sequence = 0;
    }
}

#[path = "pty_settlement.rs"]
mod settlement;
#[path = "pty_manual.rs"]
mod manual;

struct PtySession {
    manual: Mutex<Option<manual::ManualLaunch>>,
    stop_on_settle: bool,
    last_input: Mutex<Option<Instant>>,
    id: TerminalId,
    thread_id: ThreadId,
    cwd: String,
    shell: String,
    created_at: IsoDateTime,
    child_pid: libc::pid_t,
    master: Mutex<File>,
    state: Mutex<SessionState>,
    exit_cv: Condvar,
    tx: broadcast::Sender<PtyEvent>,
}

impl PtySession {
    fn info(&self) -> TerminalSessionInfo {
        let state = lock_state(&self.state);
        TerminalSessionInfo {
            id: self.id.clone(),
            thread_id: self.thread_id.clone(),
            cwd: self.cwd.clone(),
            shell: self.shell.clone(),
            cols: state.cols,
            rows: state.rows,
            running: state.running,
            exit_code: state.exit_code,
            created_at: self.created_at.clone(),
        }
    }
}

fn lock_state(mutex: &Mutex<SessionState>) -> std::sync::MutexGuard<'_, SessionState> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

// Mirror terminalHistory.ts. Only ASCII bytes introduce or terminate these
// controls, so a ring cut inside a UTF-8 code point is safe to advance over.
#[derive(Clone, Debug, Default, PartialEq)]
struct ReplayPrefix {
    control: Option<TerminalContinuation>,
    alternate: Option<u16>,
    // Only the bounded DEC private-mode parameter list, never OSC payloads.
    modes: Option<String>,
}

fn advance(mut state: ReplayPrefix, byte: u8) -> ReplayPrefix {
    use TerminalContinuation::{Csi, Escape};
    if state.control.is_none() && byte != 0x1b {
        return state;
    }
    match (state.control, byte) {
        (Some(Escape), b'c') => state.alternate = None,
        (Some(Escape), b'[') => state.modes = Some(String::new()),
        (Some(Csi), b'h' | b'l') => {
            if let Some(params) = state
                .modes
                .take()
                .as_deref()
                .and_then(|s| s.strip_prefix('?'))
            {
                for value in params.split(';') {
                    if let Ok(mode @ (47 | 1047 | 1049)) = value.parse::<u16>() {
                        state.alternate = if byte == b'h' {
                            state.alternate.or(Some(mode))
                        } else {
                            None
                        };
                    }
                }
            }
        }
        (Some(Csi), _) => {
            if let Some(params) = &mut state.modes {
                if params.len() < 64
                    && (if params.is_empty() {
                        byte == b'?'
                    } else {
                        byte.is_ascii_digit() || byte == b';'
                    })
                {
                    params.push(byte as char);
                } else {
                    state.modes = None;
                }
            }
        }
        _ => {}
    }
    state.control = advance_control(state.control, byte);
    state
}

fn advance_control(state: Option<TerminalContinuation>, byte: u8) -> Option<TerminalContinuation> {
    use TerminalContinuation::*;
    match byte {
        0x1b => return Some(Escape),
        0x18 | 0x1a => return None,
        _ => {}
    }
    match state? {
        Escape => match byte {
            b'[' => Some(Csi),
            b']' => Some(Osc),
            b'P' | b'X' | b'^' | b'_' => Some(StringControl),
            0x20..=0x2f => Some(Intermediate),
            0x30..=0x7e => None,
            _ => state,
        },
        Intermediate if (0x30..=0x7e).contains(&byte) => None,
        Csi if (0x40..=0x7e).contains(&byte) => None,
        Osc if byte == 7 => None,
        _ => state,
    }
}

fn push_ring(state: &mut SessionState, bytes: &[u8]) {
    let overflow = (state.ring.len() + bytes.len()).saturating_sub(PTY_RING_BUFFER_BYTES);
    let drained = overflow.min(state.ring.len());
    let omitted = overflow - drained;
    state.prefix = state.ring.drain(..drained)
        .chain(bytes[..omitted].iter().copied())
        .fold(std::mem::take(&mut state.prefix), advance);
    state.ring.extend(&bytes[omitted..]);
}

fn is_executable(path: &str) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

fn search_path(name: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path) {
        let candidate = directory.join(name);
        if let Some(candidate_str) = candidate.to_str()
            && is_executable(candidate_str)
        {
            return Some(candidate_str.to_owned());
        }
    }
    None
}

fn resolve_shell(requested: Option<&str>) -> String {
    let candidate = requested
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::var("SHELL")
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        })
        .unwrap_or_else(|| "/bin/sh".to_owned());

    if candidate.contains('/') {
        if is_executable(&candidate) {
            return candidate;
        }
    } else if let Some(found) = search_path(&candidate) {
        return found;
    }
    "/bin/sh".to_owned()
}

fn signal_child(pid: libc::pid_t, signal: libc::c_int) {
    unsafe {
        // The child calls setsid(), making it the process-group leader, so -pid also reaches
        // grandchildren the shell started.
        libc::kill(-pid, signal);
        libc::kill(pid, signal);
    }
}

fn wait_until_exited(session: &PtySession, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut state = lock_state(&session.state);
    while state.running {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        let (next_state, wait_result) = session
            .exit_cv
            .wait_timeout(state, remaining)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state = next_state;
        if wait_result.timed_out() && state.running {
            return false;
        }
    }
    true
}

/// Sequence counts the UTF-8 bytes actually delivered, not raw PTY reads.
/// Each terminal ID names exactly one child process for its entire lifetime.
#[derive(Debug)]
pub struct PtySnapshot {
    pub generation: String,
    pub data: String,
    pub sequence: u64,
    pub replace: bool,
    pub continuation: Option<TerminalContinuation>,
    pub alternate_screen: Option<u16>,
    pub private_modes: Option<String>,
    pub running: bool,
    pub exit_code: Option<i32>,
}

fn snapshot(state: &SessionState, after: Option<u64>, limit: usize) -> PtySnapshot {
    let available = state.ring.len().min(limit);
    let delta = after.and_then(|seq| state.sequence.checked_sub(seq))
        .filter(|n| *n <= available as u64).map(|n| n as usize);
    let valid = delta.filter(|n| *n == 0 || state.ring[state.ring.len() - n] & 0xc0 != 0x80);
    let mut start = state.ring.len() - valid.unwrap_or(available);
    while start < state.ring.len() && state.ring[start] & 0xc0 == 0x80 {
        start += 1;
    }
    let mut bytes = Vec::with_capacity(state.ring.len() - start);
    let (front, back) = state.ring.as_slices();
    if start < front.len() {
        bytes.extend_from_slice(&front[start..]);
        bytes.extend_from_slice(back);
    } else {
        bytes.extend_from_slice(&back[start - front.len()..]);
    }
    let prefix = if valid.is_none() {
        state.ring.range(..start).copied().fold(state.prefix.clone(), advance)
    } else {
        ReplayPrefix::default()
    };
    PtySnapshot {
        generation: state.generation.clone(),
        data: String::from_utf8(bytes).expect("ring contains decoded UTF-8"),
        continuation: prefix.control,
        alternate_screen: prefix.alternate,
        private_modes: prefix.modes,
        sequence: state.sequence, replace: valid.is_none(),
        running: state.running, exit_code: state.exit_code,
    }
}

// Keep at most three unfinished UTF-8 bytes for the next read.
fn decode_ready(pending: &mut Vec<u8>, eof: bool) -> String {
    let mut end = pending.len();
    if !eof {
        let mut pos = 0;
        while let Err(err) = std::str::from_utf8(&pending[pos..]) {
            pos += err.valid_up_to();
            if let Some(len) = err.error_len() { pos += len; }
            else { end = pos; break; }
        }
    }
    let text = String::from_utf8_lossy(&pending[..end]).into_owned();
    pending.drain(..end);
    text
}

fn publish(session: &PtySession, data: String) {
    if data.is_empty() { return; }
    let mut state = lock_state(&session.state);
    push_ring(&mut state, data.as_bytes());
    state.sequence += data.len() as u64;
    let _ = session.tx.send(PtyEvent::Output { data, sequence: state.sequence });
}

fn reader_loop(fd: libc::c_int, session: Arc<PtySession>) {
    let mut buffer = [0u8; PTY_READ_BUFFER_BYTES];
    let mut pending = Vec::with_capacity(PTY_READ_BUFFER_BYTES);
    let mut eof = false;
    loop {
        let count = unsafe {
            libc::read(
                fd,
                buffer.as_mut_ptr().cast::<libc::c_void>(),
                buffer.len(),
            )
        };
        if count > 0 {
            pending.extend_from_slice(&buffer[..count as usize]);
            // Coalesce burst output for a short window so rapid stdout writes emit fewer
            // mutex acquisitions and broadcast frames.
            let deadline = Instant::now() + PTY_COALESCE_WINDOW;
            while pending.len() < PTY_COALESCE_MAX_BYTES {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                let timeout_ms = remaining.as_millis().min(i32::MAX as u128) as libc::c_int;
                if timeout_ms == 0 {
                    break;
                }
                let mut pfd = libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                };
                let polled = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
                if polled < 0 {
                    if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    eof = true;
                    break;
                }
                if polled == 0 || (pfd.revents & libc::POLLIN) == 0 {
                    break;
                }
                let max_more = (PTY_COALESCE_MAX_BYTES - pending.len()).min(buffer.len());
                let more = unsafe {
                    libc::read(fd, buffer.as_mut_ptr().cast::<libc::c_void>(), max_more)
                };
                if more > 0 {
                    pending.extend_from_slice(&buffer[..more as usize]);
                } else if more == 0 {
                    eof = true;
                    break;
                } else {
                    let error = std::io::Error::last_os_error();
                    if error.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    if error.kind() != std::io::ErrorKind::WouldBlock {
                        eof = true;
                    }
                    break;
                }
            }
            publish(&session, decode_ready(&mut pending, false));
            if eof {
                break;
            }
        } else if count == 0 {
            break;
        } else {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
    }
    publish(&session, decode_ready(&mut pending, true));
    unsafe {
        libc::close(fd);
    }

    let mut status: libc::c_int = 0;
    loop {
        let result = unsafe { libc::waitpid(session.child_pid, &mut status, 0) };
        if result < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        break;
    }
    let exit_code = if libc::WIFEXITED(status) {
        Some(libc::WEXITSTATUS(status))
    } else {
        None
    };

    let mut state = lock_state(&session.state);
    state.running = false;
    state.exit_code = exit_code;
    session.exit_cv.notify_all();
    let _ = session.tx.send(PtyEvent::Exit(exit_code));
}

/// Server-resolved launch context. A linked checkout has a separate project root.
pub struct PtyLocation {
    pub cwd: PathBuf,
    pub project_root: PathBuf,
    pub is_worktree: bool,
}

fn build_env(shell: &str, location: &PtyLocation, script: bool) -> Result<Vec<CString>> {
    use std::os::unix::ffi::OsStrExt;

    let mut values = Vec::new();
    let mut has_term = false;
    let mut has_shell = false;
    for (key, value) in std::env::vars_os() {
        // A server started inside another terminal may inherit unrelated paths.
        if key == "T3CODE_PROJECT_ROOT" || key == "T3CODE_WORKTREE_PATH" {
            continue;
        }
        if script && (key == "NO_COLOR" || key == "FORCE_COLOR") {
            continue;
        }
        has_term |= key == "TERM";
        has_shell |= key == "SHELL";
        let mut entry = key;
        entry.push("=");
        entry.push(&value);
        values.push(CString::new(entry.as_bytes())?);
    }
    if script {
        values.extend([CString::new("NO_COLOR=1")?, CString::new("FORCE_COLOR=0")?]);
    }
    if !has_term {
        values.push(CString::new("TERM=xterm-256color")?);
    }
    if !has_shell {
        values.push(CString::new(format!("SHELL={shell}"))?);
    }
    let mut add_path = |key: &str, path: &Path| -> Result<()> {
        let mut entry = std::ffi::OsString::from(key);
        entry.push(path);
        values.push(CString::new(entry.as_bytes())?);
        Ok(())
    };
    add_path("T3CODE_PROJECT_ROOT=", &location.project_root)?;
    if location.is_worktree {
        add_path("T3CODE_WORKTREE_PATH=", &location.cwd)?;
    }
    Ok(values)
}

/// Manages live Unix PTY sessions keyed by `TerminalId` and scoped to `ThreadId`.
#[derive(Clone, Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<TerminalId, Arc<PtySession>>>>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn get_session(&self, terminal_id: &TerminalId) -> Result<Arc<PtySession>> {
        let sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        sessions
            .get(terminal_id)
            .cloned()
            .ok_or_else(|| anyhow!("terminal session not found: {terminal_id}"))
    }

    /// Spawn a shell in a new PTY rooted at `cwd` for `thread_id`.
    pub fn create_session(
        &self,
        thread_id: &ThreadId,
        cwd: impl AsRef<Path>,
        req: TerminalCreateRequest,
    ) -> Result<TerminalSessionInfo> {
        let location = PtyLocation {
            cwd: cwd.as_ref().to_owned(),
            project_root: cwd.as_ref().to_owned(),
            is_worktree: false,
        };
        self.create_session_if(thread_id, location, req, || Ok(true))?
            .context("terminal owner unavailable")
    }

    /// Serialize the final owner check and insertion with lifecycle detachment.
    pub fn create_session_if(
        &self,
        thread_id: &ThreadId,
        location: PtyLocation,
        req: TerminalCreateRequest,
        active: impl FnOnce() -> Result<bool>,
    ) -> Result<Option<TerminalSessionInfo>> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if !active()? {
            return Ok(None);
        }
        let id = TerminalId::generate();
        let session = Self::spawn_session(thread_id, &location, req, id.clone(), id.to_string(), None)?;
        let info = session.info();
        sessions.insert(id, session);
        Ok(Some(info))
    }

    /// Only an explicit request for the observed, exited generation can start a shell.
    pub fn restart_exited(&self, id: &TerminalId, generation: &str, location: &PtyLocation) -> Result<TerminalSessionInfo> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let old = sessions.get(id).cloned().ok_or_else(|| anyhow!("terminal not found"))?;
        let state = lock_state(&old.state);
        if state.running || state.generation != generation {
            bail!("terminal is running or the observed session has changed");
        }
        let req = TerminalCreateRequest {
            stop_on_settle: Some(old.stop_on_settle),
            cols: state.cols, rows: state.rows, shell: Some(old.shell.clone()),
        };
        let next = Self::spawn_session(&old.thread_id, location, req, id.clone(), TerminalId::generate().to_string(), None)?;
        let info = next.info();
        sessions.insert(id.clone(), next);
        let _ = old.tx.send(PtyEvent::Replaced);
        Ok(info)
    }

    /// Run a trusted command in a new PTY without typing it into an interactive shell.
    /// A later manual restart always opens a normal shell and never reruns the command.
    pub fn run_script_if(
        &self,
        owner: &ThreadId,
        location: &PtyLocation,
        command: &str,
        stop_on_settle: bool,
        claim: impl FnOnce() -> Result<bool>,
    ) -> Result<Option<TerminalSessionInfo>> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if !claim()? {
            return Ok(None);
        }
        let id = TerminalId::generate();
        let req = TerminalCreateRequest {
            shell: None, cols: 80, rows: 24, stop_on_settle: Some(stop_on_settle),
        };
        let session = Self::spawn_session(owner, location, req, id.clone(), id.to_string(), Some(command))?;
        let info = session.info();
        sessions.insert(id, session);
        Ok(Some(info))
    }

    fn spawn_session(
        thread_id: &ThreadId, location: &PtyLocation, req: TerminalCreateRequest,
        id: TerminalId, generation: String, script: Option<&str>,
    ) -> Result<Arc<PtySession>> {
        let cwd = &location.cwd;
        let cwd_path = std::fs::canonicalize(cwd).with_context(|| {
            format!(
                "terminal working directory does not exist: {}",
                cwd.display()
            )
        })?;
        if !cwd_path.is_dir() {
            bail!(
                "terminal working directory is not a directory: {}",
                cwd_path.display()
            );
        }

        let cols = if req.cols == 0 { 80 } else { req.cols };
        let rows = if req.rows == 0 { 24 } else { req.rows };
        let shell = resolve_shell(req.shell.as_deref());
        let cwd_string = cwd_path.to_string_lossy().into_owned();

        let shell_c = CString::new(shell.clone()).map_err(|_| anyhow!("invalid shell path"))?;
        let cwd_c = CString::new(cwd_string.clone()).map_err(|_| anyhow!("invalid cwd"))?;
        let argv_storage = match script {
            Some(command) => vec![shell_c.clone(), CString::new("-c")?, CString::new(command)?],
            None => vec![shell_c.clone(), CString::new("-i")?],
        };
        let env_storage = build_env(&shell, location, script.is_some())?;
        let mut argv: Vec<*const libc::c_char> =
            argv_storage.iter().map(|value| value.as_ptr()).collect();
        argv.push(std::ptr::null());
        let mut envp: Vec<*const libc::c_char> =
            env_storage.iter().map(|value| value.as_ptr()).collect();
        envp.push(std::ptr::null());

        let mut master_fd: libc::c_int = -1;
        let mut slave_fd: libc::c_int = -1;
        let mut winsize = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let opened = unsafe {
            libc::openpty(
                &mut master_fd,
                &mut slave_fd,
                std::ptr::null_mut(),
                std::ptr::null_mut() as _,
                (&mut winsize as *mut libc::winsize) as _,
            )
        };
        if opened != 0 {
            return Err(std::io::Error::last_os_error()).context("openpty failed");
        }

        let pid = unsafe { libc::fork() };
        if pid < 0 {
            let error = std::io::Error::last_os_error();
            unsafe {
                libc::close(master_fd);
                libc::close(slave_fd);
            }
            return Err(error).context("fork failed");
        }

        if pid == 0 {
            // Child: only async-signal-safe libc calls from here on.
            unsafe {
                libc::setsid();
                libc::ioctl(slave_fd, libc::TIOCSCTTY as _, 0);
                libc::dup2(slave_fd, 0);
                libc::dup2(slave_fd, 1);
                libc::dup2(slave_fd, 2);
                if master_fd > 2 {
                    libc::close(master_fd);
                }
                if slave_fd > 2 {
                    libc::close(slave_fd);
                }
                libc::signal(libc::SIGPIPE, libc::SIG_DFL);
                libc::signal(libc::SIGCHLD, libc::SIG_DFL);
                libc::signal(libc::SIGINT, libc::SIG_DFL);
                libc::signal(libc::SIGTERM, libc::SIG_DFL);
                libc::signal(libc::SIGHUP, libc::SIG_DFL);
                if libc::chdir(cwd_c.as_ptr()) != 0 {
                    let message = b"mmq pty: chdir failed\n";
                    libc::write(
                        2,
                        message.as_ptr().cast::<libc::c_void>(),
                        message.len(),
                    );
                    libc::_exit(127);
                }
                libc::execve(shell_c.as_ptr(), argv.as_ptr(), envp.as_ptr());
                let message = b"mmq pty: exec failed\n";
                libc::write(
                    2,
                    message.as_ptr().cast::<libc::c_void>(),
                    message.len(),
                );
                libc::_exit(127);
            }
        }

        // Parent.
        unsafe {
            libc::close(slave_fd);
        }
        let reader_fd = unsafe { libc::dup(master_fd) };
        if reader_fd < 0 {
            let error = std::io::Error::last_os_error();
            signal_child(pid, libc::SIGKILL);
            unsafe {
                libc::close(master_fd);
            }
            return Err(error).context("failed to duplicate pty master fd");
        }
        let master_file = unsafe { File::from_raw_fd(master_fd) };

        let created_at = IsoDateTime::now();
        let (tx, _) = broadcast::channel(PTY_BROADCAST_CAPACITY);
        let session = Arc::new(PtySession {
            manual: Mutex::new(None),
            stop_on_settle: req.stop_on_settle.unwrap_or(false),
            last_input: Mutex::new(None),
            id: id.clone(),
            thread_id: thread_id.clone(),
            cwd: cwd_string,
            shell,
            created_at,
            child_pid: pid,
            master: Mutex::new(master_file),
            state: Mutex::new(SessionState {
                generation,
                running: true,
                exit_code: None,
                cols,
                rows,
                prefix: ReplayPrefix::default(),
                ring: VecDeque::with_capacity(PTY_RING_BUFFER_BYTES),
                sequence: 0,
            }),
            exit_cv: Condvar::new(),
            tx,
        });

        let reader_session = Arc::clone(&session);
        let thread_name = format!("cgear-pty-{id}");
        if let Err(error) = std::thread::Builder::new()
            .name(thread_name)
            .spawn(move || reader_loop(reader_fd, reader_session))
        {
            signal_child(pid, libc::SIGKILL);
            unsafe {
                libc::close(reader_fd);
            }
            return Err(anyhow!("failed to spawn pty reader thread: {error}"));
        }

        Ok(session)
    }

    /// Return a snapshot of buffered output plus a live broadcast receiver for `terminal_id`.
    /// Subscribing and snapshotting happen under the session lock so no output is lost or
    /// duplicated between the snapshot and the live stream.
    pub fn attach(
        &self,
        terminal_id: &TerminalId,
        cursor: Option<(&str, u64)>,
        max_history_bytes: usize,
    ) -> Result<(PtySnapshot, broadcast::Receiver<PtyEvent>)> {
        // Serialize subscription with replacement so we cannot miss its notification.
        let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let session = sessions.get(terminal_id).ok_or_else(|| anyhow!("terminal not found"))?;
        let state = lock_state(&session.state);
        let after = cursor.and_then(|(generation, sequence)| {
            (generation == state.generation).then_some(sequence)
        });
        let receiver = session.tx.subscribe();
        Ok((snapshot(&state, after, max_history_bytes), receiver))
    }

    /// Drop retained output without writing to the shell or changing its dimensions.
    pub fn clear_history(&self, terminal_id: &TerminalId, generation: &str) -> Result<()> {
        let session = self.get_session(terminal_id)?;
        let mut state = lock_state(&session.state);
        if state.generation != generation { bail!("terminal session changed"); }
        state.clear_history();
        // A subscriber reattaches under this same lock. Even if it misses the
        // event due to lag, the old generation cannot resume into the new ring.
        let _ = session.tx.send(PtyEvent::Replaced);
        Ok(())
    }

    /// Send input bytes to the session's PTY master.
    pub fn write_input(&self, terminal_id: &TerminalId, generation: &str, data: &str) -> Result<()> {
        let session = {
            let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let session = sessions.get(terminal_id).context("terminal session not found")?;
            if lock_state(&session.state).generation != generation {
                bail!("terminal session changed");
            }
            // Once a person or terminal emulator writes, never inject a later script.
            session.manual.lock().unwrap_or_else(|e| e.into_inner()).take();
            *session.last_input.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
            Arc::clone(session)
        };
        let mut master = session
            .master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        master
            .write_all(data.as_bytes())
            .with_context(|| format!("failed to write to terminal {terminal_id}"))?;
        let _ = master.flush();
        Ok(())
    }

    /// Resize the session's terminal window.
    pub fn resize(&self, terminal_id: &TerminalId, generation: &str, cols: u16, rows: u16) -> Result<()> {
        let cols = if cols == 0 { 80 } else { cols };
        let rows = if rows == 0 { 24 } else { rows };
        let session = self.get_session(terminal_id)?;
        if lock_state(&session.state).generation != generation {
            bail!("terminal session changed");
        }
        let winsize = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let master = session
            .master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let result = unsafe {
            libc::ioctl(
                master.as_raw_fd(),
                libc::TIOCSWINSZ as _,
                &winsize,
            )
        };
        if result != 0 {
            return Err(std::io::Error::last_os_error()).context("failed to resize terminal");
        }
        drop(master);
        let mut state = lock_state(&session.state);
        state.cols = cols;
        state.rows = rows;
        Ok(())
    }

    /// A terminal can still be using a mount after its thread hands off the workspace.
    pub fn has_running_session_under(&self, root: &Path) -> bool {
        self.sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .any(|s| Path::new(&s.cwd).starts_with(root) && lock_state(&s.state).running)
    }

    /// List sessions belonging to `thread_id`, ordered by creation time.
    pub fn list_sessions(&self, thread_id: &ThreadId) -> Vec<TerminalSessionInfo> {
        let sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut infos: Vec<TerminalSessionInfo> = sessions
            .values()
            .filter(|session| session.thread_id == *thread_id)
            .map(|session| session.info())
            .collect();
        infos.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        infos
    }

    /// Terminate the session's child process group and remove the session. Idempotent.
    pub fn close_session(&self, terminal_id: &TerminalId, generation: &str) -> Result<()> {
        let removed = {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(session) = sessions.get(terminal_id)
                && lock_state(&session.state).generation != generation
            {
                bail!("terminal session changed");
            }
            sessions.remove(terminal_id)
        };
        let Some(session) = removed else {
            return Ok(());
        };
        if Self::begin_close(&session) {
            Self::finish_close(&session);
        }
        Ok(())
    }

    fn take_sessions(&self, owners: &[ThreadId]) -> Vec<Arc<PtySession>> {
        let owners: std::collections::HashSet<_> = owners.iter().collect();
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
            .extract_if(|_, session| owners.contains(&session.thread_id))
            .map(|(_, session)| session)
            .collect()
    }

    /// Called on a blocking worker under the workspace's exclusive permit.
    pub fn drain_thread(&self, owner: &ThreadId) -> Result<()> {
        let sessions = self.take_sessions(std::slice::from_ref(owner));
        for session in &sessions {
            Self::begin_close(session);
        }
        for session in &sessions {
            Self::finish_close(session);
        }
        if sessions.iter().any(|session| lock_state(&session.state).running) {
            bail!("terminal still running on thread {owner}");
        }
        Ok(())
    }

    pub fn detach_threads(&self, owners: &[ThreadId]) -> Vec<tokio::task::JoinHandle<()>> {
        self.take_sessions(owners).into_iter()
            .filter(|session| Self::begin_close(session))
            .map(|session| tokio::task::spawn_blocking(move || Self::finish_close(&session)))
            .collect()
    }

    fn begin_close(session: &PtySession) -> bool {
        let _ = session.tx.send(PtyEvent::Detached);
        if !lock_state(&session.state).running {
            return false;
        }
        signal_child(session.child_pid, libc::SIGHUP);
        signal_child(session.child_pid, libc::SIGTERM);
        true
    }

    fn finish_close(session: &PtySession) {
        if !wait_until_exited(session, Duration::from_millis(300)) {
            signal_child(session.child_pid, libc::SIGKILL);
            let _ = wait_until_exited(session, Duration::from_millis(500));
        }
    }
}

#[cfg(test)]
mod replay_tests {
    use super::*;

    #[test]
    fn split_characters_and_trailing_invalid_bytes() {
        let mut pending = Vec::new();
        let mut output = String::new();
        for &byte in "汉字🦀".as_bytes() {
            pending.push(byte);
            output.push_str(&decode_ready(&mut pending, false));
        }
        assert_eq!(output, "汉字🦀");
        pending.extend([0xff, 0xe4]);
        assert_eq!(decode_ready(&mut pending, false), "�");
        assert_eq!(decode_ready(&mut pending, true), "�");
    }

    #[test]
    fn snapshot_continuation_survives_ring_eviction_and_smaller_budgets() {
        use TerminalContinuation::*;
        let mut state = SessionState {
            generation: "test".into(),
            running: true, exit_code: None, cols: 80, rows: 24,
            prefix: ReplayPrefix::default(), ring: VecDeque::new(), sequence: 0,
        };
        push_ring(&mut state, b"\x1b]0;");
        push_ring(&mut state, &vec![b'x'; PTY_RING_BUFFER_BYTES]);
        assert_eq!(snapshot(&state, None, 4).continuation, Some(Osc));
        push_ring(&mut state, b"\x07ok\x1b[31mred");
        assert_eq!(snapshot(&state, None, 6).continuation, Some(Csi));
        assert_eq!(snapshot(&state, None, 3).continuation, None);
        push_ring(&mut state, b"\x1bPunfinished");
        assert_eq!(snapshot(&state, None, 0).continuation, Some(StringControl));
        push_ring(&mut state, b"\x1b\\ok");
        assert_eq!(snapshot(&state, None, 2).continuation, None);
        assert_eq!(snapshot(&state, Some(0), 1).continuation, None);
    }

    #[test]
    fn clear_keeps_unfinished_control_state_but_no_output() {
        let mut state = SessionState {
            generation: "initial".into(),
            running: true, exit_code: None, cols: 80, rows: 24,
            prefix: ReplayPrefix::default(), ring: VecDeque::new(), sequence: 10,
        };
        push_ring(&mut state, b"old\x1b]0;title");
        state.clear_history();
        let cleared = snapshot(&state, None, 100);
        assert_eq!(cleared.continuation, Some(TerminalContinuation::Osc));
        assert!(cleared.data.is_empty() && cleared.running);
        assert_eq!(cleared.sequence, 0);
        push_ring(&mut state, b"tail\x07new");
        assert_eq!(snapshot(&state, None, 3).continuation, None);
        state.clear_history();
        assert_ne!(state.generation, cleared.generation);
        assert_eq!(state.prefix, ReplayPrefix::default());
    }

    #[test]
    fn screen_prefix_survives_eviction_clear_and_split_csi() {
        let mut state = SessionState {
            generation: "initial".into(),
            running: true, exit_code: None, cols: 80, rows: 24,
            prefix: ReplayPrefix::default(), ring: VecDeque::new(), sequence: 0,
        };
        push_ring(&mut state, b"main\x1b[?25;1049h");
        push_ring(&mut state, &vec![b'x'; PTY_RING_BUFFER_BYTES]);
        assert_eq!(snapshot(&state, None, PTY_RING_BUFFER_BYTES).alternate_screen, Some(1049));
        state.clear_history();
        push_ring(&mut state, b"\x1b[?1049lmain");
        let split = snapshot(&state, None, 7);
        assert_eq!(split.alternate_screen, Some(1049));
        assert_eq!(split.private_modes.as_deref(), Some("?10"));
        assert_eq!(split.data, "49lmain");
        assert_eq!(snapshot(&state, None, 4).alternate_screen, None);
        push_ring(&mut state, b"\x1b[?47h\x1b[?1047h");
        assert_eq!(snapshot(&state, None, 0).alternate_screen, Some(47));
        assert_eq!(snapshot(&state, Some(0), 0).alternate_screen, None);
        push_ring(&mut state, b"\x1bc\x1b]0;?1049h\x07");
        assert_eq!(snapshot(&state, None, 0).alternate_screen, None);
    }

    #[test]
    fn history_limit_cursor_and_utf8_boundaries() {
        let mut state = SessionState {
            generation: "test".into(),
            running: false, exit_code: Some(7), cols: 80, rows: 24,
            prefix: ReplayPrefix::default(), ring: VecDeque::new(), sequence: 100,
        };
        push_ring(&mut state, "abc🦀ok".as_bytes());
        let snap = snapshot(&state, None, 4);
        assert_eq!(snap.data, "ok");
        assert!(snap.replace && !snap.running);
        assert_eq!(snap.exit_code, Some(7));
        assert_eq!(snapshot(&state, Some(94), 6).data, "🦀ok");
        assert!(!snapshot(&state, Some(94), 6).replace);
        for cursor in [1, 92, 95, 101] {
            assert!(snapshot(&state, Some(cursor), 6).replace);
        }
        assert_eq!(snapshot(&state, None, 0).data, "");
        assert!(!snapshot(&state, Some(100), 0).replace);
    }

    #[test]
    fn burst_output_coalesces_after_attach() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");
        let manager = PtyManager::new();
        let thread_id = ThreadId::new("thread_pty_coalesce");
        let cwd = std::env::temp_dir();
        let payload = std::env::temp_dir().join(format!(
            "cgear-pty-coalesce-{}.txt",
            uuid::Uuid::new_v4()
        ));
        let total_expected = 1024 * 1024usize;
        {
            let mut file = std::fs::File::create(&payload).expect("create payload");
            let chunk = vec![b'A'; 64 * 1024];
            for _ in 0..(total_expected / chunk.len()) {
                file.write_all(&chunk).expect("write payload");
            }
        }
        // Gate the burst until after `attach()` has subscribed so no output can be missed.
        let quoted_payload = format!("'{}'", payload.to_string_lossy().replace('\'', "'\\''"));
        let command = format!(
            "printf 'READY\\n'; IFS= read -r _; printf 'START:'; cat {quoted_payload}; printf ':END'"
        );
        let info = manager
            .run_script_if(
                &thread_id,
                &PtyLocation {
                    cwd: cwd.clone(),
                    project_root: cwd.clone(),
                    is_worktree: false,
                },
                &command,
                false,
                || Ok(true),
            )
            .expect("run_script_if")
            .expect("session created");
        let (snapshot, mut rx) = manager.attach(&info.id, None, usize::MAX).expect("attach");
        let (burst_frames, burst_bytes) = rt.block_on(async {
            let mut pre = snapshot.data;
            while !pre.contains("READY") {
                match tokio::time::timeout(Duration::from_secs(10), rx.recv())
                    .await
                    .expect("ready timeout")
                {
                    Ok(PtyEvent::Output { data, .. }) => pre.push_str(&data),
                    Ok(_) => {}
                    Err(err) => panic!("unexpected error waiting for READY: {err}"),
                }
            }
            manager
                .write_input(&info.id, info.id.as_str(), "\n")
                .expect("release burst");

            let mut collected = String::new();
            let mut frames_during_burst = 0usize;
            let mut in_burst = false;
            loop {
                match tokio::time::timeout(Duration::from_secs(15), rx.recv())
                    .await
                    .expect("pty receive timeout")
                {
                    Ok(PtyEvent::Output { data, .. }) => {
                        let prev_len = collected.len();
                        collected.push_str(&data);
                        let has_start = collected.contains("START:");
                        let has_end = collected.contains(":END");
                        if has_start && !in_burst {
                            in_burst = true;
                            frames_during_burst += 1;
                        } else if in_burst && (!has_end || collected.len() > prev_len) {
                            frames_during_burst += 1;
                        }
                        if has_end {
                            in_burst = false;
                        }
                    }
                    Ok(PtyEvent::Exit(code)) => {
                        assert_eq!(code, Some(0));
                        break;
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        panic!("unexpected broadcast lag: {skipped}");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            let start = collected.find("START:").expect("START marker") + "START:".len();
            let end = collected[start..].find(":END").expect("END marker") + start;
            let payload_str = &collected[start..end];
            assert!(
                payload_str.bytes().all(|b| b == b'A'),
                "unexpected byte inside burst payload"
            );
            (frames_during_burst, payload_str.len())
        });
        let _ = std::fs::remove_file(&payload);
        assert_eq!(burst_bytes, total_expected);
        // Verify genuine coalescing (strictly fewer frames than 4 KiB uncoalesced pipe reads)
        // without imposing a brittle ceiling that could flake under CI scheduling load.
        let uncoalesced_4k_frames = total_expected / 4096;
        assert!(
            burst_frames > 0 && burst_frames < uncoalesced_4k_frames,
            "expected coalesced PTY frames for 1 MiB burst (< {uncoalesced_4k_frames}), got {burst_frames}"
        );
    }

    #[test]
    fn wait_until_exited_blocks_until_condvar_wakeup() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");
        let manager = PtyManager::new();
        let thread_id = ThreadId::new("thread_pty_condvar_wait");
        let cwd = std::env::temp_dir();
        let info = manager
            .run_script_if(
                &thread_id,
                &PtyLocation {
                    cwd: cwd.clone(),
                    project_root: cwd.clone(),
                    is_worktree: false,
                },
                "printf 'WAITING\\n'; IFS= read -r _; exit 0",
                false,
                || Ok(true),
            )
            .expect("run_script_if")
            .expect("session created");
        let session = manager.get_session(&info.id).expect("session lookup");
        let (snapshot, mut rx) = manager.attach(&info.id, None, usize::MAX).expect("attach");
        rt.block_on(async {
            let mut seen = snapshot.data;
            while !seen.contains("WAITING") {
                match tokio::time::timeout(Duration::from_secs(10), rx.recv())
                    .await
                    .expect("waiting marker timeout")
                {
                    Ok(PtyEvent::Output { data, .. }) => seen.push_str(&data),
                    Ok(_) => {}
                    Err(err) => panic!("unexpected error waiting for WAITING: {err}"),
                }
            }
        });
        assert!(session.info().running, "child should still be running");

        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let waiter_session = Arc::clone(&session);
        let waiter = std::thread::spawn(move || {
            let exited = wait_until_exited(&waiter_session, Duration::from_secs(10));
            let _ = done_tx.send(exited);
        });

        // Confirm the waiter stays blocked while the child is still alive.
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            done_rx.try_recv().is_err(),
            "wait_until_exited returned while child was still running"
        );
        assert!(session.info().running);

        // Signal the child to exit and confirm the blocked waiter wakes up cleanly.
        manager
            .write_input(&info.id, info.id.as_str(), "\n")
            .expect("release child");
        assert_eq!(
            done_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("waiter should wake on exit"),
            true
        );
        waiter.join().expect("waiter thread");
        assert!(!session.info().running);
    }
}
