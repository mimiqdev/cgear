//! Fast, zero-dependency host capability probe for optional LayerFS support.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cgear_contracts::LayerfsCapability;

pub const MIN_LAYERFS_VERSION: (u64, u64, u64) = (2, 0, 2);
const VERSION_TIMEOUT: Duration = Duration::from_secs(2);

/// Probe whether the current host can run `layerfs` (`>= 2.0.2`) in host mode.
/// Never fails hard or creates files/directories; returns a structured capability summary.
pub fn probe_layerfs_capability(bin_override: Option<&str>) -> LayerfsCapability {
    let mount_route = platform_mount_route().map(str::to_owned);
    if mount_route.is_none() {
        return LayerfsCapability {
            available: false,
            version: None,
            mount_route: None,
            binary_path: None,
            reason: Some(format!(
                "host platform '{}' does not support LayerFS host mounts",
                std::env::consts::OS
            )),
        };
    }

    let requested_bin = bin_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("layerfs");
    let Some(binary_path) = resolve_executable(requested_bin) else {
        return LayerfsCapability {
            available: false,
            version: None,
            mount_route,
            binary_path: None,
            reason: Some(if bin_override.is_some_and(|s| !s.trim().is_empty()) {
                format!("configured layerfs binary '{requested_bin}' not found or not executable")
            } else {
                "layerfs binary not found on PATH".to_owned()
            }),
        };
    };
    let binary_path_str = binary_path.display().to_string();

    let version_output = match run_version_with_timeout(&binary_path, VERSION_TIMEOUT) {
        Ok(output) => output,
        Err(reason) => {
            return LayerfsCapability {
                available: false,
                version: None,
                mount_route,
                binary_path: Some(binary_path_str),
                reason: Some(reason),
            };
        }
    };

    let Some(version_str) = parse_layerfs_version(&version_output) else {
        return LayerfsCapability {
            available: false,
            version: None,
            mount_route,
            binary_path: Some(binary_path_str),
            reason: Some(format!(
                "could not parse semver from `layerfs --version` output: {}",
                truncate_for_reason(&version_output)
            )),
        };
    };

    let Some((parsed, is_prerelease)) = parse_semver_parts(&version_str) else {
        return LayerfsCapability {
            available: false,
            version: Some(version_str),
            mount_route,
            binary_path: Some(binary_path_str),
            reason: Some("invalid semver returned by `layerfs --version`".to_owned()),
        };
    };

    if !is_supported_layerfs_version(parsed, is_prerelease) {
        return LayerfsCapability {
            available: false,
            version: Some(version_str),
            mount_route,
            binary_path: Some(binary_path_str),
            reason: Some(format!(
                "layerfs >= {}.{}.{} is required (pre-releases at {}.{}.{} are not accepted)",
                MIN_LAYERFS_VERSION.0,
                MIN_LAYERFS_VERSION.1,
                MIN_LAYERFS_VERSION.2,
                MIN_LAYERFS_VERSION.0,
                MIN_LAYERFS_VERSION.1,
                MIN_LAYERFS_VERSION.2
            )),
        };
    }

    if let Err(reason) = check_platform_mount_prerequisites() {
        return LayerfsCapability {
            available: false,
            version: Some(version_str),
            mount_route,
            binary_path: Some(binary_path_str),
            reason: Some(reason),
        };
    }

    LayerfsCapability {
        available: true,
        version: Some(version_str),
        mount_route,
        binary_path: Some(binary_path_str),
        reason: None,
    }
}

pub fn platform_mount_route() -> Option<&'static str> {
    if cfg!(target_os = "linux") {
        Some("fuse-user")
    } else if cfg!(target_os = "macos") {
        Some("nfs-loopback")
    } else {
        None
    }
}

