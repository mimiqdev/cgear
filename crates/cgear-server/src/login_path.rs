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

/// Merges absolute `discovered` entries after `existing`, preserving order and removing duplicates.
pub fn merge_paths(existing: &str, discovered: &str) -> String {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut merged: Vec<&str> = Vec::new();
    for (is_discovered, entry) in existing
        .split(':')
        .map(|entry| (false, entry))
        .chain(discovered.split(':').map(|entry| (true, entry)))
    {
        let trimmed = entry.trim();
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.contains('\n')
            || trimmed.contains('\r')
        {
            continue;
        }
        if is_discovered && !Path::new(trimmed).is_absolute() {
            continue;
        }
        let key = dedup_key(trimmed);
        if seen.insert(key) {
            merged.push(trimmed);
        }
    }
    merged.join(":")
}

fn valid_abs_env_dir(raw: Option<&str>) -> Option<&Path> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
        || trimmed.contains(':')
    {
        return None;
    }
    let path = Path::new(trimmed);
    path.is_absolute().then_some(path)
}

/// Returns existing well-known user tool and shim directories in precedence order.
///
/// Checked after `PATH` and login-shell `PATH` so explicit user overrides always win.
pub fn well_known_user_tool_dirs(
    home: Option<&str>,
    xdg_data_home: Option<&str>,
    mise_data_dir: Option<&str>,
    is_dir: impl Fn(&Path) -> bool,
) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut dirs: Vec<String> = Vec::new();
    let mut push_if_dir = |candidate: std::path::PathBuf| {
        if !is_dir(&candidate) {
            return;
        }
        let Some(text) = candidate.to_str() else {
            return;
        };
        if text.is_empty()
            || text.contains('\0')
            || text.contains('\n')
            || text.contains('\r')
            || text.contains(':')
        {
            return;
        }
        let key = dedup_key(text).to_owned();
        if seen.insert(key) {
            dirs.push(text.to_owned());
        }
    };

    if let Some(dir) = valid_abs_env_dir(mise_data_dir) {
        push_if_dir(dir.join("shims"));
    }
    if let Some(dir) = valid_abs_env_dir(xdg_data_home) {
        push_if_dir(dir.join("mise").join("shims"));
    }
    if let Some(dir) = valid_abs_env_dir(home) {
        push_if_dir(dir.join(".local").join("share").join("mise").join("shims"));
        push_if_dir(dir.join(".local").join("bin"));
        push_if_dir(dir.join(".cargo").join("bin"));
        push_if_dir(dir.join(".volta").join("bin"));
        push_if_dir(dir.join(".asdf").join("shims"));
    }
    push_if_dir(std::path::PathBuf::from("/opt/homebrew/bin"));
    push_if_dir(std::path::PathBuf::from("/usr/local/bin"));
    dirs
}

/// Merges `current` `PATH`, optional login-shell `discovered` `PATH`, and `fallback_dirs`
/// in order, preserving uniqueness and keeping existing/login-shell entries ahead of fallbacks.
pub fn merge_login_and_fallback_paths(
    current: &str,
    discovered: Option<&str>,
    fallback_dirs: &[String],
) -> String {
    let with_login = match discovered {
        Some(login_path) => merge_paths(current, login_path),
        None => merge_paths(current, ""),
    };
    if fallback_dirs.is_empty() {
        return with_login;
    }
    merge_paths(&with_login, &fallback_dirs.join(":"))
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
    if !Path::new(shell).is_absolute() {
        return None;
    }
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

#[cfg(any(target_os = "macos", test))]
fn select_login_shell(
    env_shell: Option<&str>,
    pw_shell: impl FnOnce() -> Option<String>,
    is_valid_file: impl Fn(&Path) -> bool,
) -> String {
    let pick = |candidate: Option<&str>| -> Option<String> {
        let trimmed = candidate?.trim();
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.contains('\n')
            || trimmed.contains('\r')
        {
            return None;
        }
        let path = Path::new(trimmed);
        if !path.is_absolute() || !is_valid_file(path) {
            return None;
        }
        Some(trimmed.to_owned())
    };
    pick(env_shell)
        .or_else(|| {
            let from_pw = pw_shell();
            pick(from_pw.as_deref())
        })
        .unwrap_or_else(|| "/bin/zsh".to_owned())
}

#[cfg(target_os = "macos")]
fn account_login_shell() -> Option<String> {
    use std::ffi::CStr;
    // SAFETY: `getuid()` has no preconditions; `getpwuid()` returns null or a pointer
    // to a passwd entry whose `pw_shell` C string is valid until the next passwd call.
    // Invoked once synchronously in `main()` before spawning threads.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_shell.is_null() {
            return None;
        }
        let raw = CStr::from_ptr((*pw).pw_shell).to_str().ok()?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    }
}

