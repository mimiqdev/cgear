//! Share local-only Git reads across sockets and threads bound to the same checkout.
//! Only the per-thread forwarder reads checkpoints. The shared channel never contains them.
use cgear_contracts::{
    GitBranchesSnapshot, GitStatusSnapshot, ThreadId, ThreadStreamMessage, VcsStatusSnapshot,
    WsServerFrame,
};
use cgear_core::ProjectionStore;
use cgear_workspace::vcs;
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::{
    sync::watch,
    task::JoinHandle,
};

use crate::{
    http_ws::{AppState, WsOutTx, queue_frame},
    workspace_api::resolve_thread_workspace_root,
};

mod remote;

type Local = (GitStatusSnapshot, GitBranchesSnapshot);
struct FeedSignals {
    /// Wakes the poll task immediately when a new viewer attaches so it gets a fresh read.
    poll_now: tokio::sync::Notify,
    /// Notified after each completed read so newly attached viewers (!ready) receive a fresh snapshot
    /// while steady-state viewers only wake on actual `rx.changed()` diffs.
    completed: tokio::sync::Notify,
}

struct SharedFeed<T> {
    rx: watch::Receiver<Option<Arc<T>>>,
    signals: Arc<FeedSignals>,
}
type Feed<T = Local> = watch::Receiver<Option<Arc<T>>>;
type Feeds<T> = Arc<Mutex<HashMap<String, Weak<SharedFeed<T>>>>>;

#[derive(Clone, Default)]
pub(crate) struct Streams {
    local: Feeds<Local>,
    branches: Feeds<cgear_contracts::VcsBranchSnapshot>,
    remote: remote::Polls,
}

fn poll_delay(failed: bool, branch_only: bool, watched: bool, unchanged: u32) -> Duration {
    // Without a working OS watch, retain the shorter fallback for checkout changes.
    Duration::from_secs(if failed {
        3
    } else if watched && (branch_only || unchanged >= 4) {
        5
    } else if unchanged >= 4 {
        3
    } else if unchanged >= 2 {
        2
    } else {
        1
    })
}

fn read_local(root: &str) -> Option<Local> {
    let status = vcs::git_status(root).ok()?;
    let branches = vcs::git_list_branches(Path::new(root)).ok()?;
    // A checkout can race the two commands. Never publish mismatched branches.
    (branches.current == status.branch).then_some((status, branches))
}

impl Streams {
    pub(crate) fn set_fetch_interval(&self, ms: u64) {
        self.remote.set_interval(ms);
    }

