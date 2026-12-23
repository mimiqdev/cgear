//! Background tracking-ref refresh. Only authorized status subscriptions supply demand.
use super::{AppState, Feed, ThreadId};
use crate::{auth::check_session_active, workspace_api::writable_root};
use cgear_contracts::SessionId;
use cgear_core::SettingsStore;
use cgear_workspace::vcs;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    process::Command,
    time::{Instant, timeout},
};

type Key = (PathBuf, String);
#[derive(Clone, Default)]
pub(super) struct Polls(Arc<Mutex<HashMap<Key, Arc<tokio::sync::Mutex<Schedule>>>>>);

#[derive(Default)]
struct Schedule {
    last: Option<Instant>,
    failures: u32,
    idle: u32,
}

impl Schedule {
    fn delay(&self, base: Duration) -> Duration {
        if self.failures > 0 {
            return base.max(Duration::from_secs(
                (30 << (self.failures - 1).min(5)).min(900),
            ));
        }
        base.max(
            base.saturating_mul(1 << self.idle.min(16))
                .min(Duration::from_secs(300)),
        )
    }

    fn finish(&mut self, ok: bool) {
        self.last = Some(Instant::now());
        if ok {
            self.failures = 0;
            self.idle = self.idle.saturating_add(1);
        } else {
            self.failures = self.failures.saturating_add(1);
            self.idle = 0;
        }
    }
}

fn interval(state: &AppState, session: &SessionId) -> Option<Duration> {
    let db = state.orchestrator.db().lock().ok()?;
    check_session_active(&db, session).ok()?;
    let ms = SettingsStore::get_server_settings(db.connection())
        .ok()?
        .automatic_git_fetch_interval;
    (ms >= 1000).then(|| Duration::from_millis(ms))
}

impl Polls {
    fn schedule(&self, key: Key) -> Arc<tokio::sync::Mutex<Schedule>> {
        let mut map = self.0.lock().expect("remote Git polling mutex poisoned");
        map.retain(|_, slot| {
            Arc::strong_count(slot) > 1
                || slot.try_lock().is_ok_and(|s| {
                    s.last
                        .is_some_and(|last| last.elapsed() < Duration::from_secs(900))
                })
        });
        map.entry(key).or_default().clone()
    }

    pub(super) async fn watch_checkout(
        &self,
        state: &AppState,
        root: &str,
        thread: &ThreadId,
        operator: Option<SessionId>,
        mut feed: Feed,
    ) {
        let Some(session) = operator else {
            return std::future::pending().await;
        };
        let mut previous = None;
        let mut target = None;
        let mut missing_since: Option<Instant> = None;
        while feed.changed().await.is_ok() {
            let Some(local) = feed.borrow_and_update().clone() else {
                continue;
            };
            let Some(base) = interval(state, &session) else {
                target = None;
                continue;
            };
            if local.0.branch.is_none() || local.0.head_commit.is_none() {
                target = None;
                continue;
            }
            let changed = previous.as_ref() != Some(&local);
            previous = Some(local.clone());
            if let Some((ref branch, ref upstream, ref slot)) = target {
                if branch == &local.0.branch && upstream == &local.0.upstream_ref {
                    let slot: &Arc<tokio::sync::Mutex<Schedule>> = slot;
                    let Ok(mut s) = slot.try_lock() else { continue };
                    if changed {
                        s.idle = 0;
                    }
                    if s.last.is_some_and(|last| last.elapsed() < s.delay(base)) {
                        continue;
                    }
                }
            }
            if !changed && missing_since.is_some_and(|t| t.elapsed() < base) {
                continue;
            }
            let path = PathBuf::from(root);
            let Ok(Some((key, cmd))) =
                tokio::task::spawn_blocking(move || vcs::status_fetch_command(&path)).await
            else {
                missing_since = Some(Instant::now());
                target = None;
                continue;
            };
            missing_since = None;
            let slot = self.schedule(key);
            target = Some((
                local.0.branch.clone(),
                local.0.upstream_ref.clone(),
                slot.clone(),
            ));
            let Ok(mut s) = slot.try_lock() else { continue };
            if s.last.is_some_and(|last| last.elapsed() < s.delay(base)) {
                continue;
            }
            let Ok((_permit, current)) = writable_root(state, thread) else {
                continue;
            };
            if current != root || interval(state, &session).is_none() {
                continue;
            }
            // The subscription owns this future, so unsubscribe cancels a running fetch.
            let mut fetch = Command::from(cmd);
            fetch.kill_on_drop(true);
            let ok = matches!(timeout(Duration::from_secs(300), fetch.status()).await, Ok(Ok(status)) if status.success());
            s.finish(ok);
            if changed { s.idle = 0; }
        }
    }
}

#[test]
fn delays_are_bounded_and_failures_reset_on_success() {
    let mut s = Schedule::default();
    let base = Duration::from_secs(30);
    assert_eq!(s.delay(base), base);
    for _ in 0..8 {
        s.finish(true);
    }
    assert_eq!(s.delay(base), Duration::from_secs(300));
    for expected in [30, 60, 120, 240, 480, 900, 900] {
        s.finish(false);
        assert_eq!(s.delay(base), Duration::from_secs(expected));
    }
    s.finish(true);
    assert_eq!(s.failures, 0);
    assert_eq!(s.delay(base), Duration::from_secs(60));
}
