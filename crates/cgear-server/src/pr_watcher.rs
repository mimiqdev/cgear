//! Pull Request TTL cache and background watcher that wakes threads on CI/Review/State changes.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cgear_contracts::{
    Actor, CiCheckStatus, CommandId, CreationSource, IsoDateTime, OrchestrationCommand,
    PullRequestInfo, PullRequestReviewState, PullRequestState, RunId, ThreadId,
    ThreadPullRequestSnapshot,
};
use cgear_core::Orchestrator;
use cgear_workspace::forge;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use uuid::Uuid;

const SNAPSHOT_CACHE_TTL: Duration = Duration::from_secs(15);
const WATCHER_TICK: Duration = Duration::from_secs(5);
const MIN_POLL_INTERVAL_SECS: u64 = 10;
const DEFAULT_POLL_INTERVAL_SECS: u64 = 30;
const MAX_POLL_INTERVAL_SECS: u64 = 3600;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrFingerprint {
    pub state: PullRequestState,
    pub review_state: PullRequestReviewState,
    pub ci_status: CiCheckStatus,
    pub checks_passed: u32,
    pub checks_failed: u32,
    pub checks_pending: u32,
}

impl PrFingerprint {
    pub fn from_pr(pr: &PullRequestInfo) -> Self {
        Self {
            state: pr.state,
            review_state: pr.review_state,
            ci_status: pr.ci_status,
            checks_passed: pr.checks_passed,
            checks_failed: pr.checks_failed,
            checks_pending: pr.checks_pending,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrWatchRecord {
    pub watch_id: String,
    pub thread_id: ThreadId,
    pub workspace_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    pub interval_secs: u64,
    pub once: bool,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fingerprint: Option<PrFingerprint>,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_triggered_at: Option<IsoDateTime>,
}

struct WatchEntry {
    record: PrWatchRecord,
    next_poll_at: Instant,
}

struct CachedSnapshot {
    snapshot: ThreadPullRequestSnapshot,
    cached_at: Instant,
}

#[derive(Default)]
struct PrWatcherState {
    cache: HashMap<(String, Option<String>), CachedSnapshot>,
    pending: HashMap<(String, Option<String>), Arc<()>>,
    feeds: HashMap<String, std::sync::Weak<PrFeed>>,
    watches: HashMap<String, WatchEntry>,
}

/// Shared PR snapshot cache and active PR watch registry.
#[derive(Clone, Default)]
pub struct PrWatcher {
    state: Arc<Mutex<PrWatcherState>>,
}

impl PrWatcher {
    pub fn new() -> Self {
        Self::default()
    }

    /// Fetches the branch PR snapshot with a short TTL cache unless `refresh` is true.
    pub async fn get_snapshot_cached(
        &self,
        workspace_root: String,
        branch_override: Option<String>,
        refresh: bool,
    ) -> ThreadPullRequestSnapshot {
        // A thread's creation-time branch can outlive an external checkout.
        let follow_checkout = branch_override.is_none();
        let branch_override = match branch_override.filter(|b| !b.trim().is_empty()) {
            Some(branch) => Some(branch),
            None => {
                let root = workspace_root.clone();
                tokio::task::spawn_blocking(move || forge::current_branch(root))
                    .await
                    .ok()
                    .flatten()
            }
        };
        let cache_key = (workspace_root.clone(), branch_override.clone());
        let request = Arc::new(());
        {
            let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
            guard
                .cache
                .retain(|_, entry| entry.cached_at.elapsed() < SNAPSHOT_CACHE_TTL);
            if !refresh {
                if let Some(entry) = guard.cache.get(&cache_key) {
                    if follow_checkout {
                        guard.publish_checkout(&workspace_root, &entry.snapshot);
                    }
                    return entry.snapshot.clone();
                }
            }
            guard.pending.insert(cache_key.clone(), request.clone());
        }

        let root_clone = workspace_root.clone();
        let branch_clone = branch_override.clone();
        let snapshot = tokio::task::spawn_blocking(move || {
            forge::get_branch_pull_request(root_clone, branch_clone.as_deref())
        })
        .await
        .unwrap_or_else(|err| ThreadPullRequestSnapshot {
            review_local_sha: None,
            branch: branch_override,
            forge: None,
            repo: None,
            pull_request: None,
            error: Some(err.to_string()),
            fetched_at: IsoDateTime::now(),
        });

        let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
        if !guard
            .pending
            .get(&cache_key)
            .is_some_and(|current| Arc::ptr_eq(current, &request))
        {
            return snapshot;
        }
        guard.pending.remove(&cache_key);
        if follow_checkout {
            guard.publish_checkout(&workspace_root, &snapshot);
        }
        guard.cache.insert(
            cache_key,
            CachedSnapshot {
                snapshot: snapshot.clone(),
                cached_at: Instant::now(),
            },
        );
        snapshot
    }

    pub fn invalidate_workspace(&self, workspace_root: &str) {
        let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
        guard.cache.retain(|(root, _), _| root != workspace_root);
        guard.pending.retain(|(root, _), _| root != workspace_root);
    }

    /// Registers (or replaces an existing active watch for the same thread+branch) a PR watch.
    pub async fn start_watch(
        &self,
        thread_id: ThreadId,
        workspace_root: String,
        branch: Option<String>,
        interval_secs: Option<u64>,
        once: bool,
    ) -> PrWatchRecord {
        let interval = interval_secs
            .unwrap_or(DEFAULT_POLL_INTERVAL_SECS)
            .clamp(MIN_POLL_INTERVAL_SECS, MAX_POLL_INTERVAL_SECS);
        let initial = self
            .get_snapshot_cached(workspace_root.clone(), branch.clone(), true)
            .await;
        let resolved_branch = initial.branch.clone().or(branch);
        let pr_number = initial.pull_request.as_ref().map(|pr| pr.number);
        let pr_url = initial.pull_request.as_ref().map(|pr| pr.url.clone());
        let last_fingerprint = initial.pull_request.as_ref().map(PrFingerprint::from_pr);

        let now = IsoDateTime::now();
        let watch_id = format!("prw_{}", Uuid::new_v4());
        let record = PrWatchRecord {
            watch_id: watch_id.clone(),
            thread_id: thread_id.clone(),
            workspace_root,
            branch: resolved_branch,
            pr_number,
            pr_url,
            interval_secs: interval,
            once,
            active: true,
            last_fingerprint,
            created_at: now.clone(),
            last_checked_at: Some(now),
            last_triggered_at: None,
        };

        let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
        // Deactivate any previous active watch for the same thread to avoid duplicate wakeups.
        for existing in guard.watches.values_mut() {
            if existing.record.thread_id == thread_id && existing.record.active {
                existing.record.active = false;
            }
        }
        guard.watches.insert(
            watch_id,
            WatchEntry {
                record: record.clone(),
                next_poll_at: Instant::now() + Duration::from_secs(interval),
            },
        );
        record
    }

    pub fn list_watches(&self, thread_id: Option<&ThreadId>) -> Vec<PrWatchRecord> {
        let guard = self.state.lock().expect("pr_watcher mutex poisoned");
        let mut out: Vec<PrWatchRecord> = guard
            .watches
            .values()
            .filter(|entry| thread_id.is_none_or(|tid| &entry.record.thread_id == tid))
            .map(|entry| entry.record.clone())
            .collect();
        out.sort_by(|a, b| a.created_at.as_str().cmp(b.created_at.as_str()));
        out
    }

    pub fn cancel_watch(&self, watch_id: &str) -> Option<PrWatchRecord> {
        let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
        let entry = guard.watches.get_mut(watch_id)?;
        entry.record.active = false;
        Some(entry.record.clone())
    }

    /// Returns `true` when any active PR watch has pending checks or has not yet produced a snapshot.
    pub fn has_pending_check_watches(&self) -> bool {
        let guard = self.state.lock().expect("pr_watcher mutex poisoned");
        guard.watches.values().any(|entry| {
            entry.record.active
                && entry
                    .record
                    .last_fingerprint
                    .as_ref()
                    .is_none_or(|fp| fp.checks_pending > 0)
        })
    }

    /// Polls due watches (or all active watches when `force` is true) and wakes threads on change.
    pub async fn poll_once(&self, orchestrator: &Orchestrator, force: bool) -> usize {
        let due: Vec<(String, PrWatchRecord)> = {
            let now = Instant::now();
            let guard = self.state.lock().expect("pr_watcher mutex poisoned");
            guard
                .watches
                .iter()
                .filter(|(_, entry)| entry.record.active && (force || entry.next_poll_at <= now))
                .map(|(id, entry)| (id.clone(), entry.record.clone()))
                .collect()
        };

        let mut triggered_count = 0usize;
        for (watch_id, record) in due {
            let snapshot = self
                .get_snapshot_cached(record.workspace_root.clone(), record.branch.clone(), true)
                .await;
            let now_iso = IsoDateTime::now();
            let next_fp = snapshot.pull_request.as_ref().map(PrFingerprint::from_pr);

            let changed = match (&record.last_fingerprint, &next_fp) {
                (Some(prev), Some(curr)) => prev != curr,
                (None, Some(_)) => true,
                _ => false,
            };

            let should_wake = changed && snapshot.pull_request.is_some();
            {
                let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
                if let Some(entry) = guard.watches.get_mut(&watch_id) {
                    entry.record.last_checked_at = Some(now_iso.clone());
                    entry.next_poll_at =
                        Instant::now() + Duration::from_secs(entry.record.interval_secs);
                    if let Some(ref pr) = snapshot.pull_request {
                        entry.record.pr_number = Some(pr.number);
                        entry.record.pr_url = Some(pr.url.clone());
                    }
                    if let Some(ref fp) = next_fp {
                        entry.record.last_fingerprint = Some(fp.clone());
                    }
                    if should_wake {
                        entry.record.last_triggered_at = Some(now_iso.clone());
                        if entry.record.once {
                            entry.record.active = false;
                        }
                    }
                }
            }

            if should_wake {
                if let Some(ref pr) = snapshot.pull_request {
                    let message = format_pr_change_notification(
                        &watch_id,
                        record.last_fingerprint.as_ref(),
                        pr,
                    );
                    if wake_thread_for_pr_change(orchestrator, &record.thread_id, message)
                        .await
                        .is_ok()
                    {
                        triggered_count += 1;
                    }
                }
            }
        }
        triggered_count
    }
}

fn format_pr_change_notification(
    watch_id: &str,
    previous: Option<&PrFingerprint>,
    pr: &PullRequestInfo,
) -> String {
    let mut changes = Vec::new();
    if let Some(prev) = previous {
        if prev.state != pr.state {
            changes.push(format!("state: {:?} -> {:?}", prev.state, pr.state));
        }
        if prev.review_state != pr.review_state {
            changes.push(format!(
                "review: {:?} -> {:?}",
                prev.review_state, pr.review_state
            ));
        }
        if prev.ci_status != pr.ci_status
            || prev.checks_passed != pr.checks_passed
            || prev.checks_failed != pr.checks_failed
            || prev.checks_pending != pr.checks_pending
        {
            changes.push(format!(
                "CI: {:?} ({} passed, {} failed, {} pending)",
                pr.ci_status, pr.checks_passed, pr.checks_failed, pr.checks_pending
            ));
        }
    } else {
        changes.push(format!(
            "PR detected: state={:?}, review={:?}, CI={:?}",
            pr.state, pr.review_state, pr.ci_status
        ));
    }

    let failing_names: Vec<&str> = pr
        .checks
        .iter()
        .filter(|c| c.status == CiCheckStatus::Failing)
        .map(|c| c.name.as_str())
        .collect();
    let failing_line = if failing_names.is_empty() {
        String::new()
    } else {
        format!("\nFailing checks: {}", failing_names.join(", "))
    };

    format!(
        "[PR Watch {watch_id}] Pull Request #{} ({}) updated:\n- {}\n- URL: {}{failing_line}",
        pr.number,
        pr.title,
        changes.join("; "),
        pr.url
    )
}

async fn wake_thread_for_pr_change(
    orchestrator: &Orchestrator,
    thread_id: &ThreadId,
    text: String,
) -> anyhow::Result<()> {
    let Some(thread) = orchestrator.get_thread_shell(thread_id)? else {
        return Ok(());
    };
    let cmd = OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: RunId::generate(),
        text,
        attachments: Vec::new(),
        model_selection: Some(thread.model_selection),
        created_by: Actor::Agent,
        creation_source: CreationSource::Server,
        sender_thread_id: None,
        queue_if_running: true,
    };
    let _ = orchestrator.dispatch(cmd).await?;
    Ok(())
}

/// Background runner for `PrWatcher`.
pub struct PrWatcherRunner {
    shutdown_tx: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

impl PrWatcherRunner {
    pub fn start(orchestrator: Orchestrator, watcher: PrWatcher) -> Self {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(WATCHER_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // Skip immediate tick on startup.
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        watcher.poll_once(&orchestrator, false).await;
                    }
                }
            }
        });
        Self {
            shutdown_tx,
            handle,
        }
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.handle.await;
    }
}

