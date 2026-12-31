//! Pi CLI executable resolution with `PATH`-first lookup and `mise` fallbacks.
//!
//! When C-Gear Desktop launches from Finder on macOS, the backend often starts with a minimal
//! `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) and probes `zsh -lc`, which does not read `~/.zshrc`
//! where users commonly activate `mise`. This module preserves explicit paths and normal `PATH`
//! lookup first, then falls back to known `mise` shim directories and finally `mise which`.

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

/// Bounded timeout when running `mise which <binary>`.
pub const MISE_WHICH_TIMEOUT: Duration = Duration::from_secs(2);

const MAX_DISPLAYED_PATH_ENTRIES: usize = 8;

/// Origin of a resolved Pi executable path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PiBinarySource {
    /// Explicit path containing a path separator (e.g. `/custom/bin/pi`).
    ExplicitPath,
    /// Found via `PATH`.
    Path,
    /// Found in a known `mise` shim directory.
    MiseShim,
    /// Resolved by executing `mise which <binary>`.
    MiseWhich,
}

/// Successfully located Pi executable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPiBinary {
    pub path: PathBuf,
    pub source: PiBinarySource,
}

/// Error returned when Pi cannot be located via `PATH` or fallback locations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PiBinaryNotFound {
    pub binary_path: String,
    pub checked_locations: Vec<String>,
}

impl fmt::Display for PiBinaryNotFound {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "could not locate Pi ('{}'). Checked: {}",
            self.binary_path,
            self.checked_locations.join(", ")
        )
    }
}

impl std::error::Error for PiBinaryNotFound {}

/// Returns `true` when `binary_path` contains a path separator (and should not use `PATH` or
/// `mise` fallbacks).
pub fn has_path_separator(binary_path: &str) -> bool {
    binary_path.chars().any(std::path::is_separator)
}

fn is_valid_abs_dir_value(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
    {
        return None;
    }
    let path = PathBuf::from(trimmed);
    path.is_absolute().then_some(path)
}

fn env_value(env: &BTreeMap<String, String>, key: &str) -> Option<OsString> {
    if let Some(val) = env.get(key) {
        return Some(OsString::from(val));
    }
    std::env::var_os(key)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn summarize_path_var(path_var: Option<&OsString>) -> String {
    let Some(raw) = path_var else {
        return "PATH (unset)".to_owned();
    };
    let entries: Vec<String> = std::env::split_paths(raw)
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| dir.display().to_string())
        .collect();
    if entries.is_empty() {
        return "PATH (empty)".to_owned();
    }
    if entries.len() <= MAX_DISPLAYED_PATH_ENTRIES {
        return format!("PATH ({})", entries.join(":"));
    }
    let head = entries[..MAX_DISPLAYED_PATH_ENTRIES].join(":");
    format!(
        "PATH ({head}:... +{} more)",
        entries.len() - MAX_DISPLAYED_PATH_ENTRIES
    )
}

