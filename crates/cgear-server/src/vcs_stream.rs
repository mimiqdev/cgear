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

type Local = (GitStatusSnapshot, GitBranchesSnapshot);
type Feed = watch::Receiver<Option<Arc<Local>>>;

#[derive(Clone, Default)]
pub(crate) struct Streams(Arc<Mutex<HashMap<String, Weak<Feed>>>>);

fn read_local(root: &str) -> Option<Local> {
    let status = vcs::git_status(root).ok()?;
    let branches = vcs::git_list_branches(Path::new(root)).ok()?;
    // A checkout can race the two commands. Never publish mismatched branches.
    (branches.current == status.branch).then_some((status, branches))
}

impl Streams {
    fn feed(&self, root: String) -> (Arc<Feed>, Feed) {
        let mut feeds = self.0.lock().expect("VCS feeds mutex poisoned");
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
            loop {
                let path = root.clone();
                let result = tokio::select! {
                    _ = tx.closed() => break,
                    value = tokio::task::spawn_blocking(move || read_local(&path)) => value.ok().flatten(),
                };
                let delay = if result.is_some() { 1000 } else { 3000 };
                // Tick even for unchanged Git state so thread-specific changes are observable.
                if tx.send(result.map(Arc::new)).is_err() {
                    break;
                }
                tokio::select! {
                    _ = tx.closed() => break,
                    _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
                }
            }
        });
        (feed, rx)
    }

    pub(crate) fn start(
        &self,
        state: &AppState,
        root: String,
        thread_id: ThreadId,
        subscription_id: String,
        out: mpsc::UnboundedSender<Message>,
    ) -> JoinHandle<()> {
        let state = state.clone();
        let (feed, mut rx) = self.feed(root.clone());
        tokio::spawn(async move {
            let mut previous = None;
            let mut ready = false;
            while rx.changed().await.is_ok() {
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