// UI viewers share one checkout poller. Unlike an MCP watch this never enqueues a turn.
struct PrFeed {
    tx: watch::Sender<Option<Arc<ThreadPullRequestSnapshot>>>,
    rx: watch::Receiver<Option<Arc<ThreadPullRequestSnapshot>>>,
}

impl PrWatcherState {
    // Commit the cache and viewer update under the same lock. Explicit branch
    // watches never publish to viewers following the working tree.
    fn publish_checkout(&self, root: &str, snapshot: &ThreadPullRequestSnapshot) {
        let Some(feed) = self.feeds.get(root).and_then(std::sync::Weak::upgrade) else {
            return;
        };
        feed.tx.send_if_modified(|latest| {
            if let Some(old) = latest.as_ref() {
                if old.branch == snapshot.branch
                    && old.review_local_sha == snapshot.review_local_sha
                    && old.repo == snapshot.repo
                    && old.forge == snapshot.forge
                    && old.error == snapshot.error
                    && old.pull_request == snapshot.pull_request
                {
                    return false;
                }
            }
            *latest = Some(Arc::new(snapshot.clone()));
            true
        });
    }
}

fn poll_delay(changed: bool, previous: Duration) -> Duration {
    if changed {
        SNAPSHOT_CACHE_TTL
    } else {
        (previous * 2).min(Duration::from_secs(300))
    }
}