/// Resolves the user's login shell on macOS: `SHELL` env var, then `getpwuid`, then `/bin/zsh`.
#[cfg(target_os = "macos")]
pub fn resolve_login_shell() -> String {
    let env_shell = std::env::var("SHELL").ok();
    select_login_shell(env_shell.as_deref(), account_login_shell, Path::is_file)
}

/// On macOS, when started with a minimal `PATH`, merges entries from the user's login shell
/// followed by existing well-known user tool and shim directories (such as `mise` shims).
///
/// # Safety / Threading
/// Must be called once at process startup **before** spawning worker threads or the async runtime.
#[cfg(target_os = "macos")]
pub fn ensure_macos_login_shell_path() {
    let current = std::env::var("PATH").unwrap_or_default();
    if !is_minimal_path(&current) {
        return;
    }
    let shell = resolve_login_shell();
    let discovered = resolve_login_shell_path(&shell, LOGIN_PATH_TIMEOUT);
    let home = std::env::var("HOME").ok();
    let xdg_data_home = std::env::var("XDG_DATA_HOME").ok();
    let mise_data_dir = std::env::var("MISE_DATA_DIR").ok();
    let fallback_dirs = well_known_user_tool_dirs(
        home.as_deref(),
        xdg_data_home.as_deref(),
        mise_data_dir.as_deref(),
        Path::is_dir,
    );
    let merged = merge_login_and_fallback_paths(&current, discovered.as_deref(), &fallback_dirs);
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
    fn merge_paths_ignores_relative_discovered_entries_but_preserves_existing() {
        assert_eq!(
            merge_paths("./existing:/usr/bin", ".:..:bin:relative/dir:/opt/homebrew/bin:/bin"),
            "./existing:/usr/bin:/opt/homebrew/bin:/bin"
        );
    }

    #[test]
    fn select_login_shell_orders_env_then_passwd_then_zsh_and_rejects_relative() {
        let valid = |p: &Path| {
            matches!(
                p.to_str(),
                Some("/opt/homebrew/bin/fish") | Some("/bin/bash") | Some("/bin/zsh")
            )
        };

        // Valid absolute SHELL wins without consulting passwd.
        let mut pw_called = false;
        let selected = select_login_shell(
            Some("/opt/homebrew/bin/fish"),
            || {
                pw_called = true;
                Some("/bin/bash".to_owned())
            },
            valid,
        );
        assert_eq!(selected, "/opt/homebrew/bin/fish");
        assert!(!pw_called);

        // Missing or relative SHELL falls back to passwd pw_shell.
        assert_eq!(
            select_login_shell(None, || Some("/opt/homebrew/bin/fish".to_owned()), valid),
            "/opt/homebrew/bin/fish"
        );
        assert_eq!(
            select_login_shell(
                Some("bin/fish"),
                || Some("/bin/bash".to_owned()),
                valid,
            ),
            "/bin/bash"
        );
        assert_eq!(
            select_login_shell(
                Some("   "),
                || Some("/opt/homebrew/bin/fish".to_owned()),
                valid,
            ),
            "/opt/homebrew/bin/fish"
        );

        // Relative or invalid pw_shell falls back to /bin/zsh.
        assert_eq!(
            select_login_shell(None, || Some("relative/bash".to_owned()), valid),
            "/bin/zsh"
        );
        assert_eq!(
            select_login_shell(
                Some("sh"),
                || Some("/nonexistent/shell".to_owned()),
                valid,
            ),
            "/bin/zsh"
        );
    }

    #[test]
    fn resolve_login_shell_path_with_rejects_relative_shell_path() {
        assert_eq!(
            resolve_login_shell_path_with("sh", &["-c", "echo hi"], Duration::from_secs(1)),
            None
        );
        assert_eq!(
            resolve_login_shell_path_with("./sh", &["-c", "echo hi"], Duration::from_secs(1)),
            None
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

    #[test]
    fn well_known_user_tool_dirs_orders_existing_dirs_and_skips_missing_or_relative() {
        let existing: HashSet<&str> = [
            "/custom-mise/shims",
            "/custom-xdg/mise/shims",
            "/Users/dev/.local/share/mise/shims",
            "/Users/dev/.local/bin",
            "/opt/homebrew/bin",
        ]
        .into_iter()
        .collect();

        let dirs = well_known_user_tool_dirs(
            Some("/Users/dev"),
            Some("/custom-xdg"),
            Some("/custom-mise"),
            |path| path.to_str().is_some_and(|s| existing.contains(s)),
        );
        assert_eq!(
            dirs,
            vec![
                "/custom-mise/shims",
                "/custom-xdg/mise/shims",
                "/Users/dev/.local/share/mise/shims",
                "/Users/dev/.local/bin",
                "/opt/homebrew/bin",
            ]
        );

        // Relative or colon-containing env vars are ignored.
        let filtered = well_known_user_tool_dirs(
            Some("relative/home"),
            Some("/bad:xdg"),
            Some("mise-rel"),
            |path| path.to_str() == Some("/opt/homebrew/bin"),
        );
        assert_eq!(filtered, vec!["/opt/homebrew/bin"]);
    }

    #[test]
    fn well_known_user_tool_dirs_deduplicates_matching_mise_and_home_shims() {
        let dirs = well_known_user_tool_dirs(
            Some("/Users/dev"),
            Some("/Users/dev/.local/share"),
            Some("/Users/dev/.local/share/mise"),
            |path| {
                path.to_str()
                    == Some("/Users/dev/.local/share/mise/shims")
            },
        );
        assert_eq!(dirs, vec!["/Users/dev/.local/share/mise/shims"]);
    }

    #[test]
    fn merge_login_and_fallback_paths_keeps_explicit_and_login_first() {
        let fallback = vec![
            "/Users/dev/.local/share/mise/shims".to_owned(),
            "/Users/dev/.local/bin".to_owned(),
            "/opt/homebrew/bin".to_owned(),
        ];

        // Explicit PATH first, then login-shell PATH, then fallback dirs, deduplicated.
        let merged = merge_login_and_fallback_paths(
            "/usr/bin:/bin",
            Some("/custom/first:/opt/homebrew/bin/:/usr/bin"),
            &fallback,
        );
        assert_eq!(
            merged,
            "/usr/bin:/bin:/custom/first:/opt/homebrew/bin/:/Users/dev/.local/share/mise/shims:/Users/dev/.local/bin"
        );

        // Even when login-shell probe returns None, existing fallback dirs are appended.
        let no_login = merge_login_and_fallback_paths(
            "/usr/bin:/bin:/usr/sbin:/sbin",
            None,
            &fallback,
        );
        assert_eq!(
            no_login,
            "/usr/bin:/bin:/usr/sbin:/sbin:/Users/dev/.local/share/mise/shims:/Users/dev/.local/bin:/opt/homebrew/bin"
        );
    }
}
