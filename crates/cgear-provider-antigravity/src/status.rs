use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::process::Stdio;
use std::time::Duration;

use cgear_contracts::provider::ProviderStatus;
use tokio::process::Command;

pub const DEFAULT_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// `agy acp` 1.5.1 offers every model to every ACP client; older runtimes allowlist editors.
pub const OPEN_MODEL_ACCESS_RELEASE: (u64, u64, u64) = (1, 5, 1);

/// Passively checks whether the configured `agy` CLI responds to `--version`
/// without opening a session or triggering interactive login.
pub async fn probe_status(binary_path: &str, env: &BTreeMap<String, String>) -> ProviderStatus {
    probe_status_with_timeout(binary_path, env, DEFAULT_VERSION_PROBE_TIMEOUT).await
}

pub async fn probe_status_with_timeout(
    binary_path: &str,
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> ProviderStatus {
    let mut cmd = Command::new(binary_path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if !env.is_empty() {
        cmd.envs(env);
    }

    let output = match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) if err.kind() == ErrorKind::NotFound => {
            return ProviderStatus::Unavailable {
                reason: format!(
                    "Antigravity CLI (`{binary_path}`) is not installed or not on PATH."
                ),
            };
        }
        Ok(Err(err)) => {
            return ProviderStatus::Error {
                message: format!("Failed to execute Antigravity CLI (`{binary_path}`): {err}"),
            };
        }
        Err(_) => {
            return ProviderStatus::Error {
                message: format!(
                    "Antigravity CLI (`{binary_path}`) timed out after {}ms while running `--version`.",
                    timeout.as_millis()
                ),
            };
        }
    };

    if !output.status.success() {
        return ProviderStatus::Error {
            message: format!(
                "Antigravity CLI (`{binary_path} --version`) exited with status {}.",
                output.status
            ),
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    match parse_version_output(&stdout, &stderr) {
        Some(_) => ProviderStatus::Ready,
        None => ProviderStatus::Error {
            message: "Could not determine Antigravity version from `--version` output.".to_owned(),
        },
    }
}

/// Extracts the first non-empty version line from `agy --version` output.
pub fn parse_version_output(stdout: &str, stderr: &str) -> Option<String> {
    let first_line = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(first_line.to_owned())
}

/// Parses semver triples matching T3 Code's `parseAntigravityVersion` (`v?` / `agy_acp_server_?`).
pub fn parse_antigravity_version(version: &str) -> Option<(u64, u64, u64)> {
    let trimmed = version.trim();
    let rest = trimmed
        .strip_prefix("agy_acp_server_")
        .or_else(|| trimmed.strip_prefix('v'))
        .unwrap_or(trimmed);
    let mut parts = rest.split(|c: char| !c.is_ascii_digit());
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn antigravity_serves_t3_code(version: &str) -> bool {
    match parse_antigravity_version(version) {
        Some(parsed) => parsed >= OPEN_MODEL_ACCESS_RELEASE,
        None => true,
    }
}