impl PrWatcher {
    fn feed(&self, root: String) -> Arc<PrFeed> {
        let mut state = self.state.lock().expect("pr_watcher mutex poisoned");
        state.feeds.retain(|_, feed| feed.strong_count() > 0);
        if let Some(feed) = state.feeds.get(&root).and_then(std::sync::Weak::upgrade) {
            return feed;
        }
        let (tx, rx) = watch::channel(None);
        let feed = Arc::new(PrFeed { tx: tx.clone(), rx });
        state.feeds.insert(root.clone(), Arc::downgrade(&feed));
        let watcher = self.clone();
        tokio::spawn(async move {
            let mut delay = SNAPSHOT_CACHE_TTL;
            let mut previous = None;
            while !tx.is_closed() {
                watcher.get_snapshot_cached(root.clone(), None, false).await;
                let current = tx.borrow().clone();
                let unchanged =
                    matches!((&previous, &current), (Some(a), Some(b)) if Arc::ptr_eq(a,b));
                delay = poll_delay(!unchanged, delay);
                previous = current;
                tokio::select! {
                    _ = tx.closed() => break,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        });
        feed
    }

    pub(crate) fn stream(
        &self,
        state: &crate::http_ws::AppState,
        root: String,
        thread_id: ThreadId,
        subscription_id: String,
        out: tokio::sync::mpsc::UnboundedSender<axum::extract::ws::Message>,
    ) -> JoinHandle<()> {
        let state = state.clone();
        let feed = self.feed(root.clone());
        let mut rx = feed.rx.clone();
        tokio::spawn(async move {
            while rx.changed().await.is_ok() {
                if !crate::workspace_api::resolve_thread_workspace_root(&state, &thread_id)
                    .is_ok_and(|path| path == root)
                {
                    break;
                }
                let Some(snapshot) = rx.borrow_and_update().clone() else {
                    continue;
                };
                let frame = cgear_contracts::WsServerFrame::PullRequestStatus {
                    thread_id: thread_id.clone(),
                    subscription_id: subscription_id.clone(),
                    snapshot: Box::new((*snapshot).clone()),
                };
                if !crate::http_ws::queue_frame(&out, &frame) {
                    break;
                }
            }
            drop(feed);
        })
    }
}

#[cfg(test)]
mod feed_tests {
    use super::*;

    #[tokio::test]
    async fn shared_checkout_releases_and_ignores_timestamp_only_updates() {
        let watcher = PrWatcher::new();
        let first = watcher.feed("checkout".into());
        let second = watcher.feed("checkout".into());
        assert!(Arc::ptr_eq(&first, &second));
        let mut snapshot = ThreadPullRequestSnapshot {
            review_local_sha: None,
            branch: Some("main".into()),
            forge: None,
            repo: None,
            pull_request: None,
            error: None,
            fetched_at: IsoDateTime::new("2026-12-24T00:00:00Z"),
        };
        let mut listener = second.rx.clone();
        let state = watcher.state.lock().unwrap();
        state.publish_checkout("other", &snapshot);
        assert!(!listener.has_changed().unwrap());
        state.publish_checkout("checkout", &snapshot);
        assert!(listener.has_changed().unwrap());
        listener.borrow_and_update();
        snapshot.fetched_at = IsoDateTime::now();
        state.publish_checkout("checkout", &snapshot);
        assert!(!listener.has_changed().unwrap());
        snapshot.branch = Some("next".into());
        state.publish_checkout("checkout", &snapshot);
        assert!(listener.has_changed().unwrap());
        let sender = first.tx.clone();
        drop((listener, first, second));
        assert!(sender.is_closed());
    }

    #[test]
    fn idle_backoff_caps_and_resets_on_change() {
        let mut delay = SNAPSHOT_CACHE_TTL;
        for seconds in [30, 60, 120, 240, 300, 300] {
            delay = poll_delay(false, delay);
            assert_eq!(delay.as_secs(), seconds);
        }
        assert_eq!(poll_delay(true, delay), SNAPSHOT_CACHE_TTL);
    }
}
