//! Scoped one-time secret injection helpers for commands and `SUDO_ASKPASS`.
//!
//! Secrets are read from either an ephemeral owner-only (`0600`) file or a single-use
//! opaque `secretRef`, injected strictly for a single command invocation (via stdin,
//! one env var, or a short-lived `0700` `SUDO_ASKPASS` helper reading a `0600` file),
//! redacted from captured stdout/stderr, and zero-overwritten + removed on completion
//! or drop.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use zeroize::Zeroizing;

use crate::secret_requests::{DEFAULT_SECRET_TTL_SECONDS, SecretRefError, SecretRequestManager};

/// Source of a secret value for a single command invocation.
#[derive(Debug, Clone)]
pub enum SecretSource {
    /// Path to an owner-only secret file (e.g. from `request_secret` `delivery: "file"`).
    /// When `consume_file` is true, the file is zero-overwritten and deleted after use.
    File { path: PathBuf, consume_file: bool },
    /// Opaque one-use handle from `request_secret` `delivery: "secret_ref"`.
    SecretRef(String),
}

/// How the resolved secret is passed into the target command.
#[derive(Debug, Clone)]
pub enum SecretInjectionMode {
    /// Feed the secret (plus optional trailing newline) to child stdin.
    Stdin { append_newline: bool },
    /// Pass the secret via a single environment variable scoped to the child process.
    EnvVar(String),
    /// Expose a short-lived `0700` `SUDO_ASKPASS` script reading a `0600` companion file.
    /// Does NOT touch `GIT_ASKPASS` or `SSH_ASKPASS`.
    SudoAskpass,
}

#[derive(Debug, Clone)]
pub struct SecretCommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug)]
pub enum SecretExecError {
    InvalidEnvName(String),
    Ref(SecretRefError),
    Io(std::io::Error),
    Utf8,
}

impl std::fmt::Display for SecretExecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidEnvName(name) => write!(f, "Invalid environment variable name `{name}`."),
            Self::Ref(err) => write!(f, "{err}"),
            Self::Io(err) => write!(f, "Secret command I/O error: {err}"),
            Self::Utf8 => f.write_str("Secret file is not valid UTF-8."),
        }
    }
}

impl std::error::Error for SecretExecError {}

impl From<SecretRefError> for SecretExecError {
    fn from(value: SecretRefError) -> Self {
        Self::Ref(value)
    }
}

impl From<std::io::Error> for SecretExecError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

/// RAII wrapper holding an ephemeral `0600` secret file and a `0700` POSIX askpass
/// helper script that reads it without embedding the secret in the script or process args.
/// Both files are zero-overwritten and deleted on drop (or explicit [`Self::cleanup`]).
pub struct EphemeralAskpass {
    manager: SecretRequestManager,
    secret_path: PathBuf,
    script_path: PathBuf,
    cleaned: bool,
}

impl EphemeralAskpass {
    pub fn new(
        manager: SecretRequestManager,
        secret: &str,
        ttl_seconds: u64,
    ) -> std::io::Result<Self> {
        let (secret_path, _expires_at) = manager.write_ephemeral_file(secret, ttl_seconds)?;
        let script = build_posix_askpass_script(&secret_path);
        let script_path = match manager.write_private_script(&script) {
            Ok(p) => p,
            Err(err) => {
                manager.remove_ephemeral_file(&secret_path);
                return Err(err);
            }
        };
        Ok(Self {
            manager,
            secret_path,
            script_path,
            cleaned: false,
        })
    }

    pub fn script_path(&self) -> &Path {
        &self.script_path
    }

    pub fn secret_path(&self) -> &Path {
        &self.secret_path
    }

    /// Scopes `SUDO_ASKPASS` exclusively for `command` (leaves git/ssh askpass untouched).
    pub fn configure_sudo(&self, command: &mut Command) {
        command.env("SUDO_ASKPASS", &self.script_path);
    }

    pub fn cleanup(mut self) {
        self.cleanup_inner();
    }

    fn cleanup_inner(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        self.manager.remove_ephemeral_file(&self.script_path);
        self.manager.remove_ephemeral_file(&self.secret_path);
    }
}

impl Drop for EphemeralAskpass {
    fn drop(&mut self) {
        self.cleanup_inner();
    }
}

fn posix_single_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn build_posix_askpass_script(secret_path: &Path) -> String {
    let quoted = posix_single_quote(&secret_path.to_string_lossy());
    format!("#!/bin/sh\nexec /bin/cat {quoted}\n")
}

