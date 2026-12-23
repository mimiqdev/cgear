//! Commit observation. Git owns the hook lifecycle. Only selected Trace2 fields
//! are forwarded. Never publish command arguments, paths or raw trace records.
use anyhow::Result;
use cgear_contracts::GitHookProgress as Event;
use std::{
    fs,
    io::{self, Read},
    os::fd::OwnedFd,
    os::unix::{
        fs::DirBuilderExt,
        net::{UnixDatagram, UnixStream},
    },
    path::PathBuf,
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};

struct TraceDir(PathBuf);
impl Drop for TraceDir {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("events"));
        let _ = fs::remove_dir(&self.0);
    }
}

fn trace_socket(command: &mut Command) -> io::Result<(TraceDir, UnixDatagram)> {
    let path = std::env::temp_dir().join(format!("cgear-{}", uuid::Uuid::new_v4()));
    fs::DirBuilder::new().mode(0o700).create(&path)?;
    let dir = TraceDir(path);
    let path = dir.0.join("events");
    let socket = UnixDatagram::bind(&path)?;
    socket.set_nonblocking(true)?;
    command.env(
        "GIT_TRACE2_EVENT",
        format!("af_unix:dgram:{}", path.display()),
    );
    Ok((dir, socket))
}

#[derive(Default)]
struct Hooks(Vec<(String, u64, String, Instant)>);

impl Hooks {
    fn parse(&mut self, bytes: &[u8]) -> Option<Event> {
        let record: serde_json::Value = serde_json::from_slice(bytes).ok()?;
        let sid = record["sid"].as_str()?;
        let child = record["child_id"].as_u64()?;
        match record["event"].as_str()? {
            "child_start" if record["child_class"] == "hook" && self.0.len() < 64 => {
                let hook_name = record["hook_name"].as_str()?;
                if hook_name.is_empty()
                    || hook_name.len() > 100
                    || !hook_name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return None;
                }
                self.0
                    .push((sid.into(), child, hook_name.into(), Instant::now()));
                Some(Event::HookStarted {
                    hook_name: hook_name.into(),
                })
            }
            "child_exit" => {
                let index = self
                    .0
                    .iter()
                    .rposition(|(s, c, ..)| s == sid && *c == child)?;
                let (_, _, hook_name, started) = self.0.remove(index);
                let duration_ms = record["t_rel"]
                    .as_f64()
                    .map(|s| (s * 1000.).round() as u64)
                    .unwrap_or_else(|| started.elapsed().as_millis() as u64);
                Some(Event::HookFinished {
                    hook_name,
                    duration_ms,
                    exit_code: record["code"].as_i64().and_then(|n| i32::try_from(n).ok()),
                })
            }
            _ => None,
        }
    }
}

fn plain(line: &[u8]) -> String {
    let text = String::from_utf8_lossy(line);
    let mut chars = text.chars();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.next() {
                Some('[') => {
                    chars.find(|c| ('@'..='~').contains(c));
                }
                Some(']' | 'P' | '_' | '^' | 'X') => {
                    let mut escape = false;
                    for ch in chars.by_ref() {
                        if ch == '\x07' || (escape && ch == '\\') {
                            break;
                        }
                        escape = ch == '\x1b';
                    }
                }
                _ => {}
            }
        } else if !c.is_control() {
            out.push(c);
        }
    }
    out.trim().chars().take(500).collect()
}

struct Stream {
    socket: UnixStream,
    name: &'static str,
    partial: Vec<u8>,
    pending: Option<Event>,
}

impl Stream {
    fn new(name: &'static str) -> io::Result<(Self, Stdio)> {
        let (socket, writer) = UnixStream::pair()?;
        socket.set_nonblocking(true)?;
        Ok((
            Self {
                socket,
                name,
                partial: vec![],
                pending: None,
            },
            Stdio::from(OwnedFd::from(writer)),
        ))
    }

