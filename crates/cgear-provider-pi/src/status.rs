use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::process::Stdio;
use std::time::Duration;

use cgear_contracts::provider::ProviderStatus;
use tokio::process::Command;

pub const DEFAULT_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Passively checks whether the configured Pi CLI responds to `--version`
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
                reason: format!("Pi CLI (`{binary_path}`) is not installed or not on PATH."),
            };
        }
        Ok(Err(err)) => {
            return ProviderStatus::Error {
                message: format!("Failed to execute Pi CLI (`{binary_path}`): {err}"),
            };
        }
        Err(_) => {
            return ProviderStatus::Error {
                message: format!(
                    "Pi CLI (`{binary_path}`) timed out after {}ms while running `--version`.",
                    timeout.as_millis()
                ),
            };
        }
    };

    if !output.status.success() {
        return ProviderStatus::Error {
            message: format!(
                "Pi CLI (`{binary_path} --version`) exited with status {}.",
                output.status
            ),
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    match parse_version_output(&stdout, &stderr) {
        Some(_) => ProviderStatus::Ready,
        None => ProviderStatus::Error {
            message: "Could not determine Pi version from `--version` output.".to_owned(),
        },
    }
}

/// Extracts the first non-empty version token/line from `pi --version` output.
pub fn parse_version_output(stdout: &str, stderr: &str) -> Option<String> {
    let first_line = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(first_line.to_owned())
}
