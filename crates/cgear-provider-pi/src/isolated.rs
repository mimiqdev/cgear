use std::{io, path::PathBuf, process::Stdio};

use cgear_contracts::SessionId;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::{PiAdapterConfig, resolve_pi_binary_async};

struct EmptyDir(PathBuf);
impl Drop for EmptyDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) async fn generate(
    config: &PiAdapterConfig,
    model: &str,
    instructions: &str,
    data: &str,
) -> io::Result<String> {
    let binary = resolve_pi_binary_async(&config.binary_path, &config.env)
        .await
        .map_err(io::Error::other)?;
    let path = std::env::temp_dir().join(format!("cgear-isolated-{}", SessionId::generate()));
    std::fs::create_dir(&path)?;
    let dir = EmptyDir(path);
    // Deliberately exclude extra_args, session files and the normal C-Gear extension.
    let mut child = Command::new(binary.path)
        .current_dir(&dir.0)
        .envs(&config.env)
        .args([
            "--print",
            "--offline",
            "--no-session",
            "--no-tools",
            "--no-mcp",
            "--no-extensions",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--no-approve",
            "--model",
            model,
            "--system-prompt",
            instructions,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut output = String::new();
    const LIMIT: u64 = 128 * 1024;
    tokio::try_join!(
        async move { stdin.write_all(data.as_bytes()).await },
        async { stdout.take(LIMIT + 1).read_to_string(&mut output).await }
    )?;
    if output.len() > LIMIT as usize || !child.wait().await?.success() {
        return Err(io::Error::other(
            "Pi isolated completion failed or exceeded output budget",
        ));
    }
    Ok(output)
}
