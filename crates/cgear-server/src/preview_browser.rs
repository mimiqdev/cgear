//! Server-side lazy Headless Chromium manager and CDP bridge for `preview_*` MCP tools.
//!
//! Launches Chromium lazily on the first `preview_open` / `preview_navigate`, reaps idle
//! browser processes automatically, and guarantees clean teardown on shutdown or drop.

mod cdp;
pub mod url_guard;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use cgear_contracts::{IsoDateTime, ThreadId, ThreadPreviewState};
use cgear_core::AttachmentStore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, broadcast, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;

pub use cdp::PreviewConsoleEntry;
use cdp::{CdpClient, MAX_CONSOLE_ENTRIES, SessionEventState};
pub use url_guard::{
    AllowedOrigin, DiscoveredBrowser, build_loopback_port_url, discover_browser_binary,
    parse_allowed_origins_env, validate_preview_url_syntax, validate_preview_url_with_dns,
};

pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 600;
pub const DEFAULT_VIEWPORT_WIDTH: u32 = 1280;
pub const DEFAULT_VIEWPORT_HEIGHT: u32 = 800;
pub const MAX_VIEWPORT_DIM: u32 = 4096;
pub const MIN_VIEWPORT_DIM: u32 = 200;
const SNAPSHOT_TEXT_MAX_BYTES: usize = 20_000;
pub const DEFAULT_LAUNCH_TIMEOUT_SECS: u64 = 30;
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(DEFAULT_LAUNCH_TIMEOUT_SECS);
const CDP_TIMEOUT: Duration = Duration::from_secs(15);
const PAGE_LOAD_TIMEOUT: Duration = Duration::from_secs(12);
const SANDBOX_ERROR_SIGNATURES: &[&str] = &[
    "No usable sandbox",
    "ZygoteHostImpl::Init",
    "zygote_host_impl_linux",
    "Running as root without --no-sandbox",
];

fn line_indicates_sandbox_failure(line: &str) -> bool {
    SANDBOX_ERROR_SIGNATURES
        .iter()
        .any(|sig| line.contains(sig))
}

struct LaunchFailure {
    message: String,
    sandbox_failure: bool,
}

#[derive(Debug, Clone)]
pub struct PreviewBrowserConfig {
    pub browser_bin: Option<PathBuf>,
    pub idle_timeout: Duration,
    pub server_port: u16,
    pub allowed_origins: Vec<AllowedOrigin>,
    pub disable_sandbox: bool,
}

