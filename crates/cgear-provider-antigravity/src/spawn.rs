//! Antigravity (`agy acp`) process spawn and profile-isolation options.

use std::collections::BTreeMap;
use std::path::PathBuf;

use cgear_acp_rpc::{AcpRpcSpawnOptions, MAX_ACP_RECORD_BYTES};

/// Environment variables stripped when isolating an Antigravity profile directory.
/// Matches `removedEnvironmentKeys` in T3 Code's `antigravityAuthSupport.ts`.
const REMOVED_ENV_KEYS: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "BROWSER",
    "PYTHONUNBUFFERED",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
];

/// Builds `agy acp` spawn options matching T3 Code's `buildAntigravityAcpSpawnInput`.
pub fn build_antigravity_acp_spawn_options(
    binary_path: impl Into<String>,
    gemini_dir: Option<&PathBuf>,
    log_file: Option<&PathBuf>,
    extra_args: &[String],
    cwd: Option<PathBuf>,
    env_overrides: &BTreeMap<String, String>,
) -> AcpRpcSpawnOptions {
    let mut args = vec!["acp".to_owned()];
    if let Some(dir) = gemini_dir {
        args.push("--gemini-dir".to_owned());
        args.push(dir.to_string_lossy().into_owned());
        args.push("--app-data-dir".to_owned());
        args.push("antigravity-acp".to_owned());
    }
    if let Some(log) = log_file {
        args.push("--log-file".to_owned());
        args.push(log.to_string_lossy().into_owned());
    }
    args.extend(extra_args.iter().cloned());

    let mut env_remove = Vec::new();
    let mut env = BTreeMap::new();

    if let Some(dir) = gemini_dir {
        env_remove.extend(REMOVED_ENV_KEYS.iter().map(|k| (*k).to_owned()));
        env.insert("GEMINI_HOME".to_owned(), dir.to_string_lossy().into_owned());
        env.insert("AGY_ACP_FORCE_FILE_STORAGE".to_owned(), "1".to_owned());
        env.insert("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_owned(), "1".to_owned());
        if !env_overrides.contains_key("SSH_CONNECTION")
            && std::env::var_os("SSH_CONNECTION").is_none()
        {
            env.insert(
                "SSH_CONNECTION".to_owned(),
                "127.0.0.1 0 127.0.0.1 0".to_owned(),
            );
        }
    }

    env.insert("AGY_CLI_DISABLE_AUTO_UPDATE".to_owned(), "true".to_owned());
    env.insert("PYTHONUNBUFFERED".to_owned(), "1".to_owned());

    if std::env::var_os("SSL_CERT_FILE").is_none()
        && std::env::var_os("SSL_CERT_DIR").is_none()
        && !env_overrides.contains_key("SSL_CERT_FILE")
        && !env_overrides.contains_key("SSL_CERT_DIR")
        && let Some(ca_bundle) = resolve_linux_ca_bundle()
    {
        env.insert("SSL_CERT_FILE".to_owned(), ca_bundle);
    }

    for (key, value) in env_overrides {
        env.insert(key.clone(), value.clone());
    }

    AcpRpcSpawnOptions {
        command: binary_path.into(),
        args,
        cwd,
        env,
        env_remove,
        max_line_bytes: MAX_ACP_RECORD_BYTES,
    }
}

fn resolve_linux_ca_bundle() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let nix = std::env::var("NIX_SSL_CERT_FILE").ok();
    let candidates = [
        nix.as_deref(),
        Some("/etc/ssl/certs/ca-bundle.crt"),
        Some("/etc/ssl/certs/ca-certificates.crt"),
        Some("/etc/pki/tls/certs/ca-bundle.crt"),
        Some("/etc/ssl/cert.pem"),
    ];
    for candidate in candidates.into_iter().flatten() {
        let path = std::path::Path::new(candidate);
        if path.is_absolute() && path.exists() {
            return Some(candidate.to_owned());
        }
    }
    None
}
