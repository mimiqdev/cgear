use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use cgear_contracts::provider::ProviderStatus;
use tokio::process::Command;

use crate::binary::{has_path_separator, resolve_pi_binary_async};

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
    let resolved_path = if has_path_separator(binary_path) {
        PathBuf::from(binary_path)
    } else {
        match resolve_pi_binary_async(binary_path, env).await {
            Ok(resolved) => resolved.path,
            Err(err) => {
                return ProviderStatus::Unavailable {
                    reason: err.to_string(),
                };
            }
        }
    };

    let mut cmd = Command::new(&resolved_path);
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
                reason: if has_path_separator(binary_path) {
                    format!("could not locate Pi ('{binary_path}'): {err}. Checked: {binary_path}")
                } else {
                    format!(
                        "could not locate Pi ('{binary_path}'): {err}. Resolved path: {}",
                        resolved_path.display()
                    )
                },
            };
        }
        Ok(Err(err)) => {
            return ProviderStatus::Error {
                message: format!(
                    "Failed to execute Pi CLI (`{}`): {err}",
                    resolved_path.display()
                ),
            };
        }
        Err(_) => {
            return ProviderStatus::Error {
                message: format!(
                    "Pi CLI (`{}`) timed out after {}ms while running `--version`.",
                    resolved_path.display(),
                    timeout.as_millis()
                ),
            };
        }
    };

    if !output.status.success() {
        return ProviderStatus::Error {
            message: format!(
                "Pi CLI (`{} --version`) exited with status {}.",
                resolved_path.display(),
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