impl PreviewBrowserConfig {
    pub fn from_env(server_port: u16) -> Self {
        let browser_bin = std::env::var_os("CGEAR_PREVIEW_BROWSER_BIN")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let idle_timeout_secs = std::env::var("CGEAR_PREVIEW_IDLE_TIMEOUT_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_IDLE_TIMEOUT_SECS);
        let allowed_origins = std::env::var("CGEAR_PREVIEW_ALLOWED_ORIGINS")
            .ok()
            .map(|raw| parse_allowed_origins_env(&raw))
            .unwrap_or_default();
        let disable_sandbox = std::env::var("CGEAR_PREVIEW_BROWSER_SANDBOX")
            .ok()
            .is_some_and(|v| v.trim() == "0");
        Self {
            browser_bin,
            idle_timeout: Duration::from_secs(idle_timeout_secs),
            server_port,
            allowed_origins,
            disable_sandbox,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewViewport {
    pub width: u32,
    pub height: u32,
}

impl Default for PreviewViewport {
    fn default() -> Self {
        Self {
            width: DEFAULT_VIEWPORT_WIDTH,
            height: DEFAULT_VIEWPORT_HEIGHT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTabSummary {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub viewport: PreviewViewport,
    pub loading: bool,
    pub console_count: usize,
    pub error_count: u64,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewStatusResponse {
    pub available: bool,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewport: Option<PreviewViewport>,
    #[serde(default)]
    pub tabs: Vec<PreviewTabSummary>,
}

#[derive(Debug, Clone)]
pub enum ClickTarget {
    Ref(String),
    Selector(String),
    Point { x: f64, y: f64 },
}

#[derive(Debug, Clone)]
pub struct HtmlRenderOutput {
    pub png_bytes: Vec<u8>,
    pub width: u32,
    pub content_height: u32,
    pub captured_height: u32,
    pub console_messages: Vec<PreviewConsoleEntry>,
}

#[derive(Debug, Clone)]
pub struct PreviewError {
    pub code: &'static str,
    pub message: String,
}

impl PreviewError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self::new("browser_unavailable", message)
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    fn ssrf(message: impl Into<String>) -> Self {
        Self::new("ssrf_blocked", message)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new("tab_not_found", message)
    }

    fn cdp(message: impl Into<String>) -> Self {
        Self::new("preview_error", message)
    }
}

struct BrowserTab {
    tab_id: String,
    thread_id: ThreadId,
    target_id: String,
    session_id: String,
    events: Arc<Mutex<SessionEventState>>,
    url: String,
    title: String,
    viewport: PreviewViewport,
    updated_at: IsoDateTime,
}

impl BrowserTab {
    async fn summary(&self) -> PreviewTabSummary {
        let ev = self.events.lock().await;
        PreviewTabSummary {
            tab_id: self.tab_id.clone(),
            url: self.url.clone(),
            title: self.title.clone(),
            viewport: self.viewport.clone(),
            loading: ev.loading,
            console_count: ev.console.len(),
            error_count: ev.error_count,
            updated_at: self.updated_at.clone(),
        }
    }

    fn to_thread_state(&self) -> ThreadPreviewState {
        ThreadPreviewState {
            thread_id: self.thread_id.clone(),
            active: true,
            tab_id: Some(self.tab_id.clone()),
            url: Some(self.url.clone()),
            title: Some(self.title.clone()),
            viewport_width: Some(self.viewport.width),
            viewport_height: Some(self.viewport.height),
            updated_at: self.updated_at.clone(),
        }
    }
}

struct BrowserProcess {
    child: Child,
    pid: Option<u32>,
    user_data_dir: PathBuf,
    cdp: Arc<CdpClient>,
    stderr_task: Option<JoinHandle<()>>,
    tabs: HashMap<String, BrowserTab>,
    thread_active_tab: HashMap<ThreadId, String>,
    last_activity: Instant,
}

impl BrowserProcess {
    fn touch(&mut self) {
        self.last_activity = Instant::now();
    }

    async fn close_tab_cdp(&self, tab: &BrowserTab) {
        self.cdp.unregister_session(&tab.session_id).await;
        let _ = self
            .cdp
            .send(
                None,
                "Target.closeTarget",
                json!({ "targetId": tab.target_id }),
                Duration::from_secs(3),
            )
            .await;
    }

    async fn shutdown(mut self) {
        let _ = self
            .cdp
            .send(None, "Browser.close", json!({}), Duration::from_secs(2))
            .await;
        self.cdp.close().await;
        if let Some(task) = self.stderr_task.take() {
            task.abort();
        }
        terminate_child_and_group(&mut self.child, self.pid).await;
        let _ = std::fs::remove_dir_all(&self.user_data_dir);
    }
}

struct ProcessDropGuard {
    pid: Option<u32>,
    user_data_dir: Option<PathBuf>,
}

impl Drop for ProcessDropGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.pid.take() {
            kill_pid_or_group_sync(pid, true);
        }
        if let Some(dir) = self.user_data_dir.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

struct Inner {
    config: StdMutex<PreviewBrowserConfig>,
    process: Mutex<Option<BrowserProcess>>,
    /// Mirrors active browser PID & profile dir for synchronous `Drop` cleanup.
    live_guard: StdMutex<ProcessDropGuard>,
    thread_states: StdMutex<HashMap<ThreadId, ThreadPreviewState>>,
    updates_tx: broadcast::Sender<(ThreadId, ThreadPreviewState)>,
    reaper_task: StdMutex<Option<JoinHandle<()>>>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Ok(mut task) = self.reaper_task.lock() {
            if let Some(handle) = task.take() {
                handle.abort();
            }
        }
        if let Ok(mut guard) = self.live_guard.lock() {
            if let Some(pid) = guard.pid.take() {
                kill_pid_or_group_sync(pid, true);
            }
            if let Some(dir) = guard.user_data_dir.take() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
}

#[derive(Clone)]
pub struct PreviewBrowserManager {
    inner: Arc<Inner>,
}

impl PreviewBrowserManager {
    pub fn new(config: PreviewBrowserConfig) -> Self {
        let (updates_tx, _) = broadcast::channel(128);
        Self {
            inner: Arc::new(Inner {
                config: StdMutex::new(config),
                process: Mutex::new(None),
                live_guard: StdMutex::new(ProcessDropGuard {
                    pid: None,
                    user_data_dir: None,
                }),
                thread_states: StdMutex::new(HashMap::new()),
                updates_tx,
                reaper_task: StdMutex::new(None),
            }),
        }
    }

    pub fn config(&self) -> PreviewBrowserConfig {
        self.inner.config.lock().expect("preview config poisoned").clone()
    }

    pub fn set_config(&self, config: PreviewBrowserConfig) {
        *self.inner.config.lock().expect("preview config poisoned") = config;
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(ThreadId, ThreadPreviewState)> {
        self.inner.updates_tx.subscribe()
    }

    pub fn thread_preview_state(&self, thread_id: &ThreadId) -> ThreadPreviewState {
        self.inner
            .thread_states
            .lock()
            .expect("preview states poisoned")
            .get(thread_id)
            .cloned()
            .unwrap_or_else(|| ThreadPreviewState {
                thread_id: thread_id.clone(),
                active: false,
                tab_id: None,
                url: None,
                title: None,
                viewport_width: None,
                viewport_height: None,
                updated_at: IsoDateTime::now(),
            })
    }

    /// Returns the currently running Chromium child PID (if any), for lifecycle verification.
    pub fn active_pid(&self) -> Option<u32> {
        self.inner.live_guard.lock().ok().and_then(|g| g.pid)
    }

    fn emit_thread_state(&self, state: ThreadPreviewState) {
        let tid = state.thread_id.clone();
        if let Ok(mut map) = self.inner.thread_states.lock() {
            if state.active {
                map.insert(tid.clone(), state.clone());
            } else {
                map.remove(&tid);
            }
        }
        let _ = self.inner.updates_tx.send((tid, state));
    }

    pub fn start_idle_reaper(&self) {
        let mut slot = self.inner.reaper_task.lock().expect("reaper lock poisoned");
        if slot.as_ref().is_some_and(|h| !h.is_finished()) {
            return;
        }
        let manager = self.clone();
        let handle = tokio::spawn(async move {
            loop {
                let idle_timeout = manager.config().idle_timeout;
                let poll = (idle_timeout / 4)
                    .max(Duration::from_millis(200))
                    .min(Duration::from_secs(30));
                tokio::time::sleep(poll).await;
                let _ = manager.reap_if_idle().await;
            }
        });
        *slot = Some(handle);
    }

    /// Reaps the Chromium child if idle longer than `idle_timeout`. Returns `true` if reaped.
    pub async fn reap_if_idle(&self) -> bool {
        let idle_timeout = self.config().idle_timeout;
        let to_shutdown = {
            let mut guard = self.inner.process.lock().await;
            let Some(proc) = guard.as_mut() else {
                return false;
            };
            let exited = proc.child.try_wait().ok().flatten().is_some();
            if exited || proc.last_activity.elapsed() >= idle_timeout {
                guard.take()
            } else {
                None
            }
        };
        if let Some(proc) = to_shutdown {
            let affected_threads: Vec<ThreadId> = proc
                .tabs
                .values()
                .map(|t| t.thread_id.clone())
                .collect();
            self.clear_live_guard();
            proc.shutdown().await;
            for tid in affected_threads {
                self.emit_inactive(&tid);
            }
            return true;
        }
        false
    }

    fn emit_inactive(&self, thread_id: &ThreadId) {
        self.emit_thread_state(ThreadPreviewState {
            thread_id: thread_id.clone(),
            active: false,
            tab_id: None,
            url: None,
            title: None,
            viewport_width: None,
            viewport_height: None,
            updated_at: IsoDateTime::now(),
        });
    }

    fn clear_live_guard(&self) {
        if let Ok(mut g) = self.inner.live_guard.lock() {
            g.pid = None;
            g.user_data_dir = None;
        }
    }

    fn set_live_guard(&self, pid: Option<u32>, user_data_dir: PathBuf) {
        if let Ok(mut g) = self.inner.live_guard.lock() {
            g.pid = pid;
            g.user_data_dir = Some(user_data_dir);
        }
    }

    pub async fn shutdown(&self) {
        if let Ok(mut slot) = self.inner.reaper_task.lock() {
            if let Some(handle) = slot.take() {
                handle.abort();
            }
        }
        let proc = { self.inner.process.lock().await.take() };
        if let Some(proc) = proc {
            let affected_threads: Vec<ThreadId> = proc
                .tabs
                .values()
                .map(|t| t.thread_id.clone())
                .collect();
            self.clear_live_guard();
            proc.shutdown().await;
            for tid in affected_threads {
                self.emit_inactive(&tid);
            }
        } else {
            self.clear_live_guard();
        }
    }

    pub async fn close_thread(&self, thread_id: &ThreadId) -> ThreadPreviewState {
        let mut guard = self.inner.process.lock().await;
        if let Some(proc) = guard.as_mut() {
            let tab_ids: Vec<String> = proc
                .tabs
                .iter()
                .filter(|(_, tab)| &tab.thread_id == thread_id)
                .map(|(id, _)| id.clone())
                .collect();
            proc.thread_active_tab.remove(thread_id);
            for id in tab_ids {
                if let Some(tab) = proc.tabs.remove(&id) {
                    proc.close_tab_cdp(&tab).await;
                }
            }
            proc.touch();
        }
        drop(guard);
        let state = ThreadPreviewState {
            thread_id: thread_id.clone(),
            active: false,
            tab_id: None,
            url: None,
            title: None,
            viewport_width: None,
            viewport_height: None,
            updated_at: IsoDateTime::now(),
        };
        self.emit_thread_state(state.clone());
        state
    }

    pub fn schedule_close_threads(&self, owners: &[ThreadId]) {
        if owners.is_empty() {
            return;
        }
        let manager = self.clone();
        let owned: Vec<ThreadId> = owners.to_vec();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                for tid in owned {
                    manager.close_thread(&tid).await;
                }
            });
        }
    }

    /// Reports browser availability and thread tab state WITHOUT launching Chromium.
    pub async fn status(&self, thread_id: &ThreadId, tab_id: Option<&str>) -> PreviewStatusResponse {
        let config = self.config();
        let discovered = discover_browser_binary(config.browser_bin.as_deref());
        let (available, browser_path, reason) = match discovered {
            Ok(found) => (true, Some(found.path.display().to_string()), None),
            Err(msg) => (false, None, Some(msg)),
        };

        let guard = self.inner.process.lock().await;
        let Some(proc) = guard.as_ref() else {
            return PreviewStatusResponse {
                available,
                active: false,
                reason,
                browser_path,
                tab_id: None,
                url: None,
                title: None,
                viewport: None,
                tabs: Vec::new(),
            };
        };

        let mut tabs = Vec::new();
        for tab in proc.tabs.values() {
            if &tab.thread_id == thread_id {
                tabs.push(tab.summary().await);
            }
        }
        let selected_id = tab_id
            .map(ToOwned::to_owned)
            .or_else(|| proc.thread_active_tab.get(thread_id).cloned());
        let selected = selected_id
            .as_deref()
            .and_then(|id| tabs.iter().find(|t| t.tab_id == id))
            .or_else(|| tabs.first());

        PreviewStatusResponse {
            available,
            active: true,
            reason,
            browser_path,
            tab_id: selected.map(|t| t.tab_id.clone()),
            url: selected.map(|t| t.url.clone()),
            title: selected.map(|t| t.title.clone()),
            viewport: selected.map(|t| t.viewport.clone()),
            tabs,
        }
    }

    async fn ensure_process_locked<'a>(
        &self,
        guard: &'a mut Option<BrowserProcess>,
    ) -> Result<&'a mut BrowserProcess, PreviewError> {
        let alive = match guard.as_mut() {
            Some(existing) => existing.child.try_wait().ok().flatten().is_none(),
            None => false,
        };
        if alive {
            let existing = guard.as_mut().expect("alive process present");
            existing.touch();
            return Ok(existing);
        }
        if let Some(dead) = guard.take() {
            self.clear_live_guard();
            dead.shutdown().await;
        }

        let config = self.config();
        let browser = discover_browser_binary(config.browser_bin.as_deref())
            .map_err(PreviewError::unavailable)?;
        let disable_sandbox = config.disable_sandbox || is_running_as_root();

        let spawned = match launch_chromium(&browser, disable_sandbox).await {
            Ok(proc) => proc,
            Err(err) if !disable_sandbox && err.sandbox_failure => {
                tracing::warn!(
                    browser = %browser.path.display(),
                    "Chromium sandbox unavailable; retrying once with --no-sandbox"
                );
                launch_chromium(&browser, true)
                    .await
                    .map_err(|retry| PreviewError::unavailable(retry.message))?
            }
            Err(err) => return Err(PreviewError::unavailable(err.message)),
        };

        self.set_live_guard(spawned.pid, spawned.user_data_dir.clone());
        *guard = Some(spawned);
        Ok(guard.as_mut().expect("just inserted"))
    }

    pub async fn open(
        &self,
        thread_id: &ThreadId,
        raw_url: &str,
        tab_id: Option<&str>,
        reuse_existing_tab: bool,
        viewport: Option<PreviewViewport>,
    ) -> Result<PreviewStatusResponse, PreviewError> {
        let config = self.config();
        let validated = validate_preview_url_with_dns(
            raw_url,
            config.server_port,
            &config.allowed_origins,
        )
        .await
        .map_err(PreviewError::ssrf)?;

        let desired_viewport = clamp_viewport(viewport.unwrap_or_default());

        let (response, thread_state) = {
            let mut guard = self.inner.process.lock().await;
            let proc = self.ensure_process_locked(&mut guard).await?;
            proc.touch();

            let reusable_id = tab_id
                .map(ToOwned::to_owned)
                .filter(|id| {
                    proc.tabs
                        .get(id)
                        .is_some_and(|t| &t.thread_id == thread_id)
                })
                .or_else(|| {
                    reuse_existing_tab
                        .then(|| proc.thread_active_tab.get(thread_id).cloned())
                        .flatten()
                        .filter(|id| proc.tabs.contains_key(id))
                });

            let active_tab_id = if let Some(existing_id) = reusable_id {
                if let Some(tab) = proc.tabs.get_mut(&existing_id) {
                    apply_viewport(&proc.cdp, &tab.session_id, &desired_viewport).await?;
                    tab.viewport = desired_viewport.clone();
                }
                existing_id
            } else {
                let new_tab = create_tab(&proc.cdp, thread_id, desired_viewport.clone()).await?;
                let id = new_tab.tab_id.clone();
                proc.tabs.insert(id.clone(), new_tab);
                id
            };

            proc.thread_active_tab
                .insert(thread_id.clone(), active_tab_id.clone());

            let tab = proc
                .tabs
                .get_mut(&active_tab_id)
                .ok_or_else(|| PreviewError::not_found("Preview tab disappeared."))?;
            navigate_and_verify(&proc.cdp, tab, &validated.href, &config).await?;
            let state = tab.to_thread_state();
            let resp = build_status_locked(proc, thread_id, Some(&active_tab_id), &config).await;
            (resp, state)
        };

        self.emit_thread_state(thread_state);
        Ok(response)
    }

    pub async fn navigate(
        &self,
        thread_id: &ThreadId,
        raw_url: &str,
        tab_id: Option<&str>,
    ) -> Result<PreviewStatusResponse, PreviewError> {
        let config = self.config();
        let validated = validate_preview_url_with_dns(
            raw_url,
            config.server_port,
            &config.allowed_origins,
        )
        .await
        .map_err(PreviewError::ssrf)?;

        let (response, thread_state) = {
            let mut guard = self.inner.process.lock().await;
            let proc = self.ensure_process_locked(&mut guard).await?;
            proc.touch();

            let resolved_id = resolve_thread_tab_id(proc, thread_id, tab_id);
            let active_tab_id = if let Some(id) = resolved_id {
                id
            } else {
                let new_tab =
                    create_tab(&proc.cdp, thread_id, PreviewViewport::default()).await?;
                let id = new_tab.tab_id.clone();
                proc.tabs.insert(id.clone(), new_tab);
                proc.thread_active_tab
                    .insert(thread_id.clone(), id.clone());
                id
            };

            let tab = proc
                .tabs
                .get_mut(&active_tab_id)
                .ok_or_else(|| PreviewError::not_found("Preview tab not found."))?;
            navigate_and_verify(&proc.cdp, tab, &validated.href, &config).await?;
            let state = tab.to_thread_state();
            let resp = build_status_locked(proc, thread_id, Some(&active_tab_id), &config).await;
            (resp, state)
        };

        self.emit_thread_state(thread_state);
        Ok(response)
    }

    pub async fn snapshot(
        &self,
        thread_id: &ThreadId,
        tab_id: Option<&str>,
    ) -> Result<Value, PreviewError> {
        let mut guard = self.inner.process.lock().await;
        let proc = guard
            .as_mut()
            .ok_or_else(|| PreviewError::not_found("No active preview browser. Call `preview_open` first."))?;
        proc.touch();
        let id = require_thread_tab_id(proc, thread_id, tab_id)?;
        let tab = proc
            .tabs
            .get_mut(&id)
            .ok_or_else(|| PreviewError::not_found(format!("Preview tab `{id}` not found.")))?;

        let result = eval_json(&proc.cdp, &tab.session_id, SNAPSHOT_SCRIPT).await?;
        let url = result
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or(&tab.url)
            .to_owned();
        let title = result
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(&tab.title)
            .to_owned();
        tab.url = url.clone();
        tab.title = title.clone();
        tab.updated_at = IsoDateTime::now();

        let raw_text = result.get("text").and_then(Value::as_str).unwrap_or("");
        let (text, text_truncated) = truncate_utf8(raw_text, SNAPSHOT_TEXT_MAX_BYTES);
        let elements = result
            .get("elements")
            .cloned()
            .unwrap_or_else(|| json!([]));

        Ok(json!({
            "tabId": tab.tab_id,
            "url": url,
            "title": title,
            "viewport": tab.viewport,
            "text": text,
            "textTruncated": text_truncated,
            "elements": elements,
        }))
    }

    pub async fn click(
        &self,
        thread_id: &ThreadId,
        tab_id: Option<&str>,
        target: ClickTarget,
        button: &str,
        click_count: u32,
    ) -> Result<Value, PreviewError> {
        let config = self.config();
        let cdp_button = match button.to_ascii_lowercase().as_str() {
            "left" | "" => "left",
            "right" => "right",
            "middle" => "middle",
            other => {
                return Err(PreviewError::invalid(format!(
                    "Invalid mouse button `{other}`; expected left, middle, or right."
                )));
            }
        };
        let clicks = click_count.clamp(1, 3);

        let (payload, thread_state) = {
            let mut guard = self.inner.process.lock().await;
            let proc = guard.as_mut().ok_or_else(|| {
                PreviewError::not_found("No active preview browser. Call `preview_open` first.")
            })?;
            proc.touch();
            let id = require_thread_tab_id(proc, thread_id, tab_id)?;
            let tab = proc
                .tabs
                .get_mut(&id)
                .ok_or_else(|| PreviewError::not_found(format!("Preview tab `{id}` not found.")))?;

            let (x, y, used_ref, used_selector) = match target {
                ClickTarget::Point { x, y } => {
                    if !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 {
                        return Err(PreviewError::invalid(
                            "Click coordinates `x` and `y` must be finite non-negative numbers.",
                        ));
                    }
                    (x, y, None, None)
                }
                ClickTarget::Ref(ref r) => {
                    let expr = resolve_element_point_script(Some(r), None);
                    let pt = eval_json(&proc.cdp, &tab.session_id, &expr).await?;
                    if let Some(err) = pt.get("error").and_then(Value::as_str) {
                        return Err(PreviewError::not_found(err));
                    }
                    let x = pt.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                    let y = pt.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                    (x, y, Some(r.clone()), None)
                }
                ClickTarget::Selector(ref sel) => {
                    let expr = resolve_element_point_script(None, Some(sel));
                    let pt = eval_json(&proc.cdp, &tab.session_id, &expr).await?;
                    if let Some(err) = pt.get("error").and_then(Value::as_str) {
                        return Err(PreviewError::not_found(err));
                    }
                    let x = pt.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                    let y = pt.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                    (x, y, None, Some(sel.clone()))
                }
            };

            let buttons_mask = match cdp_button {
                "right" => 2,
                "middle" => 4,
                _ => 1,
            };
            proc.cdp
                .send(
                    Some(&tab.session_id),
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseMoved", "x": x, "y": y }),
                    CDP_TIMEOUT,
                )
                .await
                .map_err(PreviewError::cdp)?;
            proc.cdp
                .send(
                    Some(&tab.session_id),
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": "mousePressed",
                        "x": x,
                        "y": y,
                        "button": cdp_button,
                        "buttons": buttons_mask,
                        "clickCount": clicks
                    }),
                    CDP_TIMEOUT,
                )
                .await
                .map_err(PreviewError::cdp)?;
            proc.cdp
                .send(
                    Some(&tab.session_id),
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": "mouseReleased",
                        "x": x,
                        "y": y,
                        "button": cdp_button,
                        "buttons": 0,
                        "clickCount": clicks
                    }),
                    CDP_TIMEOUT,
                )
                .await
                .map_err(PreviewError::cdp)?;

            tokio::time::sleep(Duration::from_millis(120)).await;
            verify_and_refresh_tab(&proc.cdp, tab, &config).await?;
            let state = tab.to_thread_state();
            let payload = json!({
                "tabId": tab.tab_id,
                "url": tab.url,
                "title": tab.title,
                "clicked": {
                    "x": x,
                    "y": y,
                    "ref": used_ref,
                    "selector": used_selector,
                }
            });
            (payload, state)
        };

        self.emit_thread_state(thread_state);
        Ok(payload)
    }

