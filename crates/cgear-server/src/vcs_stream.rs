//! Share local-only Git reads across sockets and threads bound to the same checkout.
//! Only the per-thread forwarder reads checkpoints. The shared channel never contains them.
use axum::extract::ws::Message;
use cgear_contracts::{
    GitBranchesSnapshot, GitStatusSnapshot, ThreadId, VcsStatusSnapshot, WsServerFrame,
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
    sync::{mpsc, watch},
    task::JoinHandle,
};

use crate::{
    http_ws::{AppState, queue_frame},
    workspace_api::resolve_thread_workspace_root,
};

mod remote;

type Local = (GitStatusSnapshot, GitBranchesSnapshot);
type Feed<T = Local> = watch::Receiver<Option<Arc<T>>>;
type Feeds<T> = Arc<Mutex<HashMap<String, Weak<Feed<T>>>>>;

#[derive(Clone, Default)]
pub(crate) struct Streams {
    local: Feeds<Local>,
    branches: Feeds<cgear_contracts::VcsBranchSnapshot>,
    remote: remote::Polls,
}

fn read_local(root: &str) -> Option<Local> {
    let status = vcs::git_status(root).ok()?;
    let branches = vcs::git_list_branches(Path::new(root)).ok()?;
    // A checkout can race the two commands. Never publish mismatched branches.
    (branches.current == status.branch).then_some((status, branches))
}

impl Streams {
    fn feed<T: Send + Sync + 'static>(
        sources: &Feeds<T>,
        root: String,
        read: fn(&str) -> Option<T>,
        branch_only: bool,
    ) -> (Arc<Feed<T>>, Feed<T>) {
        let mut feeds = sources.lock().expect("VCS feeds mutex poisoned");
        if let Some(feed) = feeds.get(&root).and_then(Weak::upgrade) {
            // A returning viewer may have just mutated the checkout. Wait for
            // the next read instead of replaying the previous viewer's snapshot.
            let mut rx = (*feed).clone();
            rx.borrow_and_update();
            return (feed, rx);
        }
        feeds.retain(|_, weak| weak.strong_count() != 0);
        let (tx, rx) = watch::channel(None);
        let feed = Arc::new(rx.clone());
        feeds.insert(root.clone(), Arc::downgrade(&feed));
        tokio::spawn(async move {
            #[cfg(target_os = "linux")]
            let mut watch = None;
            #[cfg(target_os = "linux")]
            let mut retry_at = tokio::time::Instant::now();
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
                let delay = if result.is_none() {
                    3000
                } else if branch_only && watched {
                    5000
                } else {
                    1000
                };
                // Tick even for unchanged Git state so thread-specific changes are observable.
                if tx.send(result.map(Arc::new)).is_err() {
                    break;
                }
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
                    _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
                    _ = refresh => {}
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
        out: mpsc::UnboundedSender<Message>,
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
            while rx.changed().await.is_ok() {
                let bound =
                    resolve_thread_workspace_root(&state, &thread_id).is_ok_and(|p| p == root);
                let snapshot = rx.borrow_and_update().as_deref().cloned().filter(|_| bound);
                if last.as_ref() != Some(&snapshot) || !bound {
                    last = Some(snapshot.clone());
                    if !queue_frame(
                        &out,
                        &WsServerFrame::VcsBranch {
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
        out: mpsc::UnboundedSender<Message>,
        operator: Option<cgear_contracts::SessionId>,
    ) -> JoinHandle<()> {
        let state = state.clone();
        let (feed, mut rx) = Self::feed(&self.local, root.clone(), read_local, false);
        let polls = self.remote.clone();
        tokio::spawn(async move {
            let mut previous = None;
            let mut ready = false;
            let remote = polls.watch_checkout(&state, &root, &thread_id, operator, rx.clone());
            tokio::pin!(remote);
            loop {
                tokio::select! {
                    changed = rx.changed() => if changed.is_err() { break; },
                    _ = &mut remote => break,
                }
                let local = rx.borrow_and_update().clone();
                let bound = resolve_thread_workspace_root(&state, &thread_id)
                    .is_ok_and(|path| path == root);
                let snapshot = local.filter(|_| bound).and_then(|git| {
                    let db = state.orchestrator.db().lock().ok()?;
                    let checkpoints =
                        ProjectionStore::list_checkpoints(db.connection(), &thread_id).ok()?;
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
                    if !queue_frame(&out, &frame) || !bound {
                        break;
                    }
                    previous = snapshot;
                    ready = true;
                }
            }
            drop(feed);
        })
    }
}
