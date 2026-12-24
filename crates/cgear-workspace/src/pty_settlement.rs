//! Terminal policy for explicit thread settlement. A provider turn ending never
//! invokes this policy.
use super::{PtyManager, PtySession, lock_state};
use cgear_contracts::{TerminalId, ThreadId};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
pub(super) fn idle_shell(session: &PtySession) -> std::io::Result<bool> {
    use std::fs;
    use std::path::Path;

    let proc = Path::new("/proc").join(session.child_pid.to_string());
    // exec can replace the shell without leaving a child process.
    let executable = fs::read_link(proc.join("exe"))?;
    if executable != fs::canonicalize(&session.shell)?
        || !matches!(
            executable.file_name().and_then(|name| name.to_str()),
            Some("sh" | "dash" | "bash" | "zsh" | "ksh" | "fish" | "ash")
        )
    {
        return Ok(false);
    }
    // A shell can execute a builtin loop without forking. A stopped or
    // runnable task must not be mistaken for a shell waiting at the prompt.
    let status = fs::read_to_string(proc.join("status"))?;
    if !status
        .lines()
        .any(|line| line.split_whitespace().take(2).eq(["State:", "S"]))
    {
        return Ok(false);
    }
    let mut inspected = false;
    for task in fs::read_dir(proc.join("task"))? {
        if !fs::read_to_string(task?.path().join("children"))?
            .trim()
            .is_empty()
        {
            return Ok(false);
        }
        inspected = true;
    }
    Ok(inspected)
}

#[cfg(not(target_os = "linux"))]
pub(super) fn idle_shell(_: &PtySession) -> std::io::Result<bool> {
    // Without a reliable process inspector preserve all unmarked terminals.
    Ok(false)
}

#[derive(PartialEq)]
struct Activity {
    generation: String,
    sequence: u64,
    input: Option<Instant>,
}

impl PtySession {
    fn activity(&self) -> Option<Activity> {
        let state = lock_state(&self.state);
        if !state.running {
            return None;
        }
        Some(Activity {
            generation: state.generation.clone(),
            sequence: state.sequence,
            input: *self.last_input.lock().unwrap_or_else(|e| e.into_inner()),
        })
    }

    fn idle_at(&self, before: &Activity) -> bool {
        // Allow the shell to consume recently submitted commands. A blocked
        // writer, inaccessible process state or concurrent output also vetoes.
        !before
            .input
            .is_some_and(|at| at.elapsed() < Duration::from_millis(500))
            && self.master.try_lock().is_ok()
            && idle_shell(self).unwrap_or(false)
            && self.activity().as_ref() == Some(before)
    }
}