    pub async fn type_text(
        &self,
        thread_id: &ThreadId,
        tab_id: Option<&str>,
        element_ref: Option<&str>,
        selector: Option<&str>,
        text: &str,
        clear: bool,
        submit: bool,
    ) -> Result<Value, PreviewError> {
        let config = self.config();
        let (payload, thread_state) = {
            let mut guard = self.inner.process.lock().await;
            let proc = guard.as_mut().ok_or_else(|| {
                PreviewError::not_found("No active preview browser. Call `preview_open` first.")
            })?;
            proc.touch();
            let id = require_thread_tab_id(proc, thread_id, tab_id)?;
            let tab = proc
                .tabs
                .get_mut(&id)
                .ok_or_else(|| PreviewError::not_found(format!("Preview tab `{id}` not found.")))?;

            if element_ref.is_some() || selector.is_some() {
                let expr = focus_element_script(element_ref, selector, clear);
                let focus_res = eval_json(&proc.cdp, &tab.session_id, &expr).await?;
                if let Some(err) = focus_res.get("error").and_then(Value::as_str) {
                    return Err(PreviewError::not_found(err));
                }
            } else if clear {
                let _ = eval_json(&proc.cdp, &tab.session_id, CLEAR_ACTIVE_ELEMENT_SCRIPT).await;
            }

            if !text.is_empty() {
                proc.cdp
                    .send(
                        Some(&tab.session_id),
                        "Input.insertText",
                        json!({ "text": text }),
                        CDP_TIMEOUT,
                    )
                    .await
                    .map_err(PreviewError::cdp)?;
            }

            if submit {
                for kind in ["keyDown", "keyUp"] {
                    let mut params = json!({
                        "type": kind,
                        "key": "Enter",
                        "code": "Enter",
                        "windowsVirtualKeyCode": 13,
                        "nativeVirtualKeyCode": 13,
                    });
                    if kind == "keyDown" {
                        params["text"] = json!("\r");
                    }
                    proc.cdp
                        .send(
                            Some(&tab.session_id),
                            "Input.dispatchKeyEvent",
                            params,
                            CDP_TIMEOUT,
                        )
                        .await
                        .map_err(PreviewError::cdp)?;
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }

            let active = eval_json(&proc.cdp, &tab.session_id, ACTIVE_ELEMENT_STATE_SCRIPT)
                .await
                .unwrap_or_else(|_| json!({}));
            verify_and_refresh_tab(&proc.cdp, tab, &config).await?;
            let state = tab.to_thread_state();
            let payload = json!({
                "tabId": tab.tab_id,
                "url": tab.url,
                "title": tab.title,
                "activeTag": active.get("tag").cloned().unwrap_or(Value::Null),
                "value": active.get("value").cloned().unwrap_or(Value::Null),
                "submitted": submit,
            });
            (payload, state)
        };

        self.emit_thread_state(thread_state);
        Ok(payload)
    }

    pub async fn screenshot(
        &self,
        thread_id: &ThreadId,
        tab_id: Option<&str>,
        full_page: bool,
        attachment_store: &AttachmentStore,
    ) -> Result<Value, PreviewError> {
        let mut guard = self.inner.process.lock().await;
        let proc = guard.as_mut().ok_or_else(|| {
            PreviewError::not_found("No active preview browser. Call `preview_open` first.")
        })?;
        proc.touch();
        let id = require_thread_tab_id(proc, thread_id, tab_id)?;
        let tab = proc
            .tabs
            .get_mut(&id)
            .ok_or_else(|| PreviewError::not_found(format!("Preview tab `{id}` not found.")))?;

        let shot = proc
            .cdp
            .send(
                Some(&tab.session_id),
                "Page.captureScreenshot",
                json!({
                    "format": "png",
                    "captureBeyondViewport": full_page,
                }),
                CDP_TIMEOUT,
            )
            .await
            .map_err(PreviewError::cdp)?;

        let data_b64 = shot
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| PreviewError::cdp("CDP screenshot response did not include `data`."))?;
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(data_b64)
            .map_err(|err| PreviewError::cdp(format!("Failed to decode screenshot PNG: {err}")))?;

        let (png_w, png_h) = parse_png_dimensions(&png_bytes).unwrap_or((tab.viewport.width, tab.viewport.height));
        let ts = chrono::Utc::now().timestamp_millis();
        let file_name = format!("preview-{}-{ts}.png", tab.tab_id);
        let saved = attachment_store
            .save_bytes(&file_name, "image/png", &png_bytes)
            .map_err(|err| PreviewError::cdp(format!("Failed to store screenshot attachment: {err}")))?;

        let raw_path = attachment_store
            .root_dir()
            .join(format!("{}.png", saved.id));
        let file_path = std::fs::canonicalize(&raw_path)
            .unwrap_or(raw_path)
            .to_string_lossy()
            .into_owned();

        tab.updated_at = IsoDateTime::now();

        Ok(json!({
            "tabId": tab.tab_id,
            "url": tab.url,
            "title": tab.title,
            "viewport": tab.viewport,
            "fullPage": full_page,
            "attachmentId": saved.id,
            "attachmentUrl": format!("/api/attachments/{}", saved.id),
            "filePath": file_path,
            "mimeType": "image/png",
            "sizeBytes": png_bytes.len(),
            "width": png_w,
            "height": png_h,
        }))
    }

