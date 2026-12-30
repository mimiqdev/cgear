//! CLI handler for `cgear update`.

use std::path::Path;

use serde::Serialize;

use cgear_server::updater::{
    UpdaterConfig, can_restart_systemd_service, check_for_update_blocking,
    perform_update_blocking, restart_systemd_service,
};

use super::{CliOutcome, EXIT_ERROR, EXIT_OK};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCheckJson {
    ok: bool,
    current_version: String,
    latest_version: Option<String>,
    update_available: bool,
    can_self_restart: bool,
    target: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateApplyJson {
    ok: bool,
    previous_version: String,
    target_version: String,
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

pub fn run_update(
    data_dir: &Path,
    version: Option<&str>,
    check_only: bool,
    restart: bool,
    json: bool,
) -> CliOutcome {
    let config = match UpdaterConfig::from_runtime(Some(data_dir), None) {
        Ok(cfg) => cfg,
        Err(err) => return emit_error(json, err),
    };

    if check_only {
        let res = match check_for_update_blocking(&config, version) {
            Ok(res) => res,
            Err(err) => return emit_error(json, err),
        };
        if json {
            let payload = UpdateCheckJson {
                ok: true,
                current_version: res.current_version,
                latest_version: res.latest_version,
                update_available: res.update_available,
                can_self_restart: res.can_self_restart,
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
        let latest = res.latest_version.as_deref().unwrap_or("unknown");
        if res.update_available {
            println!(
                "Update available: v{} -> v{} ({})",
                res.current_version, latest, res.target
            );
        } else {
            println!(
                "cgear is up to date (v{}, latest v{}, {})",
                res.current_version, latest, res.target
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
            previous_version: res.previous_version,
            target_version: res.target_version,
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

    if !res.updated {
        println!(
            "cgear is already up to date (v{}).",
            res.previous_version
        );
    } else {
        println!(
            "Updated cgear: v{} -> v{} (sha256: {})",
            res.previous_version, res.target_version, res.sha256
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