impl PtyManager {
    fn thread_sessions(&self, owner: &ThreadId) -> Vec<Arc<PtySession>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|session| session.thread_id == *owner)
            .cloned()
            .collect()
    }

    /// Unknown activity prevents automatic settlement. Explicit stop requests
    /// are excluded since these sessions will be closed even if busy.
    pub fn has_active_subprocess(&self, owner: &ThreadId) -> bool {
        self.thread_sessions(owner).iter().any(|session| {
            !session.stop_on_settle
                && session
                    .activity()
                    .is_some_and(|mark| !session.idle_at(&mark))
        })
    }

    /// Run on a blocking worker. Snapshot the cohort once so that newly
    /// created sessions and replacement processes cannot be closed by mistake.
    pub fn close_on_settle(&self, owner: &ThreadId) -> Vec<TerminalId> {
        self.prepare_settlement(owner)()
    }

    /// Capture before scheduling so a later reopen cannot target new terminals.
    pub fn prepare_settlement(
        &self,
        owner: &ThreadId,
    ) -> impl FnOnce() -> Vec<TerminalId> + Send + use<> {
        let manager = self.clone();
        let mut cohort: Vec<_> = self
            .thread_sessions(owner)
            .into_iter()
            .map(|session| {
                let mark = session.activity();
                (session, mark)
            })
            .collect();
        cohort.sort_by_key(|(session, _)| !session.stop_on_settle);
        move || {
            let mut closed = Vec::new();
            for (session, mark) in cohort {
                if !session.stop_on_settle && !mark.as_ref().is_some_and(|m| session.idle_at(m)) {
                    continue;
                }
                {
                    let mut sessions = manager.sessions.lock().unwrap_or_else(|e| e.into_inner());
                    if !sessions
                        .get(&session.id)
                        .is_some_and(|current| Arc::ptr_eq(current, &session))
                        || (!session.stop_on_settle && session.activity() != mark)
                    {
                        continue;
                    }
                    sessions.remove(&session.id);
                }
                if Self::begin_close(&session) {
                    Self::finish_close(&session);
                }
                closed.push(session.id.clone());
            }
            closed
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::pty::PtyLocation;
    use cgear_contracts::TerminalCreateRequest;

    fn launch(manager: &PtyManager, owner: &ThreadId, stop: bool) -> Arc<PtySession> {
        let info = manager
            .create_session(
                owner,
                std::env::temp_dir(),
                TerminalCreateRequest {
                    stop_on_settle: Some(stop),
                    cols: 80,
                    rows: 24,
                    shell: Some("/bin/sh".into()),
                },
            )
            .unwrap();
        let session = manager.get_session(&info.id).unwrap();
        until(|| idle_shell(&session).unwrap_or(false) && session.activity().unwrap().sequence > 0);
        session
    }

    fn until(mut predicate: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(4);
        while !predicate() {
            assert!(
                Instant::now() < deadline,
                "PTY did not reach expected state"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn send(manager: &PtyManager, session: &PtySession, text: &str) {
        manager
            .write_input(&session.id, &session.activity().unwrap().generation, text)
            .unwrap();
    }

    #[test]
    fn closes_marked_then_idle_and_preserves_busy_and_other_threads() {
        let manager = PtyManager::new();
        let owner = ThreadId::generate();
        let marked = launch(&manager, &owner, true);
        let sibling = launch(&manager, &ThreadId::generate(), true);
        let idle = launch(&manager, &owner, false);
        send(&manager, &marked, "exec /bin/sleep 10\r");
        until(|| !idle_shell(&marked).unwrap());
        assert!(!manager.has_active_subprocess(&owner));
        let replaced = launch(&manager, &owner, false);
        send(&manager, &replaced, "exec /bin/sleep 10\r");
        let busy = launch(&manager, &owner, false);
        send(&manager, &busy, "/bin/sleep 10\r");
        until(|| {
            !idle_shell(&busy).unwrap()
                && busy.activity().unwrap().input.unwrap().elapsed() > Duration::from_millis(500)
        });
        assert!(manager.has_active_subprocess(&owner));
        assert_eq!(
            manager.close_on_settle(&owner),
            vec![marked.id.clone(), idle.id.clone()]
        );
        assert!(manager.close_on_settle(&owner).is_empty());
        for session in [&busy, &sibling, &replaced] {
            assert!(
                manager
                    .get_session(&session.id)
                    .unwrap()
                    .activity()
                    .is_some()
            );
            manager
                .close_session(&session.id, &session.activity().unwrap().generation)
                .unwrap();
        }
    }

    #[test]
    fn preserves_input_and_exited_history_and_retains_flag_across_restart() {
        let manager = PtyManager::new();
        let owner = ThreadId::generate();
        let exited = launch(&manager, &owner, false);
        send(&manager, &exited, "exit 0\r");
        until(|| exited.activity().is_none());
        let restart = launch(&manager, &owner, true);
        send(&manager, &restart, "exit 0\r");
        until(|| restart.activity().is_none());
        manager
            .restart_exited(
                &restart.id,
                &restart.id.to_string(),
                &PtyLocation {
                    cwd: std::env::temp_dir(),
                    project_root: std::env::temp_dir(),
                    is_worktree: false,
                },
            )
            .unwrap();
        let pending = launch(&manager, &owner, false);
        let mark = pending.activity().unwrap();
        send(&manager, &pending, "echo");
        assert!(!pending.idle_at(&mark));
        assert_eq!(manager.close_on_settle(&owner), vec![restart.id.clone()]);
        assert!(manager.get_session(&exited.id).is_ok());
        assert!(manager.get_session(&pending.id).is_ok());
        for session in [&exited, &pending] {
            manager
                .close_session(&session.id, &session.id.to_string())
                .unwrap();
        }
    }
}