    fn feed<T: PartialEq + Send + Sync + 'static>(
        sources: &Feeds<T>,
        root: String,
        read: fn(&str) -> Option<T>,
        branch_only: bool,
    ) -> (Arc<SharedFeed<T>>, Feed<T>) {
        let mut feeds = sources.lock().expect("VCS feeds mutex poisoned");
        if let Some(feed) = feeds.get(&root).and_then(Weak::upgrade) {
            // A returning viewer may have just mutated the checkout. Wait for
            // the next fresh read instead of replaying the previous viewer's snapshot.
            let mut rx = feed.rx.clone();
            rx.borrow_and_update();
            feed.signals.poll_now.notify_one();
            return (feed, rx);
        }
        feeds.retain(|_, weak| weak.strong_count() != 0);
        let (tx, rx) = watch::channel(None);
        let signals = Arc::new(FeedSignals {
            poll_now: tokio::sync::Notify::new(),
            completed: tokio::sync::Notify::new(),
        });
        let feed = Arc::new(SharedFeed {
            rx: rx.clone(),
            signals: Arc::clone(&signals),
        });
        feeds.insert(root.clone(), Arc::downgrade(&feed));
        // Hold only `signals` (never `Arc<SharedFeed>` or a `watch::Receiver`) so
        // dropping the last subscriber immediately closes `tx` and stops this task.
        tokio::spawn(async move {
            #[cfg(target_os = "linux")]
            let mut watch = None;
            #[cfg(target_os = "linux")]
            let mut retry_at = tokio::time::Instant::now();
            let mut unchanged_polls: u32 = 0;
            loop {
                #[cfg(target_os = "linux")]
                if watch.is_none() && tokio::time::Instant::now() >= retry_at {
                    watch = cgear_workspace::vcs_watch::HeadWatch::open(Path::new(&root)).await;
                    retry_at = tokio::time::Instant::now() + Duration::from_secs(30);
                }
                let path = root.clone();
                let result = tokio::select! {
                    _ = tx.closed() => break,
                    value = tokio::task::spawn_blocking(move || read(&path)) => value.ok().flatten(),
                };
                let watched = {
                    #[cfg(target_os = "linux")]
                    {
                        watch.is_some()
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        false
                    }
                };
                let failed = result.is_none();
                let next_value = result.map(Arc::new);
                let changed = tx.send_if_modified(|current| {
                    let same = match (current.as_deref(), next_value.as_deref()) {
                        (None, None) => true,
                        (Some(a), Some(b)) => a == b,
                        _ => false,
                    };
                    if same {
                        false
                    } else {
                        *current = next_value;
                        true
                    }
                });
                signals.completed.notify_waiters();
                if changed {
                    unchanged_polls = 0;
                } else {
                    unchanged_polls = unchanged_polls.saturating_add(1);
                }
                if tx.is_closed() {
                    break;
                }
                let delay = poll_delay(failed, branch_only, watched, unchanged_polls);
                let refresh = async {
                    #[cfg(target_os = "linux")]
                    if let Some(active) = &watch {
                        if active.changed().await.is_err() {
                            watch = None;
                        }
                        // Coalesce a checkout's index and HEAD updates.
                        tokio::time::sleep(Duration::from_millis(60)).await;
                        return;
                    }
                    std::future::pending::<()>().await
                };
                tokio::select! {
                    _ = tx.closed() => break,
                    _ = signals.poll_now.notified() => {
                        unchanged_polls = 0;
                    }
                    _ = tokio::time::sleep(delay) => {}
                    _ = refresh => {
                        unchanged_polls = 0;
                    }
                }
            }
        });
        (feed, rx)
    }

    pub(crate) fn start_branch(
        &self,
        state: &AppState,
        root: String,
        thread_id: ThreadId,
        subscription_id: String,
        out: WsOutTx,
    ) -> JoinHandle<()> {
        let state = state.clone();
        let (feed, mut rx) = Self::feed(
            &self.branches,
            root.clone(),
            |p| vcs::branch_snapshot(Path::new(p)),
            true,
        );
        tokio::spawn(async move {
            let mut last = None;
            let mut ready = false;
            loop {
                tokio::select! {
                    changed = rx.changed() => if changed.is_err() { break; },
                    _ = feed.signals.completed.notified(), if !ready => {}
                }
                let bound =
                    resolve_thread_workspace_root(&state, &thread_id).await.is_ok_and(|p| p == root);
                let snapshot = rx.borrow_and_update().as_deref().cloned().filter(|_| bound);
                if !ready || last.as_ref() != Some(&snapshot) || !bound {
                    last = Some(snapshot.clone());
                    ready = true;
                    if !queue_frame(
                        &out,
                        WsServerFrame::VcsBranch {
                            thread_id: thread_id.clone(),
                            subscription_id: subscription_id.clone(),
                            snapshot,
                        },
                    ) || !bound
                    {
                        break;
                    }
                }
            }
            drop(feed);
        })
    }

    pub(crate) fn start(
        &self,
        state: &AppState,
        root: String,
        thread_id: ThreadId,
        subscription_id: String,
        out: WsOutTx,
        operator: Option<cgear_contracts::SessionId>,
    ) -> JoinHandle<()> {
        let state = state.clone();
        let (feed, mut rx) = Self::feed(&self.local, root.clone(), read_local, false);
        let polls = self.remote.clone();
        let mut thread_events = state.orchestrator.hub().subscribe_thread_raw(&thread_id);
        let mut thread_events_open = true;
        tokio::spawn(async move {
            let mut previous = None;
            let mut ready = false;
            let remote = polls.watch_checkout(
                &state,
                &root,
                &thread_id,
                operator,
                rx.clone(),
                &feed.signals.poll_now,
            );
            tokio::pin!(remote);
            loop {
                tokio::select! {
                    changed = rx.changed() => {
                        if changed.is_err() { break; }
                    }
                    _ = feed.signals.completed.notified(), if !ready => {}
                    ev = thread_events.recv(), if thread_events_open => {
                        match ev.as_deref() {
                            Ok(
                                ThreadStreamMessage::RunUpdated { .. }
                                | ThreadStreamMessage::ThreadUpdated { .. }
                                | ThreadStreamMessage::Snapshot { .. },
                            ) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                thread_events_open = false;
                                continue;
                            }
                            Ok(_) => continue,
                        }
                    }
                    _ = &mut remote => break,
                }
                let local = rx.borrow_and_update().clone();
                let bound = resolve_thread_workspace_root(&state, &thread_id)
                    .await
                    .is_ok_and(|path| path == root);
                let snapshot = local.filter(|_| bound).and_then(|git| {
                    let checkpoints = state
                        .orchestrator
                        .with_read_connection(|conn| {
                            ProjectionStore::list_checkpoints(conn, &thread_id)
                        })
                        .ok()?;
                    Some((git, checkpoints))
                });
                if !ready || previous != snapshot || !bound {
                    let frame = WsServerFrame::VcsStatus {
                        thread_id: thread_id.clone(),
                        subscription_id: subscription_id.clone(),
                        snapshot: snapshot.as_ref().map(|(local, checkpoints)| {
                            Box::new(VcsStatusSnapshot {
                                status: local.0.clone(),
                                branches: local.1.clone(),
                                checkpoints: checkpoints.clone(),
                            })
                        }),
                    };
                    if !queue_frame(&out, frame) || !bound {
                        break;
                    }
                    previous = snapshot;
                    ready = true;
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_healthy_watched_checkouts_use_the_long_idle_interval() {
        assert_eq!(poll_delay(false, false, true, 0), Duration::from_secs(1));
        assert_eq!(poll_delay(false, false, true, 4), Duration::from_secs(5));
        assert_eq!(poll_delay(false, false, false, 4), Duration::from_secs(3));
        assert_eq!(poll_delay(true, true, true, 4), Duration::from_secs(3));
    }

    #[tokio::test]
    async fn dropping_last_subscriber_releases_feed_without_strong_cycle() {
        let sources: Feeds<u32> = Feeds::default();
        let root = "/tmp/nonexistent-cgear-vcs-cycle-test".to_owned();
        let (feed, mut rx) = Streams::feed(&sources, root.clone(), |_| Some(42), false);

        // Wait until the poll task produces the initial value.
        rx.changed().await.expect("initial value");
        assert_eq!(rx.borrow().as_deref().copied(), Some(42));

        let weak_feed = {
            let map = sources.lock().expect("feeds lock");
            map.get(&root).cloned().expect("feed entry")
        };
        assert!(weak_feed.upgrade().is_some());

        // Drop all subscriber handles; the poll task must not keep SharedFeed alive.
        drop(rx);
        drop(feed);
        assert!(
            weak_feed.upgrade().is_none(),
            "SharedFeed must drop immediately once the last subscriber leaves"
        );
    }
}
