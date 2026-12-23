use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::process::Stdio;
use std::time::Duration;

use cgear_contracts::provider::ProviderStatus;
use tokio::process::Command;

pub const DEFAULT_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Passively checks whether the configured Codex CLI responds to `--version`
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
                reason: format!("Codex CLI (`{binary_path}`) is not installed or not on PATH."),
            };
        }
        Ok(Err(err)) => {
            return ProviderStatus::Error {
                message: format!("Failed to execute Codex CLI (`{binary_path}`): {err}"),
            };
        }
        Err(_) => {
            return ProviderStatus::Error {
                message: format!(
                    "Codex CLI (`{binary_path}`) timed out after {}ms while running `--version`.",
                    timeout.as_millis()
                ),
            };
        }
    };

    if !output.status.success() {
        return ProviderStatus::Error {
            message: format!(
                "Codex CLI (`{binary_path} --version`) exited with status {}.",
                output.status
            ),
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    match parse_version_output(&stdout, &stderr) {
        Some(_) => ProviderStatus::Ready,
        None => ProviderStatus::Error {
            message: "Could not determine Codex version from `--version` output.".to_owned(),
        },
    }
}

/// Extracts the version string from `codex --version` output.
///
/// Accepts `codex-cli 0.179.0`, `codex-cli 0.160.0-alpha.1`, or bare `0.1.4161006`.
pub fn parse_version_output(stdout: &str, stderr: &str) -> Option<String> {
    let text = if !stdout.trim().is_empty() {
        stdout
    } else {
        stderr
    };
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.contains('\n') {
        return None;
    }

    let candidate = trimmed
        .strip_prefix("codex-cli")
        .map(str::trim_start)
        .unwrap_or(trimmed);
    let candidate = candidate.strip_prefix('v').unwrap_or(candidate);
    if is_semver_like(candidate) {
        Some(candidate.to_owned())
    } else {
        None
    }
}

fn is_semver_like(value: &str) -> bool {
    let (core, pre) = match value.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (value, None),
    };
    let mut parts = core.split('.');
    let Some(major) = parts.next() else {
        return false;
    };
    let Some(minor) = parts.next() else {
        return false;
    };
    let Some(patch) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    if ![major, minor, patch]
        .iter()
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    match pre {
        None => true,
        Some(pre) => {
            !pre.is_empty()
                && pre
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        }
    }
}
