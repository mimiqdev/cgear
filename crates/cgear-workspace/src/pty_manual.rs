//! Manual project actions share a shell only while it belongs exclusively to
//! this client and we can prove the previous action returned to the prompt.
use super::*;

pub(super) struct ManualLaunch {
    owner: String,
    marker: String,
    launched: Instant,
}

fn interactive_line(shell: &str, command: &str) -> Option<(String, String)> {
    if !matches!(
        Path::new(shell).file_name()?.to_str()?,
        "sh" | "bash" | "dash" | "zsh" | "ksh" | "ash"
    ) || command.chars().any(char::is_control)
    {
        return None;
    }
    // A single quoted eval keeps comments, quotes, and reads inside the user's
    // command. A second line could be consumed as input by a foreground program.
    // The terminal echo contains printable escapes, never the actual OSC bytes.
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let marker = format!("\x1b]133;D;%s;{nonce}\x07");
    let quoted = command.replace('\'', "'\\''");
    let line = format!(" eval '{quoted}'; printf '\\033]133;D;%s;{nonce}\\007' \"$?\"\r");
    (line.len() < 1000).then_some((line, marker))
}

impl PtySession {
    fn ready_for_script(&self, owner: &str, cwd: &Path) -> Option<Instant> {
        let launch = self.manual.lock().ok()?;
        let launch = launch.as_ref()?;
        if launch.owner != owner
            || self.stop_on_settle
            || !settlement::idle_shell(self).unwrap_or(false)
            || std::fs::read_link(format!("/proc/{}/cwd", self.child_pid)).ok()? != cwd
        {
            return None;
        }
        let state = lock_state(&self.state);
        if !state.running {
            return None;
        }
        let tail: Vec<_> = state
            .ring
            .iter()
            .skip(state.ring.len().saturating_sub(8192))
            .copied()
            .collect();
        let text = String::from_utf8_lossy(&tail);
        let (start, end) = launch.marker.split_once("%s")?;
        let status = text.rsplit_once(start)?.1.split_once(end)?.0;
        status.parse::<u8>().ok()?;
        Some(launch.launched)
    }
}

impl PtyManager {
    pub fn launch_manual_script(
        &self,
        thread: &ThreadId,
        location: &PtyLocation,
        command: &str,
        stop: bool,
        reuse_owner: Option<&str>,
        preferred: Option<&TerminalId>,
        active: impl FnOnce() -> Result<bool>,
    ) -> Result<TerminalSessionInfo> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if !active()? {
            bail!("Thread is no longer active");
        }
        let shell = resolve_shell(None);
        let owner = reuse_owner.filter(|_| !stop);
        let line = owner.and_then(|_| interactive_line(&shell, command));
        let cwd = std::fs::canonicalize(&location.cwd)?;
        let reusable = line.as_ref().and_then(|_| {
            sessions
                .values()
                .filter(|s| s.thread_id == *thread && s.shell == shell)
                .filter_map(|s| {
                    s.ready_for_script(owner?, &cwd)
                        .map(|time| (time, s.clone()))
                })
                .max_by_key(|(time, s)| (preferred == Some(&s.id), *time))
                .map(|(_, s)| s)
        });
        let session = if let Some(session) = reusable {
            session
        } else {
            let id = TerminalId::generate();
            let req = TerminalCreateRequest {
                shell: Some(shell),
                cols: 80,
                rows: 24,
                stop_on_settle: Some(stop),
            };
            let session = Self::spawn_session(
                thread,
                location,
                req,
                id.clone(),
                id.to_string(),
                if line.is_some() { None } else { Some(command) },
            )?;
            sessions.insert(id, session.clone());
            session
        };
        if let Some((data, marker)) = line {
            let mut master = session.master.lock().unwrap_or_else(|e| e.into_inner());
            let mut manual = session.manual.lock().unwrap_or_else(|e| e.into_inner());
            *manual = None;
            *session.last_input.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
            master.write_all(data.as_bytes())?;
            *manual = Some(ManualLaunch {
                owner: owner.unwrap().to_owned(),
                marker,
                launched: Instant::now(),
            });
        }
        Ok(session.info())
    }
}