    pub async fn console(
        &self,
        thread_id: &ThreadId,
        tab_id: Option<&str>,
        level_filter: Option<&str>,
        limit: usize,
        clear: bool,
    ) -> Result<Value, PreviewError> {
        let mut guard = self.inner.process.lock().await;
        let proc = guard.as_mut().ok_or_else(|| {
            PreviewError::not_found("No active preview browser. Call `preview_open` first.")
        })?;
        proc.touch();
        let id = require_thread_tab_id(proc, thread_id, tab_id)?;
        let tab = proc
            .tabs
            .get(&id)
            .ok_or_else(|| PreviewError::not_found(format!("Preview tab `{id}` not found.")))?;

        let normalized_filter = level_filter.map(|l| match l.trim().to_ascii_lowercase().as_str() {
            "warn" | "warning" => "warning",
            "error" | "assert" => "error",
            "info" => "info",
            "debug" | "trace" => "debug",
            "log" => "log",
            other => other,
        }.to_owned());

        let capped_limit = limit.clamp(1, MAX_CONSOLE_ENTRIES);
        let (entries, total_buffered, error_count) = {
            let mut ev = tab.events.lock().await;
            let total = ev.console.len();
            let errors = ev.error_count;
            let filtered: Vec<PreviewConsoleEntry> = ev
                .console
                .iter()
                .filter(|entry| {
                    normalized_filter
                        .as_deref()
                        .is_none_or(|wanted| entry.level == wanted)
                })
                .cloned()
                .collect();
            let start = filtered.len().saturating_sub(capped_limit);
            let slice = filtered[start..].to_vec();
            if clear {
                ev.clear_console();
            }
            (slice, total, errors)
        };

        Ok(json!({
            "tabId": tab.tab_id,
            "url": tab.url,
            "entries": entries,
            "totalBuffered": total_buffered,
            "errorCount": error_count,
            "cleared": clear,
        }))
    }