/// Extract the first `MAJOR.MINOR.PATCH[-PRERELEASE]` token from `layerfs --version` output.
pub fn parse_layerfs_version(output: &str) -> Option<String> {
    for raw in output.split_whitespace() {
        let token = raw.trim_start_matches('v').trim_end_matches(|c: char| {
            c == ',' || c == ';' || c == ')' || c == ']'
        });
        let without_build = token.split('+').next().unwrap_or(token);
        if let Some((core, pre)) = without_build.split_once('-') {
            if parse_semver_tuple(core).is_some() && is_valid_prerelease(pre) {
                return Some(format!("{core}-{pre}"));
            }
        } else if parse_semver_tuple(without_build).is_some() {
            return Some(without_build.to_owned());
        }
    }
    None
}

fn parse_semver_parts(raw: &str) -> Option<((u64, u64, u64), bool)> {
    let without_build = raw.split('+').next().unwrap_or(raw);
    if let Some((core, pre)) = without_build.split_once('-') {
        if !is_valid_prerelease(pre) {
            return None;
        }
        Some((parse_semver_tuple(core)?, true))
    } else {
        Some((parse_semver_tuple(without_build)?, false))
    }
}

fn is_valid_prerelease(pre: &str) -> bool {
    !pre.is_empty()
        && pre.split('.').all(|ident| {
            !ident.is_empty()
                && ident
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn is_supported_layerfs_version(core: (u64, u64, u64), is_prerelease: bool) -> bool {
    core > MIN_LAYERFS_VERSION || (core == MIN_LAYERFS_VERSION && !is_prerelease)
}

fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn check_platform_mount_prerequisites() -> Result<(), String> {
    #[cfg(unix)]
    {
        if unsafe { libc::geteuid() } == 0 {
            return Err("LayerFS host mode refuses running as root".to_owned());
        }
    }

    #[cfg(target_os = "linux")]
    {
        let fuse_path = c"/dev/fuse";
        let fuse_ok =
            unsafe { libc::access(fuse_path.as_ptr(), libc::R_OK | libc::W_OK) } == 0;
        if !fuse_ok {
            return Err("/dev/fuse is missing or not readable/writable by this user".to_owned());
        }
        if resolve_executable("fusermount3").is_none() {
            return Err("fusermount3 was not found on PATH".to_owned());
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        if !Path::new("/sbin/mount_nfs").exists() {
            return Err("/sbin/mount_nfs is not available".to_owned());
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        Err(format!(
            "host platform '{}' does not support LayerFS host mounts",
            std::env::consts::OS
        ))
    }
}

#[cfg(unix)]
pub(crate) struct NonBlockingPipe {
    file: Option<std::fs::File>,
    pub(crate) buf: Vec<u8>,
    max_bytes: usize,
    done: bool,
}

#[cfg(unix)]
impl NonBlockingPipe {
    pub(crate) fn from_raw<R>(pipe: Option<R>, max_bytes: usize) -> Result<Self, String>
    where
        R: Into<std::os::unix::io::OwnedFd>,
    {
        use std::os::unix::io::AsRawFd as _;
        let Some(pipe) = pipe else {
            return Ok(Self {
                file: None,
                buf: Vec::new(),
                max_bytes,
                done: true,
            });
        };
        let file = std::fs::File::from(pipe.into());
        let fd = file.as_raw_fd();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("fcntl(F_GETFL) failed on pipe: {err}"));
        }
        if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("fcntl(F_SETFL, O_NONBLOCK) failed on pipe: {err}"));
        }
        Ok(Self {
            file: Some(file),
            buf: Vec::new(),
            max_bytes,
            done: false,
        })
    }

    pub(crate) fn raw_fd(&self) -> Option<std::os::unix::io::RawFd> {
        use std::os::unix::io::AsRawFd as _;
        self.file.as_ref().map(|f| f.as_raw_fd())
    }

    pub(crate) fn drain_ready(&mut self) {
        let Some(file) = self.file.as_mut() else {
            self.done = true;
            return;
        };
        let mut tmp = [0u8; 4096];
        loop {
            match file.read(&mut tmp) {
                Ok(0) => {
                    self.done = true;
                    self.file = None;
                    return;
                }
                Ok(n) => {
                    let remaining = self.max_bytes.saturating_sub(self.buf.len());
                    if remaining > 0 {
                        self.buf.extend_from_slice(&tmp[..n.min(remaining)]);
                    }
                    if self.buf.len() >= self.max_bytes {
                        self.done = true;
                        self.file = None;
                        return;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => return,
                Err(_) => {
                    self.done = true;
                    self.file = None;
                    return;
                }
            }
        }
    }
}

#[cfg(unix)]
pub(crate) struct CommandOutput {
    pub(crate) status: std::process::ExitStatus,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
}

#[cfg(unix)]
pub(crate) fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    max_bytes: usize,
    label: &str,
) -> Result<CommandOutput, String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to execute {label}: {err}"))?;

    let mut stdout = match NonBlockingPipe::from_raw(child.stdout.take(), max_bytes) {
        Ok(pipe) => pipe,
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("failed to configure stdout pipe for {label}: {err}"));
        }
    };
    let mut stderr = match NonBlockingPipe::from_raw(child.stderr.take(), max_bytes) {
        Ok(pipe) => pipe,
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("failed to configure stderr pipe for {label}: {err}"));
        }
    };
    let mut exit_status = None;
    let deadline = Instant::now() + timeout;

    loop {
        if exit_status.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => exit_status = Some(status),
                Ok(None) => {}
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("failed while waiting for {label}: {err}"));
                }
            }
        }

        stdout.drain_ready();
        stderr.drain_ready();

        if exit_status.is_some() && stdout.done && stderr.done {
            break;
        }

        let now = Instant::now();
        if now >= deadline {
            if exit_status.is_none() {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err(format!("{label} timed out after {}ms", timeout.as_millis()));
        }

        let remaining = deadline.duration_since(now);
        let wait_ms = if exit_status.is_some() {
            remaining.as_millis().clamp(1, i32::MAX as u128) as i32
        } else {
            remaining.as_millis().clamp(1, 15) as i32
        };

        let mut pollfds = Vec::with_capacity(2);
        if let Some(fd) = stdout.raw_fd() {
            pollfds.push(libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
        }
        if let Some(fd) = stderr.raw_fd() {
            pollfds.push(libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
        }

        if pollfds.is_empty() {
            std::thread::sleep(Duration::from_millis(wait_ms as u64));
        } else {
            let rc = unsafe {
                libc::poll(
                    pollfds.as_mut_ptr(),
                    pollfds.len() as libc::nfds_t,
                    wait_ms,
                )
            };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() != std::io::ErrorKind::Interrupted {
                    if exit_status.is_none() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                    return Err(format!("failed while polling {label}: {err}"));
                }
            }
        }
    }

    let status = exit_status.expect("loop exits only after child exits");
    Ok(CommandOutput {
        status,
        stdout: stdout.buf,
        stderr: stderr.buf,
    })
}

