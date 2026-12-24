//! Server-side OS sleep inhibition while agents are working.
//!
//! Ported from upstream T3 Code (`apps/server/src/background/KeepAwake.ts` @ `739704f1`).

use std::io;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use cgear_core::{Orchestrator, SettingsStore};
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::pr_watcher::PrWatcher;

/// Bridges gaps between back-to-back runs so a long-idle machine does not sleep mid-queue.
pub const DEFAULT_RELEASE_GRACE: Duration = Duration::from_secs(60);
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(5);
const INITIAL_ERROR_BACKOFF: Duration = Duration::from_secs(5);
const MAX_ERROR_BACKOFF: Duration = Duration::from_secs(600);

/// Held OS sleep inhibitor lease. Implementations must release the inhibitor on drop.
pub trait SleepInhibitorGuard: Send {}

/// Factory for spawning an OS sleep inhibitor child process (injectable for tests).
pub trait SleepInhibitorSpawner: Send + Sync {
    fn spawn(&self) -> io::Result<Box<dyn SleepInhibitorGuard>>;
}

struct ChildInhibitorGuard {
    child: Option<Child>,
}

impl ChildInhibitorGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }
}

impl SleepInhibitorGuard for ChildInhibitorGuard {}

impl Drop for ChildInhibitorGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
            tracing::debug!("keep-awake released sleep inhibitor");
        }
    }
}

/// Default OS sleep inhibitor using `caffeinate` (macOS) or `systemd-inhibit` (Linux).
#[derive(Debug, Default, Clone, Copy)]
pub struct OsSleepInhibitorSpawner;

impl SleepInhibitorSpawner for OsSleepInhibitorSpawner {
    fn spawn(&self) -> io::Result<Box<dyn SleepInhibitorGuard>> {
        let mut cmd = inhibitor_command(std::process::id()).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "no OS sleep inhibitor available for this platform",
            )
        })?;
        let child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        tracing::info!(pid = child.id(), "keep-awake holding sleep inhibitor");
        Ok(Box::new(ChildInhibitorGuard::new(child)))
    }
}

fn inhibitor_command(server_pid: u32) -> Option<Command> {
    if cfg!(target_os = "macos") {
        let mut cmd = Command::new("caffeinate");
        cmd.args(["-i", "-w", &server_pid.to_string()]);
        Some(cmd)
    } else if cfg!(target_os = "linux") {
        let mut cmd = Command::new("systemd-inhibit");
        cmd.args([
            "--what=sleep",
            "--mode=block",
            "--who=c-gear",
            "--why=Active agent runs",
            "sleep",
            "infinity",
        ]);
        Some(cmd)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy)]
pub struct KeepAwakeConfig {
    pub poll_interval: Duration,
    pub release_grace: Duration,
}

impl Default for KeepAwakeConfig {
    fn default() -> Self {
        Self {
            poll_interval: DEFAULT_POLL_INTERVAL,
            release_grace: DEFAULT_RELEASE_GRACE,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkState {
    Disabled,
    Idle,
    Active,
}

fn evaluate_work_state(orchestrator: &Orchestrator, pr_watcher: &PrWatcher) -> anyhow::Result<WorkState> {
    let (enabled, has_active_run) = {
        let db = orchestrator.db().lock().expect("database mutex poisoned");
        let conn = db.connection();
        let settings = SettingsStore::get_server_settings(conn)?;
        if !settings.keep_awake_while_agents_work {
            return Ok(WorkState::Disabled);
        }
        let active: i64 = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM runs WHERE status IN ('preparing', 'starting', 'running'))",
            [],
            |row| row.get(0),
        )?;
        (true, active != 0)
    };
    debug_assert!(enabled);
    if has_active_run || pr_watcher.has_pending_check_watches(orchestrator) {
        Ok(WorkState::Active)
    } else {
        Ok(WorkState::Idle)
    }
}

/// Background service that holds an OS sleep inhibitor while agents or PR check watches work.
pub struct KeepAwake {
    shutdown_tx: watch::Sender<bool>,
    wake_notify: Arc<Notify>,
    handle: Option<JoinHandle<()>>,
}

impl KeepAwake {
    pub fn start(
        orchestrator: Orchestrator,
        pr_watcher: PrWatcher,
        wake_notify: Arc<Notify>,
    ) -> Self {
        Self::start_with_config_and_spawner(
            orchestrator,
            pr_watcher,
            wake_notify,
            KeepAwakeConfig::default(),
            Arc::new(OsSleepInhibitorSpawner),
        )
    }