    /// Renders self-contained HTML to a PNG screenshot in a disposable headless Chromium tab.
    /// Blocks all external network requests via CDP `Fetch.enable` / `Fetch.failRequest`
    /// (allowing only `data:`, `blob:`, and `about:blank`).
    pub async fn render_html_to_png(
        &self,
        html: &str,
        width: u32,
        height: Option<u32>,
    ) -> Result<HtmlRenderOutput, PreviewError> {
        let clamped_width = width.clamp(240, 1600);
        let initial_height = height.unwrap_or(800).clamp(80, 4000);

        let mut guard = self.inner.process.lock().await;
        let proc = self.ensure_process_locked(&mut guard).await?;
        proc.touch();

        let created = proc
            .cdp
            .send(
                None,
                "Target.createTarget",
                json!({ "url": "about:blank" }),
                CDP_TIMEOUT,
            )
            .await
            .map_err(PreviewError::cdp)?;
        let target_id = created
            .get("targetId")
            .and_then(Value::as_str)
            .ok_or_else(|| PreviewError::cdp("Target.createTarget missing targetId."))?
            .to_owned();

        let attached = proc
            .cdp
            .send(
                None,
                "Target.attachToTarget",
                json!({ "targetId": target_id, "flatten": true }),
                CDP_TIMEOUT,
            )
            .await
            .map_err(PreviewError::cdp);
        let session_id = match attached {
            Ok(val) => match val.get("sessionId").and_then(Value::as_str) {
                Some(s) => s.to_owned(),
                None => {
                    let _ = proc
                        .cdp
                        .send(
                            None,
                            "Target.closeTarget",
                            json!({ "targetId": target_id }),
                            Duration::from_secs(3),
                        )
                        .await;
                    return Err(PreviewError::cdp("Target.attachToTarget missing sessionId."));
                }
            },
            Err(err) => {
                let _ = proc
                    .cdp
                    .send(
                        None,
                        "Target.closeTarget",
                        json!({ "targetId": target_id }),
                        Duration::from_secs(3),
                    )
                    .await;
                return Err(err);
            }
        };

        let events = proc.cdp.register_session(&session_id).await;
        events.lock().await.block_network = true;

        let result = render_html_in_session(
            &proc.cdp,
            &session_id,
            &events,
            html,
            clamped_width,
            initial_height,
            height,
        )
        .await;

        proc.cdp.unregister_session(&session_id).await;
        let _ = proc
            .cdp
            .send(
                None,
                "Target.closeTarget",
                json!({ "targetId": target_id }),
                Duration::from_secs(3),
            )
            .await;
        proc.touch();
        result
    }
}

async fn render_html_in_session(
    cdp: &Arc<CdpClient>,
    session_id: &str,
    events: &Arc<Mutex<SessionEventState>>,
    html: &str,
    width: u32,
    initial_height: u32,
    explicit_height: Option<u32>,
) -> Result<HtmlRenderOutput, PreviewError> {
    for domain in ["Page.enable", "Runtime.enable", "Log.enable"] {
        cdp.send(Some(session_id), domain, json!({}), CDP_TIMEOUT)
            .await
            .map_err(PreviewError::cdp)?;
    }
    cdp.send(
        Some(session_id),
        "Fetch.enable",
        json!({
            "patterns": [{ "urlPattern": "*", "requestStage": "Request" }]
        }),
        CDP_TIMEOUT,
    )
    .await
    .map_err(PreviewError::cdp)?;

    apply_viewport(
        cdp,
        session_id,
        &PreviewViewport {
            width,
            height: initial_height,
        },
    )
    .await?;

    let frame_tree = cdp
        .send(Some(session_id), "Page.getFrameTree", json!({}), CDP_TIMEOUT)
        .await
        .map_err(PreviewError::cdp)?;
    let frame_id = frame_tree
        .pointer("/frameTree/frame/id")
        .and_then(Value::as_str)
        .ok_or_else(|| PreviewError::cdp("Page.getFrameTree missing main frame id."))?
        .to_owned();

    cdp.send(
        Some(session_id),
        "Page.setDocumentContent",
        json!({
            "frameId": frame_id,
            "html": html,
        }),
        CDP_TIMEOUT,
    )
    .await
    .map_err(PreviewError::cdp)?;

    let _ = eval_json(
        cdp,
        session_id,
        "document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))",
    )
    .await;

    let measured = eval_json(
        cdp,
        session_id,
        "(() => { const root = document.documentElement; if (!root) return 0; const box = root.getBoundingClientRect().height || 0; return Math.ceil(root.scrollHeight > root.clientHeight ? root.scrollHeight : box); })()",
    )
    .await
    .ok()
    .and_then(|v| v.as_f64())
    .unwrap_or(initial_height as f64);

    let content_height = (measured.round() as u32).clamp(80, 4000);
    let captured_height = explicit_height.unwrap_or(content_height).clamp(80, 4000);

    if captured_height != initial_height {
        apply_viewport(
            cdp,
            session_id,
            &PreviewViewport {
                width,
                height: captured_height,
            },
        )
        .await?;
    }

    let shot = cdp
        .send(
            Some(session_id),
            "Page.captureScreenshot",
            json!({
                "format": "png",
                "captureBeyondViewport": false,
                "clip": {
                    "x": 0,
                    "y": 0,
                    "width": width,
                    "height": captured_height,
                    "scale": 1,
                }
            }),
            CDP_TIMEOUT,
        )
        .await
        .map_err(PreviewError::cdp)?;

    let data_b64 = shot
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| PreviewError::cdp("CDP screenshot response did not include `data`."))?;
    let png_bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .map_err(|err| PreviewError::cdp(format!("Failed to decode screenshot PNG: {err}")))?;

    let (png_w, png_h) = parse_png_dimensions(&png_bytes).unwrap_or((width, captured_height));
    let console_messages: Vec<PreviewConsoleEntry> = events
        .lock()
        .await
        .console
        .iter()
        .take(20)
        .cloned()
        .collect();

    Ok(HtmlRenderOutput {
        png_bytes,
        width: png_w,
        content_height,
        captured_height: png_h,
        console_messages,
    })
}

fn is_running_as_root() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn clamp_viewport(vp: PreviewViewport) -> PreviewViewport {
    PreviewViewport {
        width: vp.width.clamp(MIN_VIEWPORT_DIM, MAX_VIEWPORT_DIM),
        height: vp.height.clamp(MIN_VIEWPORT_DIM, MAX_VIEWPORT_DIM),
    }
}

fn resolve_thread_tab_id(
    proc: &BrowserProcess,
    thread_id: &ThreadId,
    explicit: Option<&str>,
) -> Option<String> {
    if let Some(id) = explicit {
        return proc
            .tabs
            .get(id)
            .is_some_and(|t| &t.thread_id == thread_id)
            .then(|| id.to_owned());
    }
    if let Some(active) = proc.thread_active_tab.get(thread_id) {
        if proc.tabs.contains_key(active) {
            return Some(active.clone());
        }
    }
    proc.tabs
        .values()
        .find(|t| &t.thread_id == thread_id)
        .map(|t| t.tab_id.clone())
}

fn require_thread_tab_id(
    proc: &BrowserProcess,
    thread_id: &ThreadId,
    explicit: Option<&str>,
) -> Result<String, PreviewError> {
    resolve_thread_tab_id(proc, thread_id, explicit).ok_or_else(|| {
        PreviewError::not_found(
            "No preview tab is open for this thread. Call `preview_open` first.",
        )
    })
}