    fn line(&mut self, hook: Option<&str>) {
        let text = plain(&self.partial);
        self.partial.clear();
        if !text.is_empty() {
            self.pending = Some(Event::HookOutput {
                hook_name: hook.map(str::to_owned),
                stream: self.name.into(),
                text,
            });
        }
    }

    fn drain(&mut self, hook: Option<&str>, stderr: &mut Vec<u8>) -> bool {
        let mut buf = [0; 8192];
        for _ in 0..64 {
            let n = match self.socket.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            if self.name == "stderr" {
                stderr.extend_from_slice(&buf[..n]);
                if stderr.len() > 65536 {
                    stderr.drain(..stderr.len() - 65536);
                }
            }
            for &b in &buf[..n] {
                if matches!(b, b'\r' | b'\n') {
                    self.line(hook);
                } else if self.partial.len() < 8192 {
                    self.partial.push(b);
                }
            }
        }
        self.pending.is_some()
    }
}

pub(crate) fn run(command: &mut Command, mut report: impl FnMut(Event)) -> Result<Output> {
    let trace = trace_socket(command).ok();
    let (out, stdout) = Stream::new("stdout")?;
    let (err, stderr) = Stream::new("stderr")?;
    let mut streams = [out, err];
    let mut child = command
        .stdin(Stdio::null())
        .stdout(stdout)
        .stderr(stderr)
        .spawn()?;
    let mut hooks = Hooks::default();
    let mut packet = vec![0; 65536];
    let mut stderr = Vec::new();
    let mut last = None;
    loop {
        let status = child.try_wait()?;
        if let Some((_, socket)) = &trace {
            for _ in 0..256 {
                let Ok(n) = socket.recv(&mut packet) else {
                    break;
                };
                if let Some(event) = hooks.parse(&packet[..n]) {
                    // A short-lived hook can start and finish between two reads.
                    // Drain its last output before announcing the phase transition.
                    if let Event::HookFinished { hook_name, .. } = &event {
                        for stream in &mut streams {
                            stream.drain(Some(hook_name), &mut stderr);
                            stream.line(Some(hook_name));
                            if let Some(line) = stream.pending.take() {
                                report(line);
                            }
                        }
                    }
                    report(event);
                }
            }
        }
        let hook = hooks.0.last().map(|h| h.2.as_str());
        let mut pending = false;
        for stream in &mut streams {
            pending |= stream.drain(hook, &mut stderr);
            if status.is_some() {
                stream.line(hook);
            }
        }
        if status.is_some()
            || (pending && last.is_none_or(|t: Instant| t.elapsed() >= Duration::from_millis(75)))
        {
            for stream in &mut streams {
                if let Some(event) = stream.pending.take() {
                    report(event);
                }
            }
            last = Some(Instant::now());
        }
        if let Some(status) = status {
            return Ok(Output {
                status,
                stdout: Vec::new(),
                stderr,
            });
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_color_and_terminal_titles_and_bounds_multibyte_text() {
        assert_eq!(plain(b"\x1b]0;hidden\x07\x1b[32m OK\x1b[0m "), "OK");
        assert_eq!(plain("文".repeat(501).as_bytes()), "文".repeat(500));
    }

    #[test]
    fn child_numbers_are_scoped_by_git_session() {
        let mut hooks = Hooks::default();
        for (sid, name) in [("parent", "pre-commit"), ("nested", "commit-msg")] {
            let record = serde_json::json!({"event":"child_start","sid":sid,"child_class":"hook",
                "hook_name":name,"child_id":1});
            assert!(matches!(
                hooks.parse(record.to_string().as_bytes()),
                Some(Event::HookStarted { .. })
            ));
        }
        let done = br#"{"event":"child_exit","sid":"parent","child_id":1,"code":0}"#;
        assert!(
            matches!(hooks.parse(done),Some(Event::HookFinished{hook_name,..}) if hook_name=="pre-commit")
        );
        assert!(hooks.parse(done).is_none());
        assert_eq!(hooks.0.last().unwrap().2, "commit-msg");
    }
}
