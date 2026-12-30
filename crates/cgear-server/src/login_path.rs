//! macOS login-shell `PATH` resolution for minimal launch environments (e.g. Finder / LaunchServices).

use std::collections::HashSet;
use std::io::Read as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// Bounded timeout when probing the user's login shell for `PATH`.
pub const LOGIN_PATH_TIMEOUT: Duration = Duration::from_secs(2);

const LOGIN_PATH_MARKER_START: &str = "__CGEAR_PATH_START__";
const LOGIN_PATH_MARKER_END: &str = "__CGEAR_PATH_END__";
const MAX_LOGIN_PATH_STDOUT_BYTES: u64 = 64 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// Returns `true` when `current_path` is empty or only contains base OS directories.
pub fn is_minimal_path(current_path: &str) -> bool {
    let entries: Vec<&str> = current_path
        .split(':')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .collect();
    if entries.is_empty() {
        return true;
    }
    entries.iter().all(|entry| {
        matches!(
            *entry,
            "/usr/bin"
                | "/bin"
                | "/usr/sbin"
                | "/sbin"
                | "/System/Cryptexes/App/usr/bin"
                | "/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/local/bin"
                | "/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin"
                | "/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/appleinternal/bin"
        )
    })
}

/// Extracts the `PATH` value wrapped between our start/end markers from shell stdout.
///
/// Uses the last complete marker pair so shell startup banners or echoed commands
/// cannot corrupt the extracted value.
pub fn extract_marked_path(stdout: &str) -> Option<String> {
    let end_idx = stdout.rfind(LOGIN_PATH_MARKER_END)?;
    let prefix = &stdout[..end_idx];
    let start_idx = prefix.rfind(LOGIN_PATH_MARKER_START)?;
    let value = prefix[start_idx + LOGIN_PATH_MARKER_START.len()..]
        .trim_matches(|ch| ch == '\r' || ch == '\n');
    if value.is_empty() || value.contains('\0') || value.contains('\n') || value.contains('\r') {
        return None;
    }
    Some(value.to_owned())
}

fn dedup_key(entry: &str) -> &str {
    if entry.len() > 1 {
        entry.trim_end_matches('/')
    } else {
        entry
    }
}

/// Merges `discovered` entries after `existing`, preserving order and removing duplicates.
pub fn merge_paths(existing: &str, discovered: &str) -> String {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut merged: Vec<&str> = Vec::new();
    for entry in existing.split(':').chain(discovered.split(':')) {
        let trimmed = entry.trim();
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.contains('\n')
            || trimmed.contains('\r')
        {
            continue;
        }
        let key = dedup_key(trimmed);
        if seen.insert(key) {
            merged.push(trimmed);
        }
    }
    merged.join(":")
}

fn shell_probe_command(shell_path: &str) -> &'static str {
    let name = Path::new(shell_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if name == "fish" {
        "printf '\\n__CGEAR_PATH_START__%s__CGEAR_PATH_END__\\n' (string join : $PATH)"
    } else {
        "printf '\\n__CGEAR_PATH_START__%s__CGEAR_PATH_END__\\n' \"$PATH\""
    }
}

/// Runs `shell` with `args` under a strict wall-clock timeout and returns the extracted `PATH`.
/// Fails open (returns `None`) on spawn errors, non-zero exit, malformed output, or timeout.
pub fn resolve_login_shell_path_with(
    shell: &str,
    args: &[&str],
    timeout: Duration,
) -> Option<String> {
    let mut child = Command::new(shell)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(MAX_LOGIN_PATH_STDOUT_BYTES).read_to_end(&mut buf);
        let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(remaining.min(POLL_INTERVAL));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };

    if !status.success() {
        return None;
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    let output = rx.recv_timeout(remaining).ok()?;
    extract_marked_path(&output)
}

/// Resolves the user's login-shell `PATH` with the given timeout.
pub fn resolve_login_shell_path(shell: &str, timeout: Duration) -> Option<String> {
    let cmd = shell_probe_command(shell);
    resolve_login_shell_path_with(shell, &["-l", "-c", cmd], timeout)
}