/// Returns deduplicated candidate `mise` shim paths for `binary_path` based on `env` (falling
/// back to the current process environment for keys not present in `env`).
pub fn known_mise_shim_candidates(
    binary_path: &str,
    env: &BTreeMap<String, String>,
) -> Vec<PathBuf> {
    if binary_path.is_empty() || has_path_separator(binary_path) {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push = |dir: PathBuf| {
        let candidate = dir.join(binary_path);
        if seen.insert(candidate.clone()) {
            out.push(candidate);
        }
    };

    if let Some(mise_data_dir) = env_value(env, "MISE_DATA_DIR")
        .and_then(|v| v.into_string().ok())
        .and_then(|s| is_valid_abs_dir_value(&s))
    {
        push(mise_data_dir.join("shims"));
    }
    if let Some(xdg_data_home) = env_value(env, "XDG_DATA_HOME")
        .and_then(|v| v.into_string().ok())
        .and_then(|s| is_valid_abs_dir_value(&s))
    {
        push(xdg_data_home.join("mise").join("shims"));
    }
    if let Some(home) = env_value(env, "HOME")
        .and_then(|v| v.into_string().ok())
        .and_then(|s| is_valid_abs_dir_value(&s))
    {
        push(home.join(".local").join("share").join("mise").join("shims"));
    }
    out
}

fn find_in_path(binary_path: &str, path_var: Option<&OsString>) -> Option<PathBuf> {
    let raw = path_var?;
    for dir in std::env::split_paths(raw) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(binary_path);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn find_mise_executable(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let path_var = env_value(env, "PATH");
    if let Some(found) = find_in_path("mise", path_var.as_ref()) {
        return Some(found);
    }
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    if let Some(home) = env_value(env, "HOME")
        .and_then(|v| v.into_string().ok())
        .and_then(|s| is_valid_abs_dir_value(&s))
    {
        candidates.push(home.join(".local").join("bin").join("mise"));
        candidates.push(home.join(".cargo").join("bin").join("mise"));
    }
    candidates.push(PathBuf::from("/opt/homebrew/bin/mise"));
    candidates.push(PathBuf::from("/usr/local/bin/mise"));
    candidates
        .into_iter()
        .filter(|path| seen.insert(path.clone()))
        .find(|path| is_executable_file(path))
}

fn parse_mise_which_output(stdout: &[u8]) -> Option<PathBuf> {
    let text = std::str::from_utf8(stdout).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
    {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() && is_executable_file(&path) {
        Some(path)
    } else {
        None
    }
}

/// Resolves `binary_path` synchronously using explicit-path check, `PATH`, and known `mise` shim
/// locations (without spawning `mise which`).
pub fn resolve_pi_binary_from_path_and_shims(
    binary_path: &str,
    env: &BTreeMap<String, String>,
) -> Result<ResolvedPiBinary, PiBinaryNotFound> {
    if has_path_separator(binary_path) {
        let candidate = Path::new(binary_path);
        if is_executable_file(candidate) {
            return Ok(ResolvedPiBinary {
                path: candidate.to_path_buf(),
                source: PiBinarySource::ExplicitPath,
            });
        }
        return Err(PiBinaryNotFound {
            binary_path: binary_path.to_owned(),
            checked_locations: vec![binary_path.to_owned()],
        });
    }

    let path_var = env_value(env, "PATH");
    if let Some(found) = find_in_path(binary_path, path_var.as_ref()) {
        return Ok(ResolvedPiBinary {
            path: found,
            source: PiBinarySource::Path,
        });
    }

    let mut checked = vec![summarize_path_var(path_var.as_ref())];
    for candidate in known_mise_shim_candidates(binary_path, env) {
        if is_executable_file(&candidate) {
            return Ok(ResolvedPiBinary {
                path: candidate,
                source: PiBinarySource::MiseShim,
            });
        }
        checked.push(candidate.display().to_string());
    }

    Err(PiBinaryNotFound {
        binary_path: binary_path.to_owned(),
        checked_locations: checked,
    })
}

/// Resolves `binary_path` with `PATH`-first lookup, then known `mise` shim locations, and
/// finally `mise which <binary_path>` when `mise` is available.
pub async fn resolve_pi_binary_async(
    binary_path: &str,
    env: &BTreeMap<String, String>,
) -> Result<ResolvedPiBinary, PiBinaryNotFound> {
    let mut not_found = match resolve_pi_binary_from_path_and_shims(binary_path, env) {
        Ok(resolved) => return Ok(resolved),
        Err(err) => err,
    };

    if has_path_separator(binary_path)
        || binary_path.is_empty()
        || binary_path.starts_with('-')
        || binary_path.chars().any(char::is_control)
    {
        return Err(not_found);
    }

    if let Some(mise_bin) = find_mise_executable(env) {
        not_found
            .checked_locations
            .push(format!("`{} which {binary_path}`", mise_bin.display()));
        let mut cmd = Command::new(&mise_bin);
        cmd.arg("which")
            .arg(binary_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if !env.is_empty() {
            cmd.envs(env);
        }
        if let Ok(Ok(output)) = tokio::time::timeout(MISE_WHICH_TIMEOUT, cmd.output()).await
            && output.status.success()
            && let Some(path) = parse_mise_which_output(&output.stdout)
        {
            return Ok(ResolvedPiBinary {
                path,
                source: PiBinarySource::MiseWhich,
            });
        }
    }

    Err(not_found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::SystemTime;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new() -> Self {
            let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "cgear-pi-binary-{}-{nanos}-{seq}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[cfg(unix)]
    fn write_exec(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt as _;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, body).unwrap();
        let mut perms = fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).unwrap();
    }

    fn base_isolated_env(home: &Path, path: &str) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        env.insert("PATH".to_owned(), path.to_owned());
        env.insert("HOME".to_owned(), home.display().to_string());
        env.insert("MISE_DATA_DIR".to_owned(), String::new());
        env.insert("XDG_DATA_HOME".to_owned(), String::new());
        env
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn path_takes_precedence_over_mise_shim() {
        let dir = TempDir::new();
        let path_dir = dir.path().join("bin");
        let home_dir = dir.path().join("home");
        let path_pi = path_dir.join("pi");
        let shim_pi = home_dir.join(".local/share/mise/shims/pi");
        write_exec(&path_pi, "#!/bin/sh\necho path-pi\n");
        write_exec(&shim_pi, "#!/bin/sh\necho shim-pi\n");

        let env = base_isolated_env(&home_dir, &path_dir.display().to_string());
        let resolved = resolve_pi_binary_async("pi", &env).await.unwrap();
        assert_eq!(resolved.source, PiBinarySource::Path);
        assert_eq!(resolved.path, path_pi);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discovers_mise_shim_with_minimal_path() {
        let dir = TempDir::new();
        let home_dir = dir.path().join("home");
        let shim_pi = home_dir.join(".local/share/mise/shims/pi");
        write_exec(&shim_pi, "#!/bin/sh\necho 1.10.0\n");

        let env = base_isolated_env(&home_dir, "/usr/bin:/bin:/usr/sbin:/sbin");
        let resolved = resolve_pi_binary_async("pi", &env).await.unwrap();
        assert_eq!(resolved.source, PiBinarySource::MiseShim);
        assert_eq!(resolved.path, shim_pi);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn checks_mise_data_dir_and_xdg_data_home_before_home_default() {
        let dir = TempDir::new();
        let home_dir = dir.path().join("home");
        let xdg_dir = dir.path().join("xdg");
        let mise_dir = dir.path().join("mise-data");

        let home_shim = home_dir.join(".local/share/mise/shims/pi");
        let xdg_shim = xdg_dir.join("mise/shims/pi");
        let mise_shim = mise_dir.join("shims/pi");
        write_exec(&home_shim, "#!/bin/sh\n");
        write_exec(&xdg_shim, "#!/bin/sh\n");

        let mut env = base_isolated_env(&home_dir, "/nonexistent");
        env.insert("XDG_DATA_HOME".to_owned(), xdg_dir.display().to_string());
        let resolved = resolve_pi_binary_async("pi", &env).await.unwrap();
        assert_eq!(resolved.path, xdg_shim);

        write_exec(&mise_shim, "#!/bin/sh\n");
        env.insert("MISE_DATA_DIR".to_owned(), mise_dir.display().to_string());
        let resolved = resolve_pi_binary_async("pi", &env).await.unwrap();
        assert_eq!(resolved.path, mise_shim);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn falls_back_to_mise_which_when_shim_absent() {
        let dir = TempDir::new();
        let home_dir = dir.path().join("home");
        let mise_bin = home_dir.join(".local/bin/mise");
        let real_pi = dir.path().join("installs/pi/1.10.0/pi");
        write_exec(&real_pi, "#!/bin/sh\necho 1.10.0\n");
        write_exec(
            &mise_bin,
            &format!("#!/bin/sh\nif [ \"$1\" = \"which\" ] && [ \"$2\" = \"pi\" ]; then echo '{}'; exit 0; fi\nexit 1\n", real_pi.display()),
        );

        let env = base_isolated_env(&home_dir, "/nonexistent");
        let resolved = resolve_pi_binary_async("pi", &env).await.unwrap();
        assert_eq!(resolved.source, PiBinarySource::MiseWhich);
        assert_eq!(resolved.path, real_pi);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn missing_pi_reports_clear_error_with_checked_locations() {
        let dir = TempDir::new();
        let home_dir = dir.path().join("home");
        let mise_bin = home_dir.join(".local/bin/mise");
        write_exec(&mise_bin, "#!/bin/sh\nexit 1\n");

        let env = base_isolated_env(&home_dir, "/usr/bin:/bin");
        let err = resolve_pi_binary_async("pi", &env).await.unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("could not locate Pi"), "unexpected msg: {msg}");
        assert!(msg.contains("PATH (/usr/bin:/bin)"), "unexpected msg: {msg}");
        assert!(
            msg.contains(
                &home_dir
                    .join(".local/share/mise/shims/pi")
                    .display()
                    .to_string()
            ),
            "unexpected msg: {msg}"
        );
        assert!(msg.contains("which pi"), "unexpected msg: {msg}");
    }

    #[tokio::test]
    async fn explicit_missing_path_does_not_fall_back_to_mise_shims() {
        let dir = TempDir::new();
        let home_dir = dir.path().join("home");
        #[cfg(unix)]
        write_exec(&home_dir.join(".local/share/mise/shims/pi"), "#!/bin/sh\n");

        let missing = dir.path().join("does-not-exist/pi");
        let env = base_isolated_env(&home_dir, "/usr/bin:/bin");
        let err = resolve_pi_binary_async(&missing.display().to_string(), &env)
            .await
            .unwrap_err();
        assert_eq!(err.checked_locations, vec![missing.display().to_string()]);
        assert!(err.to_string().contains("could not locate Pi"));
    }
}