async fn build_status_locked(
    proc: &BrowserProcess,
    thread_id: &ThreadId,
    selected_id: Option<&str>,
    config: &PreviewBrowserConfig,
) -> PreviewStatusResponse {
    let browser_path = discover_browser_binary(config.browser_bin.as_deref())
        .ok()
        .map(|b| b.path.display().to_string());
    let mut tabs = Vec::new();
    for tab in proc.tabs.values() {
        if &tab.thread_id == thread_id {
            tabs.push(tab.summary().await);
        }
    }
    let selected = selected_id
        .and_then(|id| tabs.iter().find(|t| t.tab_id == id))
        .or_else(|| tabs.first());
    PreviewStatusResponse {
        available: true,
        active: true,
        reason: None,
        browser_path,
        tab_id: selected.map(|t| t.tab_id.clone()),
        url: selected.map(|t| t.url.clone()),
        title: selected.map(|t| t.title.clone()),
        viewport: selected.map(|t| t.viewport.clone()),
        tabs,
    }
}

async fn create_tab(
    cdp: &Arc<CdpClient>,
    thread_id: &ThreadId,
    viewport: PreviewViewport,
) -> Result<BrowserTab, PreviewError> {
    let created = cdp
        .send(
            None,
            "Target.createTarget",
            json!({ "url": "about:blank" }),
            CDP_TIMEOUT,
        )
        .await
        .map_err(PreviewError::cdp)?;
    let target_id = created
        .get("targetId")
        .and_then(Value::as_str)
        .ok_or_else(|| PreviewError::cdp("Target.createTarget missing targetId."))?
        .to_owned();

    let attached = cdp
        .send(
            None,
            "Target.attachToTarget",
            json!({ "targetId": target_id, "flatten": true }),
            CDP_TIMEOUT,
        )
        .await
        .map_err(PreviewError::cdp)?;
    let session_id = attached
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| PreviewError::cdp("Target.attachToTarget missing sessionId."))?
        .to_owned();

    let events = cdp.register_session(&session_id).await;
    for domain in ["Page.enable", "Runtime.enable", "Log.enable"] {
        cdp.send(Some(&session_id), domain, json!({}), CDP_TIMEOUT)
            .await
            .map_err(PreviewError::cdp)?;
    }
    apply_viewport(cdp, &session_id, &viewport).await?;

    Ok(BrowserTab {
        tab_id: format!("tab-{}", &Uuid::new_v4().simple().to_string()[..8]),
        thread_id: thread_id.clone(),
        target_id,
        session_id,
        events,
        url: "about:blank".to_owned(),
        title: String::new(),
        viewport,
        updated_at: IsoDateTime::now(),
    })
}

async fn apply_viewport(
    cdp: &Arc<CdpClient>,
    session_id: &str,
    vp: &PreviewViewport,
) -> Result<(), PreviewError> {
    cdp.send(
        Some(session_id),
        "Emulation.setDeviceMetricsOverride",
        json!({
            "width": vp.width,
            "height": vp.height,
            "deviceScaleFactor": 1,
            "mobile": false,
        }),
        CDP_TIMEOUT,
    )
    .await
    .map_err(PreviewError::cdp)?;
    Ok(())
}

async fn navigate_and_verify(
    cdp: &Arc<CdpClient>,
    tab: &mut BrowserTab,
    href: &str,
    config: &PreviewBrowserConfig,
) -> Result<(), PreviewError> {
    let (before_load_seq, notify) = {
        let mut ev = tab.events.lock().await;
        ev.loading = true;
        ev.last_url = None;
        (ev.load_seq, Arc::clone(&ev.load_notify))
    };

    let nav = cdp
        .send(
            Some(&tab.session_id),
            "Page.navigate",
            json!({ "url": href }),
            CDP_TIMEOUT,
        )
        .await
        .map_err(PreviewError::cdp)?;
    if let Some(err_text) = nav.get("errorText").and_then(Value::as_str) {
        if !err_text.is_empty() {
            let mut ev = tab.events.lock().await;
            ev.loading = false;
            return Err(PreviewError::cdp(format!(
                "Navigation to `{href}` failed: {err_text}"
            )));
        }
    }

    // Wait for loadEventFired (bounded so SSE/polling pages never hang).
    let deadline = tokio::time::Instant::now() + PAGE_LOAD_TIMEOUT;
    loop {
        let done = {
            let ev = tab.events.lock().await;
            ev.load_seq > before_load_seq || ev.destroyed
        };
        if done {
            break;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            let mut ev = tab.events.lock().await;
            ev.loading = false;
            break;
        }
        let remaining = deadline.saturating_duration_since(now).min(Duration::from_millis(250));
        let _ = tokio::time::timeout(remaining, notify.notified()).await;
    }

    verify_and_refresh_tab(cdp, tab, config).await
}

async fn verify_and_refresh_tab(
    cdp: &Arc<CdpClient>,
    tab: &mut BrowserTab,
    config: &PreviewBrowserConfig,
) -> Result<(), PreviewError> {
    let info = eval_json(
        cdp,
        &tab.session_id,
        "({ url: String(location.href || ''), title: String(document.title || '') })",
    )
    .await
    .unwrap_or_else(|_| json!({ "url": tab.url, "title": tab.title }));

    let final_url = info
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("about:blank")
        .to_owned();
    let title = info
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    if final_url != "about:blank" {
        if let Err(reason) = validate_preview_url_with_dns(
            &final_url,
            config.server_port,
            &config.allowed_origins,
        )
        .await
        {
            let _ = cdp
                .send(
                    Some(&tab.session_id),
                    "Page.navigate",
                    json!({ "url": "about:blank" }),
                    Duration::from_secs(3),
                )
                .await;
            tab.url = "about:blank".to_owned();
            tab.title = String::new();
            tab.updated_at = IsoDateTime::now();
            return Err(PreviewError::ssrf(format!(
                "Redirect to `{final_url}` was blocked and reset to about:blank: {reason}"
            )));
        }
    }

    tab.url = final_url;
    tab.title = title;
    tab.updated_at = IsoDateTime::now();
    Ok(())
}

async fn eval_json(
    cdp: &Arc<CdpClient>,
    session_id: &str,
    expression: &str,
) -> Result<Value, PreviewError> {
    let resp = cdp
        .send(
            Some(session_id),
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": true,
            }),
            CDP_TIMEOUT,
        )
        .await
        .map_err(PreviewError::cdp)?;
    if let Some(exc) = resp.get("exceptionDetails") {
        let msg = exc
            .pointer("/exception/description")
            .and_then(Value::as_str)
            .or_else(|| exc.get("text").and_then(Value::as_str))
            .unwrap_or("JavaScript evaluation error");
        return Err(PreviewError::cdp(msg));
    }
    Ok(resp
        .pointer("/result/value")
        .cloned()
        .unwrap_or(Value::Null))
}

