use std::{io, path::PathBuf, process::Stdio};

use cgear_contracts::SessionId;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::{PiAdapterConfig, mcp_extension::SESSION_ENV_KEYS, resolve_pi_binary_async};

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
        // Keep the configured provider environment (including the secret launcher),
        // but never inherit host wiring or accept a session overlay.
        .env_clear()
        .envs(std::env::vars_os().filter(|(key, _)| !key.to_string_lossy().starts_with("CGEAR_")))
        .envs(
            config
                .env
                .iter()
                .filter(|(key, _)| !SESSION_ENV_KEYS.iter().any(|k| key.eq_ignore_ascii_case(k))),
        )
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use cgear_contracts::ProviderInstanceId;
    use std::{fs, os::unix::fs::PermissionsExt};

    #[tokio::test]
    async fn isolated_pi_strips_inherited_and_configured_session_variables() {
        // Give only the test subprocess synthetic host credentials. Never mutate
        // the shared environment of the test runner.
        if std::env::var_os("CGEAR_TEST_ISOLATED_HOST").is_none() {
            let status = Command::new(std::env::current_exe().unwrap())
                .arg("--exact")
                .arg("isolated::tests::isolated_pi_strips_inherited_and_configured_session_variables")
                .env("CGEAR_TEST_ISOLATED_HOST", "1")
                .env("CGEAR_MCP_BEARER_TOKEN", "fake-token")
                .env("CGEAR_EXTRA_MCP_SERVERS", "fake-servers")
                .status().await.unwrap();
            assert!(status.success());
            return;
        }
        let path = std::env::temp_dir().join(format!("pi-env-{}", SessionId::generate()));
        fs::write(
            &path,
            r#"#!/bin/sh
cat >/dev/null
if env | grep -q '^CGEAR_'; then exit 1; fi
printf %s "$PI_TEST_PROVIDER"
"#,
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        let config = PiAdapterConfig::new(ProviderInstanceId::new("pi"))
            .with_binary_path(path.to_string_lossy())
            .with_env(
                [
                    ("CGEAR_MCP_URL".into(), "fake-url".into()),
                    ("CGEAR_DEVELOPER_INSTRUCTIONS".into(), "private".into()),
                    ("PI_TEST_PROVIDER".into(), "configured".into()),
                ]
                .into(),
            );
        let output = generate(&config, "test", "test", "{}").await;
        fs::remove_file(path).unwrap();
        assert_eq!(output.unwrap(), "configured");
    }
}