fn is_valid_env_var_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn redact_output(raw: &[u8], secret: &str) -> String {
    let text = String::from_utf8_lossy(raw).to_string();
    if secret.is_empty() {
        return text;
    }
    let trimmed = secret.trim_end_matches(['\r', '\n']);
    let mut out = text.replace(secret, "[REDACTED]");
    if !trimmed.is_empty() && trimmed != secret {
        out = out.replace(trimmed, "[REDACTED]");
    }
    out
}

struct ConsumedFileGuard {
    manager: SecretRequestManager,
    path: PathBuf,
}

impl Drop for ConsumedFileGuard {
    fn drop(&mut self) {
        self.manager.remove_ephemeral_file(&self.path);
    }
}

/// Resolves a [`SecretSource`], runs `command` once with the selected injection mode,
/// redacts accidental secret occurrences from stdout/stderr, and cleans up ephemeral files.
pub async fn run_command_with_secret(
    manager: &SecretRequestManager,
    source: SecretSource,
    mode: SecretInjectionMode,
    mut command: Command,
) -> Result<SecretCommandOutput, SecretExecError> {
    let _consumed_file_guard = match &source {
        SecretSource::File {
            path,
            consume_file: true,
        } => Some(ConsumedFileGuard {
            manager: manager.clone(),
            path: path.clone(),
        }),
        _ => None,
    };

    let secret = match source {
        SecretSource::SecretRef(ref_id) => manager.consume_secret_ref(&ref_id)?,
        SecretSource::File { path, .. } => {
            let bytes = Zeroizing::new(tokio::fs::read(&path).await?);
            let text = String::from_utf8(bytes.to_vec()).map_err(|_| SecretExecError::Utf8)?;
            Zeroizing::new(text)
        }
    };

    let _askpass_guard = match &mode {
        SecretInjectionMode::SudoAskpass => {
            let guard = EphemeralAskpass::new(
                manager.clone(),
                secret.as_str(),
                DEFAULT_SECRET_TTL_SECONDS,
            )?;
            guard.configure_sudo(&mut command);
            Some(guard)
        }
        SecretInjectionMode::EnvVar(env_name) => {
            if !is_valid_env_var_name(env_name) {
                return Err(SecretExecError::InvalidEnvName(env_name.clone()));
            }
            command.env(env_name, secret.as_str());
            None
        }
        SecretInjectionMode::Stdin { .. } => {
            command.stdin(Stdio::piped());
            None
        }
    };

    command
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let (status, stdout_bytes, stderr_bytes) = {
        let mut child = command.spawn()?;
        let stdin_opt = child.stdin.take();
        let mut stdout_opt = child.stdout.take();
        let mut stderr_opt = child.stderr.take();

        let write_stdin = async {
            if let SecretInjectionMode::Stdin { append_newline } = &mode
                && let Some(mut stdin) = stdin_opt
            {
                stdin.write_all(secret.as_bytes()).await?;
                if *append_newline && !secret.ends_with('\n') {
                    stdin.write_all(b"\n").await?;
                }
                stdin.shutdown().await?;
                drop(stdin);
            }
            Ok::<(), std::io::Error>(())
        };
        let read_stdout = async {
            let mut buf = Vec::new();
            if let Some(mut out) = stdout_opt.take() {
                tokio::io::AsyncReadExt::read_to_end(&mut out, &mut buf).await?;
            }
            Ok::<Vec<u8>, std::io::Error>(buf)
        };
        let read_stderr = async {
            let mut buf = Vec::new();
            if let Some(mut err) = stderr_opt.take() {
                tokio::io::AsyncReadExt::read_to_end(&mut err, &mut buf).await?;
            }
            Ok::<Vec<u8>, std::io::Error>(buf)
        };
        let (stdin_res, stdout_res, stderr_res) =
            tokio::join!(write_stdin, read_stdout, read_stderr);
        let stdout_bytes = stdout_res?;
        let stderr_bytes = stderr_res?;
        if let Err(err) = stdin_res
            && err.kind() != std::io::ErrorKind::BrokenPipe
        {
            return Err(err.into());
        }
        let status = child.wait().await?;
        (status, stdout_bytes, stderr_bytes)
    };

    Ok(SecretCommandOutput {
        exit_code: status.code(),
        stdout: redact_output(&stdout_bytes, secret.as_str()),
        stderr: redact_output(&stderr_bytes, secret.as_str()),
    })
}
