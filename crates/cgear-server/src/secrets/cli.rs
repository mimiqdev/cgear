use super::*;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[async_trait]
pub(super) trait Runner: Send + Sync {
    async fn run(&self, program: &str, args: &[&str], stdin: Option<&str>) -> Result<Secret>;
}

pub(super) struct Process;

#[async_trait]
impl Runner for Process {
    async fn run(&self, program: &str, args: &[&str], stdin: Option<&str>) -> Result<Secret> {
        // Neither stderr nor errors from parsing manager output are safe diagnostics.
        let run = async {
            let mut child = Command::new(program)
                .args(args)
                .env_remove(launch::LAUNCH_ENV)
                .env_remove("CGEAR_MCP_BEARER_TOKEN")
                .stdin(if stdin.is_some() {
                    Stdio::piped()
                } else {
                    Stdio::null()
                })
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| SecretError::Unavailable)?;
            if let Some(input) = stdin {
                child
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(input.as_bytes())
                    .await
                    .map_err(|_| SecretError::Unavailable)?;
            }
            let output = child
                .wait_with_output()
                .await
                .map_err(|_| SecretError::Unavailable)?;
            let bytes = Zeroizing::new(output.stdout);
            if !output.status.success() {
                return Err(SecretError::Unavailable);
            }
            let text = std::str::from_utf8(&bytes).map_err(|_| SecretError::InvalidValue)?;
            Ok(Zeroizing::new(text.to_owned()))
        };
        tokio::time::timeout(Duration::from_secs(8), run)
            .await
            .map_err(|_| SecretError::Unavailable)?
    }
}

pub(super) fn availability(ok: bool) -> SecretProviderHealth {
    if ok {
        SecretProviderHealth::Available
    } else {
        SecretProviderHealth::Unavailable
    }
}
