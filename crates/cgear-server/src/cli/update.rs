//! CLI handler for `cgear update`.

use std::path::Path;

use serde::Serialize;

use cgear_server::updater::{
    UpdateChannel, UpdaterConfig, can_restart_systemd_service, check_for_update_blocking,
    perform_update_blocking, restart_systemd_service,
};

use super::{CliOutcome, EXIT_ERROR, EXIT_OK};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCheckJson {
    ok: bool,
    channel: UpdateChannel,
    current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_commit_sha: Option<String>,
    latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    latest_commit_sha: Option<String>,
    update_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    release_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    published_at: Option<String>,
    can_self_restart: bool,
    target: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateApplyJson {
    ok: bool,
    channel: UpdateChannel,
    previous_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_commit_sha: Option<String>,
    target_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_commit_sha: Option<String>,
    updated: bool,
    web_updated: bool,
    restarted: bool,
    can_self_restart: bool,
    target: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateErrorJson {
    ok: bool,
    status: &'static str,
    exit_code: i32,
    error: String,
}

fn emit_error(json: bool, err: anyhow::Error) -> CliOutcome {
    let message = format!("{err:#}");
    if json {
        let payload = UpdateErrorJson {
            ok: false,
            status: "error",
            exit_code: EXIT_ERROR,
            error: message,
        };
        if let Ok(rendered) = serde_json::to_string_pretty(&payload) {
            println!("{rendered}");
        }
        return CliOutcome::silent(EXIT_ERROR);
    }
    CliOutcome::error(message)
}

fn format_version_with_sha(version: &str, sha: Option<&str>, channel: UpdateChannel) -> String {
    if channel == UpdateChannel::Nightly
        && let Some(commit) = sha
    {
        return format!("v{version} ({commit})");
    }
    format!("v{version}")
}

pub fn run_update(
    data_dir: &Path,
    channel: UpdateChannel,
    version: Option<&str>,
    check_only: bool,
    restart: bool,
    json: bool,
) -> CliOutcome {
    let config = match UpdaterConfig::from_runtime(channel, Some(data_dir), None) {
        Ok(cfg) => cfg,
        Err(err) => return emit_error(json, err),
    };

    if check_only {
        let res = match check_for_update_blocking(&config, version) {
            Ok(res) => res,
            Err(err) => return emit_error(json, err),
        };
        let restart_service_ok = can_restart_systemd_service();
        if json {
            let payload = UpdateCheckJson {
                ok: true,
                channel: res.channel,
                current_version: res.current_version,
                current_commit_sha: res.current_commit_sha,
                latest_version: res.latest_version,
                latest_commit_sha: res.latest_commit_sha,
                update_available: res.update_available,
                release_url: res.release_url,
                published_at: res.published_at,
                can_self_restart: restart_service_ok,
                target: res.target,
            };
            match serde_json::to_string_pretty(&payload) {
                Ok(rendered) => {
                    println!("{rendered}");
                    return CliOutcome::silent(EXIT_OK);
                }
                Err(err) => return emit_error(json, err.into()),
            }
        }
        let current_label = format_version_with_sha(
            &res.current_version,
            res.current_commit_sha.as_deref(),
            res.channel,
        );
        let latest_label = res
            .latest_version
            .as_deref()
            .map(|ver| format_version_with_sha(ver, res.latest_commit_sha.as_deref(), res.channel))
            .unwrap_or_else(|| "unknown".to_owned());
        if res.update_available {
            println!(
                "Update available [{}]: {} -> {} ({})",
                res.channel.as_str(),
                current_label,
                latest_label,
                res.target
            );
        } else {
            println!(
                "cgear is up to date [{}] ({}, latest {}, {})",
                res.channel.as_str(),
                current_label,
                latest_label,
                res.target
            );
        }
        return CliOutcome::ok();
    }

    let res = match perform_update_blocking(&config, version) {
        Ok(res) => res,
        Err(err) => return emit_error(json, err),
    };

    let restart_service_ok = can_restart_systemd_service();
    let mut restarted = false;
    if restart && res.updated {
        if restart_service_ok {
            if let Err(err) = restart_systemd_service() {
                return emit_error(json, err);
            }
            restarted = true;
        } else if !json {
            eprintln!("note: no active systemd user cgear.service detected; skipping restart");
        }
    }

    if json {
        let payload = UpdateApplyJson {
            ok: true,
            channel: res.channel,
            previous_version: res.previous_version,
            previous_commit_sha: res.previous_commit_sha,
            target_version: res.target_version,
            target_commit_sha: res.target_commit_sha,
            updated: res.updated,
            web_updated: res.web_updated,
            restarted,
            can_self_restart: restart_service_ok,
            target: config.target,
        };
        match serde_json::to_string_pretty(&payload) {
            Ok(rendered) => {
                println!("{rendered}");
                return CliOutcome::silent(EXIT_OK);
            }
            Err(err) => return emit_error(json, err.into()),
        }
    }

    let prev_label = format_version_with_sha(
        &res.previous_version,
        res.previous_commit_sha.as_deref(),
        res.channel,
    );
    let target_label = format_version_with_sha(
        &res.target_version,
        res.target_commit_sha.as_deref(),
        res.channel,
    );
    if !res.updated {
        println!(
            "cgear is already up to date [{}] ({prev_label}).",
            res.channel.as_str()
        );
    } else {
        println!(
            "Updated cgear [{}]: {prev_label} -> {target_label} (sha256: {})",
            res.channel.as_str(),
            res.sha256
        );
        if res.web_updated {
            println!("Updated bundled Web UI assets.");
        }
        if restarted {
            println!("Restarted cgear.service.");
        } else if restart_service_ok {
            println!("Run `systemctl --user restart cgear.service` to apply the update.");
        }
    }
    CliOutcome::ok()
}