#[cfg(unix)]
fn run_version_with_timeout(binary: &Path, timeout: Duration) -> Result<String, String> {
    let mut cmd = Command::new(binary);
    cmd.arg("--version");
    let output = run_command_with_timeout(&mut cmd, timeout, 4096, "`layerfs --version`")?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let detail = if detail.is_empty() {
            format!("exit status {}", output.status)
        } else {
            detail
        };
        return Err(format!("`layerfs --version` failed: {detail}"));
    }
    let combined = if !output.stdout.is_empty() {
        String::from_utf8_lossy(&output.stdout).into_owned()
    } else {
        String::from_utf8_lossy(&output.stderr).into_owned()
    };
    Ok(combined)
}

#[cfg(not(unix))]
pub(crate) struct CommandOutput {
    pub(crate) status: std::process::ExitStatus,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
}

#[cfg(not(unix))]
pub(crate) fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    max_bytes: usize,
    label: &str,
) -> Result<CommandOutput, String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to execute {label}: {err}"))?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = Vec::new();
                let mut stderr = Vec::new();
                if let Some(mut out) = child.stdout.take() {
                    let _ = out.by_ref().take(max_bytes as u64).read_to_end(&mut stdout);
                }
                if let Some(mut err) = child.stderr.take() {
                    let _ = err.by_ref().take(max_bytes as u64).read_to_end(&mut stderr);
                }
                return Ok(CommandOutput {
                    status,
                    stdout,
                    stderr,
                });
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{label} timed out after {}ms", timeout.as_millis()));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("failed while waiting for {label}: {err}"));
            }
        }
    }
}