fn build_chromium_command(
    browser: &DiscoveredBrowser,
    user_data_dir: &Path,
    disable_sandbox: bool,
) -> Command {
    let mut cmd = Command::new(&browser.path);
    if browser.is_headless_shell {
        cmd.arg("--headless");
    } else {
        cmd.arg("--headless=new");
    }
    cmd.arg("--remote-debugging-port=0")
        .arg("--remote-debugging-address=127.0.0.1")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-gpu")
        .arg("--disable-background-networking")
        .arg("--disable-default-apps")
        .arg("--disable-extensions")
        .arg("--disable-sync")
        .arg("--mute-audio")
        .arg("--no-proxy-server")
        .arg("--disable-dev-shm-usage")
        .arg(format!("--user-data-dir={}", user_data_dir.display()));
    if disable_sandbox {
        cmd.arg("--no-sandbox");
    }
    // Strip inherited D-Bus addresses so headless Chromium never blocks on an invalid
    // or stale bus socket inherited from the parent environment.
    cmd.env_remove("DBUS_SESSION_BUS_ADDRESS")
        .env_remove("DBUS_SYSTEM_BUS_ADDRESS")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

enum DevToolsWaitError {
    ExitedEarly(Option<std::process::ExitStatus>),
    StderrClosed,
    TimedOut,
}

async fn wait_for_devtools_ws(
    child: &mut Child,
    ws_rx: oneshot::Receiver<String>,
    stderr_task: &mut JoinHandle<()>,
    timeout: Duration,
) -> Result<String, DevToolsWaitError> {
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    tokio::pin!(ws_rx);
    tokio::select! {
        biased;
        res = &mut ws_rx => {
            match res {
                Ok(url) => Ok(url),
                Err(_) => {
                    let status = tokio::time::timeout(Duration::from_millis(200), child.wait())
                        .await
                        .ok()
                        .and_then(Result::ok);
                    match status {
                        Some(s) => Err(DevToolsWaitError::ExitedEarly(Some(s))),
                        None => Err(DevToolsWaitError::StderrClosed),
                    }
                }
            }
        }
        wait_res = child.wait() => {
            // Brief window so stderr_task drains final lines (e.g. sandbox signatures).
            let _ = tokio::time::timeout(Duration::from_millis(200), &mut *stderr_task).await;
            Err(DevToolsWaitError::ExitedEarly(wait_res.ok()))
        }
        () = &mut deadline => Err(DevToolsWaitError::TimedOut),
    }
}

async fn launch_chromium(
    browser: &DiscoveredBrowser,
    disable_sandbox: bool,
) -> Result<BrowserProcess, LaunchFailure> {
    launch_chromium_with_timeout(browser, disable_sandbox, LAUNCH_TIMEOUT).await
}

async fn launch_chromium_with_timeout(
    browser: &DiscoveredBrowser,
    disable_sandbox: bool,
    launch_timeout: Duration,
) -> Result<BrowserProcess, LaunchFailure> {
    let user_data_dir = std::env::temp_dir().join(format!("cgear-preview-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&user_data_dir).map_err(|err| LaunchFailure {
        message: format!("Failed to create preview profile directory: {err}"),
        sandbox_failure: false,
    })?;

    let mut cmd = build_chromium_command(browser, &user_data_dir, disable_sandbox);

    let mut child = cmd.spawn().map_err(|err| {
        let _ = std::fs::remove_dir_all(&user_data_dir);
        LaunchFailure {
            message: format!(
                "Failed to launch Chromium `{}`: {err}",
                browser.path.display()
            ),
            sandbox_failure: false,
        }
    })?;
    let pid = child.id();

    let stderr = child.stderr.take().ok_or_else(|| {
        let _ = std::fs::remove_dir_all(&user_data_dir);
        LaunchFailure {
            message: "Chromium stderr pipe unavailable.".to_owned(),
            sandbox_failure: false,
        }
    })?;

    let (ws_tx, ws_rx) = oneshot::channel::<String>();
    let stderr_tail = Arc::new(StdMutex::new(Vec::<String>::new()));
    let stderr_tail_bg = Arc::clone(&stderr_tail);
    let saw_sandbox_error = Arc::new(AtomicBool::new(false));
    let saw_sandbox_error_bg = Arc::clone(&saw_sandbox_error);
    let mut stderr_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        let mut ws_tx = Some(ws_tx);
        while let Ok(Some(line)) = lines.next_line().await {
            if line_indicates_sandbox_failure(&line) {
                saw_sandbox_error_bg.store(true, Ordering::Relaxed);
            }
            if let Some(ws_url) = parse_devtools_ws_url(&line) {
                if let Some(tx) = ws_tx.take() {
                    let _ = tx.send(ws_url);
                }
            }
            if let Ok(mut buf) = stderr_tail_bg.lock() {
                if buf.len() >= 40 {
                    buf.remove(0);
                }
                buf.push(line);
            }
        }
    });

    let ws_url = match wait_for_devtools_ws(&mut child, ws_rx, &mut stderr_task, launch_timeout).await
    {
        Ok(url) => url,
        Err(err) => {
            let needs_cleanup =
                !matches!(err, DevToolsWaitError::ExitedEarly(_)) || !stderr_task.is_finished();
            stderr_task.abort();
            if needs_cleanup {
                terminate_child_and_group(&mut child, pid).await;
            }
            let _ = std::fs::remove_dir_all(&user_data_dir);
            let tail = stderr_tail
                .lock()
                .map(|b| b.join("\n"))
                .unwrap_or_default();
            let sandbox_failure =
                saw_sandbox_error.load(Ordering::Relaxed) || line_indicates_sandbox_failure(&tail);
            let detail = match err {
                DevToolsWaitError::ExitedEarly(Some(status)) => {
                    format!("exited early ({status}) before exposing DevTools WebSocket.")
                }
                DevToolsWaitError::ExitedEarly(None) => {
                    "exited early before exposing DevTools WebSocket.".to_owned()
                }
                DevToolsWaitError::StderrClosed => {
                    "closed stderr before exposing DevTools WebSocket.".to_owned()
                }
                DevToolsWaitError::TimedOut => {
                    format!(
                        "failed to expose DevTools WebSocket within {}s.",
                        launch_timeout.as_secs()
                    )
                }
            };
            return Err(LaunchFailure {
                message: format!(
                    "Chromium `{}` {detail}{}",
                    browser.path.display(),
                    if tail.is_empty() {
                        String::new()
                    } else {
                        format!(" stderr:\n{tail}")
                    }
                ),
                sandbox_failure,
            });
        }
    };

    let cdp = match CdpClient::connect(&ws_url).await {
        Ok(client) => client,
        Err(err) => {
            stderr_task.abort();
            terminate_child_and_group(&mut child, pid).await;
            let _ = std::fs::remove_dir_all(&user_data_dir);
            return Err(LaunchFailure {
                message: err,
                sandbox_failure: false,
            });
        }
    };

    Ok(BrowserProcess {
        child,
        pid,
        user_data_dir,
        cdp,
        stderr_task: Some(stderr_task),
        tabs: HashMap::new(),
        thread_active_tab: HashMap::new(),
        last_activity: Instant::now(),
    })
}

fn parse_devtools_ws_url(line: &str) -> Option<String> {
    let idx = line.find("DevTools listening on ")?;
    let candidate = line[idx + "DevTools listening on ".len()..].trim();
    if candidate.starts_with("ws://127.0.0.1:") {
        Some(candidate.split_whitespace().next()?.to_owned())
    } else {
        None
    }
}

async fn terminate_child_and_group(child: &mut Child, pid: Option<u32>) {
    if let Some(pid) = pid {
        kill_pid_or_group_sync(pid, false);
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    if child.try_wait().ok().flatten().is_none() {
        if let Some(pid) = pid {
            kill_pid_or_group_sync(pid, true);
        }
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
}

fn kill_pid_or_group_sync(pid: u32, force: bool) {
    #[cfg(unix)]
    {
        let Ok(raw) = i32::try_from(pid) else {
            return;
        };
        if raw <= 1 {
            return;
        }
        let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
        unsafe {
            // Negative PID targets the entire process group created via `.process_group(0)`.
            let _ = libc::kill(-raw, sig);
            let _ = libc::kill(raw, sig);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, force);
    }
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> (String, bool) {
    if raw.len() <= max_bytes {
        return (raw.to_owned(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (raw[..end].to_owned(), true)
}

fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // PNG signature (8 bytes) + IHDR length (4) + "IHDR" (4) + width (4) + height (4)
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((width, height))
}

const SNAPSHOT_SCRIPT: &str = r#"(() => {
  const MAX_ELEMENTS = 200;
  const refs = new Map();
  window.__cgearPreviewRefs = refs;
  const selectorFor = (el) => {
    if (el.id) return '#' + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const query = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="checkbox"]',
    '[role="radio"]', '[role="switch"]', '[role="tab"]', '[role="menuitem"]',
    '[role="option"]', '[role="combobox"]', '[role="searchbox"]',
    '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])', '[onclick]'
  ].join(',');
  const seen = new Set();
  const elements = [];
  let idx = 1;
  for (const el of document.querySelectorAll(query)) {
    if (seen.has(el) || elements.length >= MAX_ELEMENTS) continue;
    seen.add(el);
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const visible = rect.width > 0 && rect.height > 0 &&
      style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity || '1') > 0;
    if (!visible) continue;
    const ref = 'e' + (idx++);
    refs.set(ref, el);
    const tag = el.tagName.toLowerCase();
    const text = String((el.innerText || el.textContent || el.value || '').trim()).slice(0, 160);
    elements.push({
      ref,
      tag,
      role: el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : null),
      text,
      name: el.getAttribute('name') || el.getAttribute('aria-label') || null,
      placeholder: el.getAttribute('placeholder') || null,
      href: el.getAttribute('href') || null,
      type: el.getAttribute('type') || null,
      value: typeof el.value === 'string' ? el.value.slice(0, 160) : null,
      selector: selectorFor(el),
      visible,
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    });
  }
  return {
    url: String(location.href || ''),
    title: String(document.title || ''),
    text: String(document.body ? (document.body.innerText || '') : ''),
    elements,
  };
})()"#;