/// On macOS, when started with a minimal `PATH`, merges entries from the user's login shell.
///
/// # Safety / Threading
/// Must be called once at process startup **before** spawning worker threads or the async runtime.
#[cfg(target_os = "macos")]
pub fn ensure_macos_login_shell_path() {
    let current = std::env::var("PATH").unwrap_or_default();
    if !is_minimal_path(&current) {
        return;
    }
    let shell = std::env::var("SHELL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && Path::new(s).is_file())
        .unwrap_or_else(|| "/bin/zsh".to_owned());
    let Some(discovered) = resolve_login_shell_path(&shell, LOGIN_PATH_TIMEOUT) else {
        return;
    };
    let merged = merge_paths(&current, &discovered);
    if merged != current && !merged.is_empty() {
        // Safe because `main()` invokes this synchronously before starting the Tokio runtime.
        unsafe {
            std::env::set_var("PATH", &merged);
        }
    }
}

/// No-op on non-macOS platforms.
#[cfg(not(target_os = "macos"))]
pub fn ensure_macos_login_shell_path() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_minimal_path_recognizes_launchservices_and_full_paths() {
        assert!(is_minimal_path(""));
        assert!(is_minimal_path("  :  "));
        assert!(is_minimal_path("/usr/bin:/bin:/usr/sbin:/sbin"));
        assert!(is_minimal_path(
            "/usr/bin:/bin:/usr/sbin:/sbin:/System/Cryptexes/App/usr/bin"
        ));
        assert!(!is_minimal_path("/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"));
        assert!(!is_minimal_path("/Users/dev/.local/bin:/usr/bin:/bin"));
        assert!(!is_minimal_path("/usr/local/bin:/usr/bin:/bin"));
    }

    #[test]
    fn extract_marked_path_handles_banners_and_uses_last_pair() {
        let noisy = "Welcome to zsh!\n__CGEAR_PATH_START__/old/path__CGEAR_PATH_END__\n\
                     motd line\n__CGEAR_PATH_START__/opt/homebrew/bin:/Users/dev/.local/bin:/usr/bin__CGEAR_PATH_END__\n";
        assert_eq!(
            extract_marked_path(noisy).as_deref(),
            Some("/opt/homebrew/bin:/Users/dev/.local/bin:/usr/bin")
        );
        assert_eq!(extract_marked_path("no markers here"), None);
        assert_eq!(
            extract_marked_path("__CGEAR_PATH_START____CGEAR_PATH_END__"),
            None
        );
        assert_eq!(
            extract_marked_path("__CGEAR_PATH_START__/a\0/b__CGEAR_PATH_END__"),
            None
        );
        assert_eq!(
            extract_marked_path("__CGEAR_PATH_START__/a\n/b__CGEAR_PATH_END__"),
            None
        );
    }

    #[test]
    fn merge_paths_preserves_order_and_deduplicates() {
        let existing = "/usr/bin:/bin:/usr/bin";
        let discovered = "/opt/homebrew/bin:/usr/bin/:/Users/dev/.local/bin:/opt/homebrew/bin/:/bin";
        assert_eq!(
            merge_paths(existing, discovered),
            "/usr/bin:/bin:/opt/homebrew/bin:/Users/dev/.local/bin"
        );
    }

    #[test]
    fn merge_paths_skips_empty_and_control_entries() {
        assert_eq!(
            merge_paths(":/usr/bin::", ":/opt/homebrew/bin:/bad\nentry:/bad\0entry:/bin"),
            "/usr/bin:/opt/homebrew/bin:/bin"
        );
    }

    #[test]
    fn resolve_login_shell_path_extracts_valid_output() {
        let script = "echo banner; printf '\\n__CGEAR_PATH_START__%s__CGEAR_PATH_END__\\n' '/opt/homebrew/bin:/usr/bin'";
        let resolved = resolve_login_shell_path_with(
            "/bin/sh",
            &["-c", script],
            Duration::from_secs(2),
        );
        assert_eq!(resolved.as_deref(), Some("/opt/homebrew/bin:/usr/bin"));
    }

    #[test]
    fn resolve_login_shell_path_fails_open_on_timeout_and_errors() {
        let start = Instant::now();
        let timed_out = resolve_login_shell_path_with(
            "/bin/sh",
            &["-c", "sleep 5"],
            Duration::from_millis(120),
        );
        assert_eq!(timed_out, None);
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "timeout probe took too long: {:?}",
            start.elapsed()
        );

        let failed = resolve_login_shell_path_with(
            "/bin/sh",
            &["-c", "printf '__CGEAR_PATH_START__/opt/bin__CGEAR_PATH_END__'; exit 1"],
            Duration::from_secs(1),
        );
        assert_eq!(failed, None);

        let missing = resolve_login_shell_path_with(
            "/nonexistent/cgear-test-shell",
            &["-l", "-c", "true"],
            Duration::from_secs(1),
        );
        assert_eq!(missing, None);
    }
}