#[cfg(not(unix))]
fn run_version_with_timeout(binary: &Path, timeout: Duration) -> Result<String, String> {
    let mut cmd = Command::new(binary);
    cmd.arg("--version");
    let output = run_command_with_timeout(&mut cmd, timeout, 4096, "`layerfs --version`")?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let detail = if detail.is_empty() {
            format!("exit status {}", output.status)
        } else {
            detail
        };
        return Err(format!("`layerfs --version` failed: {detail}"));
    }
    let combined = if !output.stdout.is_empty() {
        String::from_utf8_lossy(&output.stdout).into_owned()
    } else {
        String::from_utf8_lossy(&output.stderr).into_owned()
    };
    Ok(combined)
}

fn truncate_for_reason(raw: &str) -> String {
    let single = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = single.chars();
    let snippet: String = chars.by_ref().take(120).collect();
    if chars.next().is_some() {
        format!("{snippet}...")
    } else {
        snippet
    }
}

fn resolve_executable(bin: &str) -> Option<PathBuf> {
    let candidate = Path::new(bin);
    if bin.contains(std::path::MAIN_SEPARATOR) || bin.contains('/') {
        return is_executable_file(candidate).then(|| candidate.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let full = dir.join(bin);
        if is_executable_file(&full) {
            return Some(full);
        }
    }
    None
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

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn write_fake_layerfs(dir: &Path, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt as _;
        let bin = dir.join("layerfs");
        std::fs::write(&bin, script).expect("write fake layerfs");
        let mut perms = std::fs::metadata(&bin).expect("stat").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&bin, perms).expect("chmod");
        bin
    }

    #[test]
    fn parses_semver_variants() {
        assert_eq!(parse_layerfs_version("layerfs 2.0.2\n").as_deref(), Some("2.0.2"));
        assert_eq!(parse_layerfs_version("v2.3.4 (abc123)").as_deref(), Some("2.3.4"));
        assert_eq!(
            parse_layerfs_version("layerfs 2.0.2-rc.1").as_deref(),
            Some("2.0.2-rc.1")
        );
        assert_eq!(
            parse_layerfs_version("layerfs 2.0.2+build.42").as_deref(),
            Some("2.0.2")
        );
        assert_eq!(parse_layerfs_version("layerfs 2.0.2-"), None);
        assert_eq!(parse_layerfs_version("no version here"), None);
    }

    #[test]
    fn validates_prerelease_semver_threshold() {
        assert!(!is_supported_layerfs_version((2, 0, 1), false));
        assert!(!is_supported_layerfs_version((2, 0, 2), true));
        assert!(is_supported_layerfs_version((2, 0, 2), false));
        assert!(is_supported_layerfs_version((2, 0, 3), true));
        assert!(is_supported_layerfs_version((2, 1, 0), false));
    }

    #[test]
    fn truncates_utf8_reason_without_panicking() {
        let input = "中文诊断信息".repeat(40);
        let out = truncate_for_reason(&input);
        assert!(out.ends_with("..."));
        assert_eq!(out.chars().count(), 123);
        let short = "短信息";
        assert_eq!(truncate_for_reason(short), short);
    }

    #[test]
    fn reports_missing_override_binary() {
        let cap = probe_layerfs_capability(Some("/nonexistent/path/to/layerfs"));
        assert!(!cap.available);
        assert!(cap.version.is_none());
        assert!(cap.reason.as_deref().unwrap_or("").contains("not found"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_old_layerfs_version() {
        let dir = std::env::temp_dir().join(format!("cgear-lfs-probe-old-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let bin = write_fake_layerfs(&dir, "#!/bin/sh\necho 'layerfs 2.0.1'\n");

        let cap = probe_layerfs_capability(Some(bin.to_str().unwrap()));
        let _ = std::fs::remove_dir_all(&dir);

        assert!(!cap.available);
        assert_eq!(cap.version.as_deref(), Some("2.0.1"));
        assert!(cap.reason.as_deref().unwrap_or("").contains("2.0.2"));
    }

    #[cfg(unix)]
    #[test]
    fn probes_supported_version_and_checks_platform_route() {
        let dir = std::env::temp_dir().join(format!("cgear-lfs-probe-ok-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let bin = write_fake_layerfs(&dir, "#!/bin/sh\necho 'layerfs 2.0.2'\n");

        let cap = probe_layerfs_capability(Some(bin.to_str().unwrap()));
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(cap.version.as_deref(), Some("2.0.2"));
        assert_eq!(cap.mount_route.as_deref(), platform_mount_route());
        // On hosts with full prerequisites it's available; otherwise reason explains the missing OS prereq.
        if cap.available {
            assert!(cap.reason.is_none());
        } else {
            assert!(cap.reason.is_some());
        }
    }

    #[cfg(unix)]
    #[test]
    fn handles_failing_layerfs_binary() {
        let dir = std::env::temp_dir().join(format!("cgear-lfs-probe-err-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let bin = write_fake_layerfs(&dir, "#!/bin/sh\necho 'boom' >&2\nexit 2\n");

        let cap = probe_layerfs_capability(Some(bin.to_str().unwrap()));
        let _ = std::fs::remove_dir_all(&dir);

        assert!(!cap.available);
        assert!(cap.reason.as_deref().unwrap_or("").contains("boom"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_prerelease_at_minimum_layerfs_version() {
        let dir = std::env::temp_dir().join(format!("cgear-lfs-probe-pre-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let bin = write_fake_layerfs(&dir, "#!/bin/sh\necho 'layerfs 2.0.2-rc.1'\n");

        let cap = probe_layerfs_capability(Some(bin.to_str().unwrap()));
        let _ = std::fs::remove_dir_all(&dir);

        assert!(!cap.available);
        assert_eq!(cap.version.as_deref(), Some("2.0.2-rc.1"));
        assert!(cap.reason.as_deref().unwrap_or("").contains("2.0.2"));
    }

    #[cfg(unix)]
    #[test]
    fn times_out_when_descendant_holds_stdout_open() {
        let dir =
            std::env::temp_dir().join(format!("cgear-lfs-probe-hang-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let pid_file = dir.join("sleep.pid");
        let script = format!(
            "#!/bin/sh\necho 'layerfs 2.0.2'\nsleep 10 &\necho $! > '{}'\nexit 0\n",
            pid_file.display()
        );
        let bin = write_fake_layerfs(&dir, &script);

        let start = Instant::now();
        let cap = probe_layerfs_capability(Some(bin.to_str().unwrap()));
        let elapsed = start.elapsed();

        if let Ok(pid_raw) = std::fs::read_to_string(&pid_file)
            && let Ok(pid) = pid_raw.trim().parse::<libc::pid_t>()
        {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);

        assert!(!cap.available);
        assert!(
            cap.reason.as_deref().unwrap_or("").contains("timed out"),
            "expected timeout reason, got {:?}",
            cap.reason
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "expected probe to time out within ~2s, took {elapsed:?}"
        );
    }
}