    pub fn start_with_config_and_spawner(
        orchestrator: Orchestrator,
        pr_watcher: PrWatcher,
        wake_notify: Arc<Notify>,
        config: KeepAwakeConfig,
        spawner: Arc<dyn SleepInhibitorSpawner>,
    ) -> Self {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let notify = wake_notify.clone();
        let handle = tokio::spawn(run_loop(
            orchestrator,
            pr_watcher,
            notify,
            shutdown_rx,
            config,
            spawner,
        ));
        Self {
            shutdown_tx,
            wake_notify,
            handle: Some(handle),
        }
    }

    /// Triggers an immediate re-evaluation of settings and active work.
    pub fn wake(&self) {
        self.wake_notify.notify_one();
    }

    /// Stops the background loop and waits for any held inhibitor guard to be released.
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        self.wake_notify.notify_one();
        if let Some(handle) = self.handle.take() {
            let _ = handle.await;
        }
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        self.wake_notify.notify_one();
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

async fn run_loop(
    orchestrator: Orchestrator,
    pr_watcher: PrWatcher,
    wake_notify: Arc<Notify>,
    mut shutdown_rx: watch::Receiver<bool>,
    config: KeepAwakeConfig,
    spawner: Arc<dyn SleepInhibitorSpawner>,
) {
    let mut held: Option<Box<dyn SleepInhibitorGuard>> = None;
    let mut release_at: Option<Instant> = None;
    let mut retry_at: Option<Instant> = None;
    let mut backoff = INITIAL_ERROR_BACKOFF;
    let mut missing_binary_warned = false;

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        let now = Instant::now();
        match evaluate_work_state(&orchestrator, &pr_watcher) {
            Ok(WorkState::Disabled) => {
                release_at = None;
                retry_at = None;
                backoff = INITIAL_ERROR_BACKOFF;
                if held.take().is_some() {
                    tracing::debug!("keep-awake disabled; released sleep inhibitor immediately");
                }
            }
            Ok(WorkState::Active) => {
                release_at = None;
                if held.is_none() && retry_at.is_none_or(|deadline| now >= deadline) {
                    match spawner.spawn() {
                        Ok(guard) => {
                            held = Some(guard);
                            retry_at = None;
                            backoff = INITIAL_ERROR_BACKOFF;
                            missing_binary_warned = false;
                        }
                        Err(err) if err.kind() == io::ErrorKind::NotFound => {
                            if !missing_binary_warned {
                                tracing::warn!(
                                    error = %err,
                                    "keep-awake sleep inhibitor binary not found; sleep inhibition unavailable"
                                );
                                missing_binary_warned = true;
                            }
                            retry_at = Some(now + MAX_ERROR_BACKOFF);
                        }
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                retry_in_secs = backoff.as_secs(),
                                "keep-awake failed to spawn sleep inhibitor"
                            );
                            retry_at = Some(now + backoff);
                            backoff = (backoff * 2).min(MAX_ERROR_BACKOFF);
                        }
                    }
                }
            }
            Ok(WorkState::Idle) => {
                if held.is_some() {
                    let deadline = *release_at.get_or_insert_with(|| now + config.release_grace);
                    if now >= deadline {
                        held.take();
                        release_at = None;
                    }
                } else {
                    release_at = None;
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, "keep-awake failed to evaluate active work");
            }
        }

        let mut next_wake = Instant::now() + config.poll_interval;
        if let Some(deadline) = release_at {
            next_wake = next_wake.min(deadline);
        }
        if let Some(deadline) = retry_at {
            next_wake = next_wake.min(deadline);
        }

        tokio::select! {
            _ = wake_notify.notified() => {}
            _ = tokio::time::sleep_until(next_wake) => {}
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }

    drop(held);
}