fn resolve_element_point_script(element_ref: Option<&str>, selector: Option<&str>) -> String {
    let ref_json = serde_json::to_string(&element_ref).unwrap_or_else(|_| "null".to_owned());
    let sel_json = serde_json::to_string(&selector).unwrap_or_else(|_| "null".to_owned());
    format!(
        r#"(() => {{
  const ref = {ref_json};
  const sel = {sel_json};
  const el = ref ? (window.__cgearPreviewRefs && window.__cgearPreviewRefs.get(ref)) : document.querySelector(sel);
  if (!el) return {{ error: ref ? ('Element ref `' + ref + '` not found. Run preview_snapshot first.') : ('Element matching `' + sel + '` not found.') }};
  el.scrollIntoView({{ block: 'center', inline: 'center' }});
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return {{ error: 'Target element is not visible.' }};
  return {{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }};
}})()"#
    )
}

fn focus_element_script(element_ref: Option<&str>, selector: Option<&str>, clear: bool) -> String {
    let ref_json = serde_json::to_string(&element_ref).unwrap_or_else(|_| "null".to_owned());
    let sel_json = serde_json::to_string(&selector).unwrap_or_else(|_| "null".to_owned());
    let clear_js = if clear { "true" } else { "false" };
    format!(
        r#"(() => {{
  const ref = {ref_json};
  const sel = {sel_json};
  const shouldClear = {clear_js};
  const el = ref ? (window.__cgearPreviewRefs && window.__cgearPreviewRefs.get(ref)) : document.querySelector(sel);
  if (!el) return {{ error: ref ? ('Element ref `' + ref + '` not found. Run preview_snapshot first.') : ('Element matching `' + sel + '` not found.') }};
  el.scrollIntoView({{ block: 'center', inline: 'center' }});
  el.focus();
  if (shouldClear) {{
    if (typeof el.value === 'string') {{
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ''); else el.value = '';
      el.dispatchEvent(new Event('input', {{ bubbles: true }}));
      el.dispatchEvent(new Event('change', {{ bubbles: true }}));
    }} else if (el.isContentEditable) {{
      el.textContent = '';
      el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    }}
  }}
  return {{ ok: true }};
}})()"#
    )
}

const CLEAR_ACTIVE_ELEMENT_SCRIPT: &str = r#"(() => {
  const el = document.activeElement;
  if (!el) return {};
  if (typeof el.value === 'string') {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, ''); else el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (el.isContentEditable) {
    el.textContent = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return {};
})()"#;

const ACTIVE_ELEMENT_STATE_SCRIPT: &str = r#"(() => {
  const el = document.activeElement;
  if (!el) return { tag: null, value: null };
  return {
    tag: el.tagName ? el.tagName.toLowerCase() : null,
    value: typeof el.value === 'string' ? el.value.slice(0, 500) : (el.isContentEditable ? String(el.textContent || '').slice(0, 500) : null),
  };
})()"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_devtools_ws_line() {
        let line = "DevTools listening on ws://127.0.0.1:43219/devtools/browser/abc-123";
        assert_eq!(
            parse_devtools_ws_url(line).as_deref(),
            Some("ws://127.0.0.1:43219/devtools/browser/abc-123")
        );
        assert_eq!(parse_devtools_ws_url("unrelated stderr"), None);
        assert_eq!(
            parse_devtools_ws_url("DevTools listening on ws://0.0.0.0:1234/devtools/browser/x"),
            None
        );
    }

    #[test]
    fn parses_png_dimensions() {
        let mut bytes = Vec::from(&b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"[..]);
        bytes.extend_from_slice(&1280u32.to_be_bytes());
        bytes.extend_from_slice(&800u32.to_be_bytes());
        assert_eq!(parse_png_dimensions(&bytes), Some((1280, 800)));
        assert_eq!(parse_png_dimensions(b"not a png"), None);
    }

    #[test]
    fn build_chromium_command_strips_dbus_env_and_sets_stability_flags() {
        let browser = DiscoveredBrowser {
            path: PathBuf::from("/usr/bin/chromium"),
            is_headless_shell: false,
        };
        let profile = PathBuf::from("/tmp/cgear-test-profile");
        let cmd = build_chromium_command(&browser, &profile, false);
        let std_cmd = cmd.as_std();

        let envs: HashMap<_, _> = std_cmd.get_envs().collect();
        assert_eq!(envs.get(std::ffi::OsStr::new("DBUS_SESSION_BUS_ADDRESS")), Some(&None));
        assert_eq!(envs.get(std::ffi::OsStr::new("DBUS_SYSTEM_BUS_ADDRESS")), Some(&None));

        let args: Vec<_> = std_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        for flag in [
            "--headless=new",
            "--no-first-run",
            "--disable-background-networking",
            "--disable-dev-shm-usage",
            "--user-data-dir=/tmp/cgear-test-profile",
        ] {
            assert!(args.iter().any(|a| a == flag), "missing flag {flag} in {args:?}");
        }
        assert!(!args.iter().any(|a| a == "--no-sandbox"));

        let shell_browser = DiscoveredBrowser {
            path: PathBuf::from("/usr/bin/chrome-headless-shell"),
            is_headless_shell: true,
        };
        let shell_cmd = build_chromium_command(&shell_browser, &profile, true);
        let shell_args: Vec<_> = shell_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(shell_args.iter().any(|a| a == "--headless"));
        assert!(shell_args.iter().any(|a| a == "--no-sandbox"));
    }

    #[cfg(unix)]
    fn write_fake_browser_script(name: &str, body: &str) -> (PathBuf, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("cgear-preview-unit-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).expect("write script");
        let mut perms = std::fs::metadata(&path).expect("metadata").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod");
        (dir, path)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn launch_chromium_fails_fast_on_early_exit_with_stderr() {
        let (dir, script) = write_fake_browser_script(
            "early-exit.sh",
            "echo 'fatal startup boom' >&2\nexit 17",
        );
        let browser = DiscoveredBrowser {
            path: script,
            is_headless_shell: false,
        };
        let started = Instant::now();
        let res = launch_chromium_with_timeout(&browser, false, Duration::from_secs(20)).await;
        let elapsed = started.elapsed();
        let _ = std::fs::remove_dir_all(&dir);

        let err = match res {
            Ok(_) => panic!("expected early exit error"),
            Err(e) => e,
        };
        assert!(
            elapsed < Duration::from_secs(5),
            "early exit should fail fast, took {elapsed:?}"
        );
        assert!(err.message.contains("exited early"), "unexpected: {}", err.message);
        assert!(
            err.message.contains("fatal startup boom"),
            "missing stderr in: {}",
            err.message
        );
        assert!(!err.sandbox_failure);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn launch_chromium_fails_fast_even_if_grandchild_holds_stderr() {
        let (dir, script) = write_fake_browser_script(
            "early-exit-grandchild.sh",
            "(sleep 15) >/dev/null 2>&1 &\n(sleep 15) &\necho 'parent dying now' >&2\nexit 9",
        );
        let browser = DiscoveredBrowser {
            path: script,
            is_headless_shell: false,
        };
        let started = Instant::now();
        let res = launch_chromium_with_timeout(&browser, false, Duration::from_secs(20)).await;
        let elapsed = started.elapsed();
        let _ = std::fs::remove_dir_all(&dir);

        let err = match res {
            Ok(_) => panic!("expected early exit error"),
            Err(e) => e,
        };
        assert!(
            elapsed < Duration::from_secs(5),
            "early exit with lingering grandchild should fail fast, took {elapsed:?}"
        );
        assert!(err.message.contains("exited early"), "unexpected: {}", err.message);
        assert!(
            err.message.contains("parent dying now"),
            "missing stderr in: {}",
            err.message
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn launch_chromium_preserves_sandbox_failure_on_early_exit() {
        let (dir, script) = write_fake_browser_script(
            "sandbox-fail.sh",
            "echo 'No usable sandbox!' >&2\nexit 1",
        );
        let browser = DiscoveredBrowser {
            path: script,
            is_headless_shell: false,
        };
        let res = launch_chromium_with_timeout(&browser, false, Duration::from_secs(20)).await;
        let _ = std::fs::remove_dir_all(&dir);

        let err = match res {
            Ok(_) => panic!("expected sandbox failure"),
            Err(e) => e,
        };
        assert!(err.sandbox_failure, "expected sandbox_failure=true: {}", err.message);
        assert!(err.message.contains("exited early"), "unexpected: {}", err.message);
    }
}
