//! Read-only local diagnostics (`cgear doctor`).
//!
//! Aligned with upstream `t3code@739704f1` `apps/server/src/cli/doctor.ts` inspection
//! concepts, scoped for batch 1 to strictly read-only, secret-safe diagnostics with
//! structured JSON output and scriptable exit codes.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use cgear_contracts::{McpTransport, OrchestratorMode, ServerSettings, WorkspaceBackendKind};
use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;

use crate::cli::readonly_db::{
    EXPECTED_TABLES, PairingLinkCounts, PeerLinkCounts, ReadOnlyDbError, SessionCounts,
    list_table_names, open_readonly, read_environment_meta, read_pairing_link_counts,
    read_peer_link_counts, read_session_counts,
};
use crate::cli::{CliOutcome, EXIT_ERROR, EXIT_OK};

/// Matches upstream `DATABASE_COMPACTION_RECOMMENDED_BYTES` (1 GiB).
const DATABASE_COMPACTION_RECOMMENDED_BYTES: u64 = 1024 * 1024 * 1024;
const REPORT_SCHEMA_VERSION: u32 = 1;
const MAX_REPORTED_ITEMS: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    Ok,
    Warn,
    Fail,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OverallStatus {
    Ok,
    Warn,
    Fail,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub id: String,
    pub status: CheckStatus,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEnvironmentInfo {
    pub headless: bool,
    pub display_present: bool,
    pub wayland_display_present: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseInspection {
    pub exists: bool,
    pub size_bytes: u64,
    pub wal_bytes: u64,
    pub shm_bytes: u64,
    pub journal_mode: Option<String>,
    pub auto_vacuum: Option<i64>,
    pub page_size: Option<u64>,
    pub page_count: Option<u64>,
    pub freelist_count: Option<u64>,
    pub reclaimable_bytes: u64,
    pub immutable_fallback: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorSummary {
    pub total: usize,
    pub ok: usize,
    pub warnings: usize,
    pub failures: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub schema_version: u32,
    pub ok: bool,
    pub status: OverallStatus,
    pub strict: bool,
    pub read_only: bool,
    pub exit_code: i32,
    pub data_dir: String,
    pub db_path: String,
    pub runtime: RuntimeEnvironmentInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<DatabaseInspection>,
    pub summary: DoctorSummary,
    pub checks: Vec<DoctorCheck>,
}

/// Runs read-only diagnostics against `data_dir` and emits human-readable or JSON output.
pub fn run_doctor(data_dir: &Path, json: bool, strict: bool) -> CliOutcome {
    let report = inspect_data_dir(data_dir, strict);
    if json {
        match serde_json::to_string_pretty(&report) {
            Ok(rendered) => {
                println!("{rendered}");
                return CliOutcome::silent(report.exit_code);
            }
            Err(err) => {
                return CliOutcome::error(format!("failed to serialize doctor report JSON: {err}"));
            }
        }
    }
    print_human_report(&report);
    CliOutcome::silent(report.exit_code)
}

pub fn inspect_data_dir(data_dir: &Path, strict: bool) -> DoctorReport {
    let db_path = data_dir.join("cgear.db");
    let mut checks = Vec::new();

    let display_present = env_var_nonempty("DISPLAY");
    let wayland_display_present = env_var_nonempty("WAYLAND_DISPLAY");
    let runtime = RuntimeEnvironmentInfo {
        headless: !display_present && !wayland_display_present,
        display_present,
        wayland_display_present,
    };

    checks.push(DoctorCheck {
        id: "runtime_headless".to_owned(),
        status: CheckStatus::Ok,
        message: if runtime.headless {
            "no DISPLAY or WAYLAND_DISPLAY set; headless mode supported".to_owned()
        } else {
            "desktop display variables present; server still runs headless".to_owned()
        },
        remediation: None,
        details: Some(serde_json::json!({
            "headless": runtime.headless,
            "displayPresent": runtime.display_present,
            "waylandDisplayPresent": runtime.wayland_display_present,
        })),
    });

    let data_dir_exists = match std::fs::metadata(data_dir) {
        Ok(meta) if meta.is_dir() => {
            checks.push(DoctorCheck {
                id: "data_dir".to_owned(),
                status: CheckStatus::Ok,
                message: "data directory exists".to_owned(),
                remediation: None,
                details: Some(serde_json::json!({
                    "exists": true,
                    "readOnlyFlag": meta.permissions().readonly(),
                })),
            });
            true
        }
        Ok(_) => {
            checks.push(DoctorCheck {
                id: "data_dir".to_owned(),
                status: CheckStatus::Fail,
                message: "data directory path exists but is not a directory".to_owned(),
                remediation: Some("pass a directory path with --data-dir".to_owned()),
                details: Some(serde_json::json!({ "exists": true, "isDirectory": false })),
            });
            false
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            checks.push(DoctorCheck {
                id: "data_dir".to_owned(),
                status: CheckStatus::Fail,
                message: "data directory does not exist".to_owned(),
                remediation: Some(format!(
                    "start `cgear --data-dir {} serve` to initialize it, or check --data-dir",
                    data_dir.display()
                )),
                details: Some(serde_json::json!({ "exists": false })),
            });
            false
        }
        Err(err) => {
            checks.push(DoctorCheck {
                id: "data_dir".to_owned(),
                status: CheckStatus::Fail,
                message: format!("cannot inspect data directory: {err}"),
                remediation: Some("check filesystem permissions on --data-dir".to_owned()),
                details: None,
            });
            false
        }
    };

    let mut database_inspection = None;
    let mut loaded_settings: Option<ServerSettings> = None;
    let mut active_layerfs_threads = 0usize;

    if data_dir_exists {
        match open_readonly(&db_path) {
            Err(err) => {
                let (message, remediation) = match err {
                    ReadOnlyDbError::Missing(_) => (
                        "database file does not exist".to_owned(),
                        format!(
                            "start `cgear --data-dir {} serve` to initialize cgear.db",
                            data_dir.display()
                        ),
                    ),
                    ReadOnlyDbError::NotAFile(_) => (
                        "database path is not a regular file".to_owned(),
                        "remove or replace the non-file entry at cgear.db".to_owned(),
                    ),
                    ReadOnlyDbError::PermissionDenied(_, _) => (
                        "database file is not readable".to_owned(),
                        "grant read permission to the current user on cgear.db".to_owned(),
                    ),
                    ReadOnlyDbError::OpenFailed(_, ref detail) => (
                        format!("database could not be opened read-only: {detail}"),
                        "verify cgear.db is a valid SQLite file and not corrupted".to_owned(),
                    ),
                };
                checks.push(DoctorCheck {
                    id: "database_file".to_owned(),
                    status: CheckStatus::Fail,
                    message,
                    remediation: Some(remediation),
                    details: Some(serde_json::json!({
                        "exists": db_path.exists(),
                        "readOnly": true,
                    })),
                });
            }
            Ok(opened) => {
                let inspection = inspect_sqlite_stats(&db_path, &opened.conn, opened.immutable_fallback);
                let status = if opened.immutable_fallback {
                    CheckStatus::Warn
                } else {
                    CheckStatus::Ok
                };
                let message = if opened.immutable_fallback {
                    "database opened with immutable fallback; uncommitted WAL frames may be omitted"
                        .to_owned()
                } else {
                    "database opened read-only without modification".to_owned()
                };
                let remediation = if opened.immutable_fallback {
                    Some("ensure the data directory allows read-only WAL coordination or checkpoint while stopped".to_owned())
                } else {
                    None
                };
                checks.push(DoctorCheck {
                    id: "database_file".to_owned(),
                    status,
                    message,
                    remediation,
                    details: Some(serde_json::to_value(&inspection).unwrap_or(serde_json::Value::Null)),
                });

                checks.push(check_integrity(&opened.conn));
                let tables = check_schema_tables(&opened.conn, &mut checks);

                if tables.contains("environment_meta") {
                    checks.push(check_environment_meta(&opened.conn));
                }
                if tables.contains("server_settings") {
                    let (check, settings) = check_settings(&opened.conn);
                    checks.push(check);
                    loaded_settings = settings;
                }
                checks.push(check_storage(&inspection));
                if tables.contains("projects") {
                    checks.push(check_projects(&opened.conn));
                }
                if tables.contains("auth_sessions")
                    || tables.contains("pairing_links")
                    || tables.contains("peer_links")
                {
                    checks.push(check_auth_and_peers(&opened.conn, &tables));
                }
                if tables.contains("mcp_servers") {
                    checks.push(check_mcp_servers(&opened.conn));
                }
                if tables.contains("threads") {
                    active_layerfs_threads = count_active_layerfs_threads(&opened.conn).unwrap_or(0);
                }

                database_inspection = Some(inspection);
            }
        }
    }

    checks.push(check_providers(loaded_settings.as_ref()));
    checks.push(check_secret_providers());
    if let Some(settings) = loaded_settings.as_ref()
        && settings
            .providers
            .keys()
            .any(|id| !is_builtin_provider_id(id))
    {
        checks.push(check_acp_agents(&settings.providers));
    }
    checks.push(check_layerfs_backend(
        loaded_settings.as_ref(),
        active_layerfs_threads,
    ));

    let ok_count = checks
        .iter()
        .filter(|check| check.status == CheckStatus::Ok)
        .count();
    let warn_count = checks
        .iter()
        .filter(|check| check.status == CheckStatus::Warn)
        .count();
    let fail_count = checks
        .iter()
        .filter(|check| check.status == CheckStatus::Fail)
        .count();

    let status = if fail_count > 0 {
        OverallStatus::Fail
    } else if warn_count > 0 {
        OverallStatus::Warn
    } else {
        OverallStatus::Ok
    };
    let exit_code = if fail_count > 0 || (strict && warn_count > 0) {
        EXIT_ERROR
    } else {
        EXIT_OK
    };

    DoctorReport {
        schema_version: REPORT_SCHEMA_VERSION,
        ok: exit_code == EXIT_OK,
        status,
        strict,
        read_only: true,
        exit_code,
        data_dir: data_dir.display().to_string(),
        db_path: db_path.display().to_string(),
        runtime,
        database: database_inspection,
        summary: DoctorSummary {
            total: checks.len(),
            ok: ok_count,
            warnings: warn_count,
            failures: fail_count,
        },
        checks,
    }
}

fn env_var_nonempty(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|val| !val.is_empty())
}

fn file_size_or_zero(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn inspect_sqlite_stats(
    db_path: &Path,
    conn: &Connection,
    immutable_fallback: bool,
) -> DatabaseInspection {
    let size_bytes = file_size_or_zero(db_path);
    let wal_bytes = file_size_or_zero(&sidecar_path(db_path, "-wal"));
    let shm_bytes = file_size_or_zero(&sidecar_path(db_path, "-shm"));
    let journal_mode = conn
        .pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0))
        .ok();
    let auto_vacuum = conn
        .pragma_query_value(None, "auto_vacuum", |row| row.get::<_, i64>(0))
        .ok();
    let page_size = conn
        .pragma_query_value(None, "page_size", |row| row.get::<_, i64>(0))
        .ok()
        .and_then(|v| u64::try_from(v).ok());
    let page_count = conn
        .pragma_query_value(None, "page_count", |row| row.get::<_, i64>(0))
        .ok()
        .and_then(|v| u64::try_from(v).ok());
    let freelist_count = conn
        .pragma_query_value(None, "freelist_count", |row| row.get::<_, i64>(0))
        .ok()
        .and_then(|v| u64::try_from(v).ok());
    let reclaimable_bytes = match (page_size, freelist_count) {
        (Some(ps), Some(fl)) => ps.saturating_mul(fl),
        _ => 0,
    };
    DatabaseInspection {
        exists: true,
        size_bytes,
        wal_bytes,
        shm_bytes,
        journal_mode,
        auto_vacuum,
        page_size,
        page_count,
        freelist_count,
        reclaimable_bytes,
        immutable_fallback,
    }
}

fn check_integrity(conn: &Connection) -> DoctorCheck {
    let results = conn
        .prepare("PRAGMA quick_check(10)")
        .and_then(|mut stmt| {
            stmt.query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        });
    match results {
        Ok(rows) if rows.len() == 1 && rows[0].eq_ignore_ascii_case("ok") => DoctorCheck {
            id: "sqlite_integrity".to_owned(),
            status: CheckStatus::Ok,
            message: "SQLite quick_check reported ok".to_owned(),
            remediation: None,
            details: None,
        },
        Ok(rows) => DoctorCheck {
            id: "sqlite_integrity".to_owned(),
            status: CheckStatus::Fail,
            message: format!("SQLite quick_check reported {} issue(s)", rows.len()),
            remediation: Some(
                "back up cgear.db before attempting offline recovery with sqlite3".to_owned(),
            ),
            details: Some(serde_json::json!({ "issueCount": rows.len() })),
        },
        Err(err) => DoctorCheck {
            id: "sqlite_integrity".to_owned(),
            status: CheckStatus::Fail,
            message: format!("SQLite quick_check failed: {err}"),
            remediation: Some("back up cgear.db and inspect database corruption".to_owned()),
            details: None,
        },
    }
}

fn check_schema_tables(conn: &Connection, checks: &mut Vec<DoctorCheck>) -> BTreeSet<String> {
    match list_table_names(conn) {
        Ok(names) => {
            let present: BTreeSet<String> = names.into_iter().collect();
            let missing: Vec<&str> = EXPECTED_TABLES
                .iter()
                .copied()
                .filter(|expected| !present.contains(*expected))
                .collect();
            if missing.is_empty() {
                checks.push(DoctorCheck {
                    id: "schema_tables".to_owned(),
                    status: CheckStatus::Ok,
                    message: format!("all {} expected schema tables present", EXPECTED_TABLES.len()),
                    remediation: None,
                    details: Some(serde_json::json!({
                        "expectedCount": EXPECTED_TABLES.len(),
                        "tableCount": present.len(),
                    })),
                });
            } else {
                checks.push(DoctorCheck {
                    id: "schema_tables".to_owned(),
                    status: CheckStatus::Fail,
                    message: format!("missing {} expected schema table(s)", missing.len()),
                    remediation: Some(
                        "start `cgear serve` against this data dir or recreate a current-schema database"
                            .to_owned(),
                    ),
                    details: Some(serde_json::json!({
                        "missingTables": missing,
                        "presentCount": present.len(),
                    })),
                });
            }
            present
        }
        Err(err) => {
            checks.push(DoctorCheck {
                id: "schema_tables".to_owned(),
                status: CheckStatus::Fail,
                message: format!("failed to list schema tables: {err}"),
                remediation: None,
                details: None,
            });
            BTreeSet::new()
        }
    }
}

fn check_environment_meta(conn: &Connection) -> DoctorCheck {
    match read_environment_meta(conn) {
        Ok(meta) if meta.environment_id.is_some() => DoctorCheck {
            id: "environment_meta".to_owned(),
            status: CheckStatus::Ok,
            message: "environment metadata is initialized".to_owned(),
            remediation: None,
            details: Some(serde_json::json!({
                "initialized": true,
                "environmentId": meta.environment_id,
                "name": meta.display_name.unwrap_or_else(cgear_core::default_server_display_name),
            })),
        },
        Ok(_) => DoctorCheck {
            id: "environment_meta".to_owned(),
            status: CheckStatus::Warn,
            message: "environment metadata has not been initialized yet".to_owned(),
            remediation: Some(
                "start `cgear serve` once to generate environment_id (doctor is read-only)".to_owned(),
            ),
            details: Some(serde_json::json!({ "initialized": false })),
        },
        Err(err) => DoctorCheck {
            id: "environment_meta".to_owned(),
            status: CheckStatus::Fail,
            message: format!("failed to read environment metadata: {err}"),
            remediation: None,
            details: None,
        },
    }
}

fn check_settings(conn: &Connection) -> (DoctorCheck, Option<ServerSettings>) {
    let raw: Option<String> = match conn
        .query_row(
            "SELECT value_json FROM server_settings WHERE key = 'server'",
            [],
            |row| row.get(0),
        )
        .optional()
    {
        Ok(raw) => raw,
        Err(err) => {
            return (
                DoctorCheck {
                    id: "settings_config".to_owned(),
                    status: CheckStatus::Fail,
                    message: format!("failed to query server_settings: {err}"),
                    remediation: None,
                    details: None,
                },
                None,
            );
        }
    };

    let Some(json) = raw else {
        return (
            DoctorCheck {
                id: "settings_config".to_owned(),
                status: CheckStatus::Ok,
                message: "server settings not persisted yet; defaults apply".to_owned(),
                remediation: None,
                details: Some(serde_json::json!({ "configured": false })),
            },
            None,
        );
    };

    match serde_json::from_str::<ServerSettings>(&json) {
        Ok(settings) => {
            // Never emit custom_instructions content or raw JSON.
            let pi_entry = settings.providers.get("pi");
            let codex_entry = settings.providers.get("codex");
            let agy_entry = settings.providers.get("antigravity");
            let claude_entry = settings.providers.get("claude");
            let custom_acp_count = settings
                .providers
                .keys()
                .filter(|id| !is_builtin_provider_id(id))
                .count();
            let check = DoctorCheck {
                id: "settings_config".to_owned(),
                status: CheckStatus::Ok,
                message: "server settings decoded successfully".to_owned(),
                remediation: None,
                details: Some(serde_json::json!({
                    "configured": true,
                    "defaultRuntimeMode": settings.default_runtime_mode,
                    "defaultWorkspaceMode": settings.default_workspace_mode,
                    "defaultWorkspaceBackend": settings.default_workspace_backend,
                    "orchestratorMode": settings.orchestrator_mode,
                    "autoTitleEnabled": settings.auto_title_enabled,
                    "configuredProviderCount": settings.providers.len(),
                    "customAcpCount": custom_acp_count,
                    "hasCustomPiBin": pi_entry.and_then(|e| e.command.as_deref()).is_some_and(|s| !s.trim().is_empty()),
                    "hasCustomCodexBin": codex_entry.and_then(|e| e.command.as_deref()).is_some_and(|s| !s.trim().is_empty()),
                    "hasCustomAgyBin": agy_entry.and_then(|e| e.command.as_deref()).is_some_and(|s| !s.trim().is_empty()),
                    "hasAgyGeminiDir": agy_entry.and_then(|e| e.options.gemini_dir.as_deref()).is_some_and(|s| !s.trim().is_empty()),
                    "hasCustomClaudeBin": claude_entry.and_then(|e| e.command.as_deref()).is_some_and(|s| !s.trim().is_empty()),
                    "hasCustomLayerfsBin": settings.layerfs_bin.is_some(),
                    "hasCustomLayerfsRoot": settings.layerfs_root.is_some(),
                    "layerfsIdleUnmountMinutes": settings.layerfs_idle_unmount_minutes
                        .unwrap_or(cgear_contracts::DEFAULT_LAYERFS_IDLE_UNMOUNT_MINUTES),
                    "hasCustomInstructions": settings.custom_instructions.is_some(),
                    "autoCompactThresholdTokens": settings.auto_compact_threshold_tokens,
                    "autoCompactIdleMinutes": settings.auto_compact_idle_minutes,
                    "envRedacted": true,
                })),
            };
            (check, Some(settings))
        }
        Err(err) => {
            // Report only location/classification, never raw settings JSON payload.
            let check = DoctorCheck {
                id: "settings_config".to_owned(),
                status: CheckStatus::Fail,
                message: format!(
                    "server settings failed to decode ({:?} at line {}, column {})",
                    err.classify(),
                    err.line(),
                    err.column()
                ),
                remediation: Some(
                    "repair or reset the `server` row in server_settings via settings API or SQLite backup"
                        .to_owned(),
                ),
                details: Some(serde_json::json!({
                    "configured": true,
                    "errorKind": format!("{:?}", err.classify()),
                    "line": err.line(),
                    "column": err.column(),
                })),
            };
            (check, None)
        }
    }
}

fn check_storage(inspection: &DatabaseInspection) -> DoctorCheck {
    let recommend_compact =
        inspection.reclaimable_bytes >= DATABASE_COMPACTION_RECOMMENDED_BYTES;
    if recommend_compact {
        DoctorCheck {
            id: "database_storage".to_owned(),
            status: CheckStatus::Warn,
            message: format!(
                "database has {} reclaimable bytes (threshold {} bytes)",
                inspection.reclaimable_bytes, DATABASE_COMPACTION_RECOMMENDED_BYTES
            ),
            remediation: Some(
                "stop the server cleanly and run SQLite VACUUM on a verified backup".to_owned(),
            ),
            details: Some(serde_json::json!({
                "sizeBytes": inspection.size_bytes,
                "walBytes": inspection.wal_bytes,
                "reclaimableBytes": inspection.reclaimable_bytes,
                "autoVacuum": inspection.auto_vacuum,
                "journalMode": inspection.journal_mode,
            })),
        }
    } else {
        DoctorCheck {
            id: "database_storage".to_owned(),
            status: CheckStatus::Ok,
            message: "database storage usage within threshold".to_owned(),
            remediation: None,
            details: Some(serde_json::json!({
                "sizeBytes": inspection.size_bytes,
                "walBytes": inspection.wal_bytes,
                "reclaimableBytes": inspection.reclaimable_bytes,
                "autoVacuum": inspection.auto_vacuum,
                "journalMode": inspection.journal_mode,
            })),
        }
    }
}

fn check_projects(conn: &Connection) -> DoctorCheck {
    let rows = conn.prepare("SELECT id, workspace_root, archived_at FROM projects ORDER BY id ASC").and_then(
        |mut stmt| {
            stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        },
    );
    let rows = match rows {
        Ok(rows) => rows,
        Err(err) => {
            return DoctorCheck {
                id: "projects".to_owned(),
                status: CheckStatus::Fail,
                message: format!("failed to inspect projects table: {err}"),
                remediation: None,
                details: None,
            };
        }
    };

    let mut active = 0usize;
    let mut archived = 0usize;
    let mut missing_paths = Vec::new();
    for (id, root, archived_at) in rows {
        if archived_at.is_some() {
            archived += 1;
            continue;
        }
        active += 1;
        if !Path::new(&root).exists() && missing_paths.len() < MAX_REPORTED_ITEMS {
            missing_paths.push(serde_json::json!({ "id": id, "workspaceRoot": root }));
        }
    }
    let missing_count = missing_paths.len();
    if missing_count > 0 {
        DoctorCheck {
            id: "projects".to_owned(),
            status: CheckStatus::Warn,
            message: format!("{missing_count} active project workspace path(s) do not exist"),
            remediation: Some("restore the missing directory or archive the stale project".to_owned()),
            details: Some(serde_json::json!({
                "active": active,
                "archived": archived,
                "missingWorkspaces": missing_paths,
            })),
        }
    } else {
        DoctorCheck {
            id: "projects".to_owned(),
            status: CheckStatus::Ok,
            message: format!("{active} active project(s), all workspace paths exist"),
            remediation: None,
            details: Some(serde_json::json!({
                "active": active,
                "archived": archived,
            })),
        }
    }
}

fn check_auth_and_peers(conn: &Connection, tables: &BTreeSet<String>) -> DoctorCheck {
    let mut errors = Vec::new();
    let sessions: Option<SessionCounts> = if tables.contains("auth_sessions") {
        match read_session_counts(conn) {
            Ok(counts) => {
                if counts.invalid > 0 {
                    errors.push(format!("{} invalid auth_sessions row(s)", counts.invalid));
                }
                Some(counts)
            }
            Err(err) => {
                errors.push(format!("auth_sessions query failed: {err}"));
                None
            }
        }
    } else {
        None
    };

    let pairing_links: Option<PairingLinkCounts> = if tables.contains("pairing_links") {
        match read_pairing_link_counts(conn) {
            Ok(counts) => Some(counts),
            Err(err) => {
                errors.push(format!("pairing_links query failed: {err}"));
                None
            }
        }
    } else {
        None
    };

    let peer_links: Option<PeerLinkCounts> = if tables.contains("peer_links") {
        match read_peer_link_counts(conn) {
            Ok(counts) => Some(counts),
            Err(err) => {
                errors.push(format!("peer_links query failed: {err}"));
                None
            }
        }
    } else {
        None
    };

    // Counts only: never expose token_hash, code_hash, peer_access_token, or token hints.
    let details = serde_json::json!({
        "sessions": sessions,
        "pairingLinks": pairing_links,
        "peerLinks": peer_links,
    });

    if errors.is_empty() {
        DoctorCheck {
            id: "auth_and_peers".to_owned(),
            status: CheckStatus::Ok,
            message: "auth sessions, pairing invites, and peer link metadata readable (secrets redacted)"
                .to_owned(),
            remediation: None,
            details: Some(details),
        }
    } else {
        DoctorCheck {
            id: "auth_and_peers".to_owned(),
            status: CheckStatus::Fail,
            message: errors.join("; "),
            remediation: Some("inspect invalid auth or peer metadata rows".to_owned()),
            details: Some(details),
        }
    }
}

fn check_mcp_servers(conn: &Connection) -> DoctorCheck {
    let rows = conn
        .prepare("SELECT id, name, transport_json, enabled FROM mcp_servers ORDER BY id ASC")
        .and_then(|mut stmt| {
            stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)? != 0,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        });
    let rows = match rows {
        Ok(rows) => rows,
        Err(err) => {
            return DoctorCheck {
                id: "mcp_servers".to_owned(),
                status: CheckStatus::Fail,
                message: format!("failed to inspect mcp_servers table: {err}"),
                remediation: None,
                details: None,
            };
        }
    };

    let total = rows.len();
    let mut enabled_count = 0usize;
    let mut disabled_count = 0usize;
    let mut invalid_count = 0usize;
    let mut items = Vec::new();
    let mut invalid_ids = Vec::new();

    for (id, name, transport_json, enabled) in rows {
        if enabled {
            enabled_count += 1;
        } else {
            disabled_count += 1;
        }
        // Only emit structural metadata — never env, headers, args, or URL credentials.
        let (valid, transport_type) = match serde_json::from_str::<McpTransport>(&transport_json) {
            Ok(McpTransport::Stdio { .. }) => (true, "stdio"),
            Ok(McpTransport::Http { .. }) => (true, "http"),
            Err(_) => {
                invalid_count += 1;
                if invalid_ids.len() < MAX_REPORTED_ITEMS {
                    invalid_ids.push(id.clone());
                }
                (false, "invalid")
            }
        };
        if items.len() < MAX_REPORTED_ITEMS {
            items.push(serde_json::json!({
                "id": id,
                "name": name,
                "enabled": enabled,
                "transportType": transport_type,
                "valid": valid,
            }));
        }
    }

    if invalid_count > 0 {
        DoctorCheck {
            id: "mcp_servers".to_owned(),
            status: CheckStatus::Fail,
            message: format!("{invalid_count} MCP server configuration(s) have invalid transport JSON"),
            remediation: Some(
                "update or remove the invalid mcp_servers entry via settings API".to_owned(),
            ),
            details: Some(serde_json::json!({
                "total": total,
                "enabled": enabled_count,
                "disabled": disabled_count,
                "invalid": invalid_count,
                "invalidIds": invalid_ids,
                "servers": items,
            })),
        }
    } else {
        DoctorCheck {
            id: "mcp_servers".to_owned(),
            status: CheckStatus::Ok,
            message: format!("{total} MCP server configuration(s) valid (secrets redacted)"),
            remediation: None,
            details: Some(serde_json::json!({
                "total": total,
                "enabled": enabled_count,
                "disabled": disabled_count,
                "invalid": 0,
                "servers": items,
            })),
        }
    }
}

fn count_active_layerfs_threads(conn: &Connection) -> Option<usize> {
    conn.query_row(
        "SELECT COUNT(*) FROM threads
         WHERE archived_at IS NULL
           AND json_extract(workspace_json, '$.backend') = 'layerfs'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .ok()
    .and_then(|n| usize::try_from(n).ok())
}

fn check_layerfs_backend(
    settings: Option<&ServerSettings>,
    active_layerfs_threads: usize,
) -> DoctorCheck {
    let bin_override = settings
        .and_then(|s| s.layerfs_bin.as_deref())
        .filter(|v| !v.trim().is_empty());
    let root_override = settings
        .and_then(|s| s.layerfs_root.as_deref())
        .filter(|v| !v.trim().is_empty());
    let default_is_layerfs = settings
        .is_some_and(|s| s.default_workspace_backend == WorkspaceBackendKind::Layerfs);
    let orchestrator_v2 =
        settings.is_some_and(|s| s.orchestrator_mode == OrchestratorMode::V2);
    let configured = bin_override.is_some()
        || root_override.is_some()
        || default_is_layerfs
        || orchestrator_v2;
    let cap = cgear_workspace::probe_layerfs_capability(bin_override);

    let details = serde_json::json!({
        "optional": true,
        "available": cap.available,
        "configured": configured,
        "defaultBackendSelected": default_is_layerfs,
        "orchestratorV2Enabled": orchestrator_v2,
        "activeLayerfsThreads": active_layerfs_threads,
        "version": cap.version,
        "mountRoute": cap.mount_route,
        "binaryPath": cap.binary_path,
        "reason": cap.reason,
    });

    if cap.available {
        DoctorCheck {
            id: "layerfs_backend".to_owned(),
            status: CheckStatus::Ok,
            message: format!(
                "layerfs {} ready (route: {})",
                cap.version.as_deref().unwrap_or("unknown"),
                cap.mount_route.as_deref().unwrap_or("unknown")
            ),
            remediation: None,
            details: Some(details),
        }
    } else if configured || active_layerfs_threads > 0 {
        let message = if orchestrator_v2 {
            format!(
                "layerfs unavailable while orchestratorMode=v2 ({}); configured={} activeThreads={active_layerfs_threads}",
                cap.reason.as_deref().unwrap_or("unknown reason"),
                configured
            )
        } else {
            format!(
                "layerfs unavailable ({}); configured={} activeThreads={active_layerfs_threads}",
                cap.reason.as_deref().unwrap_or("unknown reason"),
                configured
            )
        };
        let remediation = if orchestrator_v2 {
            "install layerfs >= 2.0.1 and satisfy host mount prerequisites, or switch orchestratorMode back to v1"
        } else {
            "install layerfs >= 2.0.1 and satisfy host mount prerequisites, or switch defaultWorkspaceBackend back to git-worktree"
        };
        DoctorCheck {
            id: "layerfs_backend".to_owned(),
            status: CheckStatus::Warn,
            message,
            remediation: Some(remediation.to_owned()),
            details: Some(details),
        }
    } else {
        DoctorCheck {
            id: "layerfs_backend".to_owned(),
            status: CheckStatus::Ok,
            message: format!(
                "layerfs not enabled (optional; {} — git-worktree backend active)",
                cap.reason.as_deref().unwrap_or("not installed")
            ),
            remediation: None,
            details: Some(details),
        }
    }
}

// Doctor is read-only. Never execute a manager, unlock a vault or read a reference.
fn check_secret_providers() -> DoctorCheck {
    let installed = |binary| resolve_executable(binary).is_some();
    let keyring = match std::env::consts::OS {
        "macos" => installed("security"),
        "linux" => installed("secret-tool"),
        _ => false,
    };
    let op = installed("op");
    let bw = installed("bw");
    let bws = installed("bws");
    DoctorCheck {
        id: "secret_providers".to_owned(),
        status: CheckStatus::Ok,
        message: format!("Optional secret CLIs found: keyring={keyring}, op={op}, bw={bw}, bws={bws}"),
        remediation: None,
        details: Some(serde_json::json!({
            "keyring": keyring, "1password": op, "bitwarden": bw || bws,
            "bw": bw, "bws": bws,
        })),
    }
}

fn check_providers(settings: Option<&ServerSettings>) -> DoctorCheck {
    let candidates = [
        ("pi", "pi", false),
        ("codex", "codex", false),
        ("antigravity", "agy", false),
        ("claude", "claude", true),
    ];

    let mut found_count = 0usize;
    let mut enabled_count = 0usize;
    let mut missing_names = Vec::new();
    let mut providers = Vec::new();

    for (name, default_bin, optional_by_default) in candidates {
        let entry = settings.and_then(|s| s.providers.get(name));
        let enabled = entry.map(|e| e.enabled).unwrap_or(true);
        let configured = entry
            .and_then(|e| e.command.as_deref())
            .filter(|v| !v.trim().is_empty());

        if optional_by_default && entry.is_none() {
            continue;
        }
        if !enabled {
            providers.push(serde_json::json!({
                "id": name,
                "configured": configured.is_some(),
                "enabled": false,
                "found": false,
            }));
            continue;
        }

        enabled_count += 1;
        let bin = configured.unwrap_or(default_bin);
        let resolved = if name == "pi" {
            cgear_provider_pi::resolve_pi_binary_from_path_and_shims(
                bin,
                &std::collections::BTreeMap::new(),
            )
            .ok()
            .map(|r| r.path)
        } else {
            resolve_executable(bin)
        };
        if let Some(ref path) = resolved {
            found_count += 1;
            providers.push(serde_json::json!({
                "id": name,
                "configured": configured.is_some(),
                "enabled": true,
                "found": true,
                "resolvedPath": path.display().to_string(),
            }));
        } else {
            missing_names.push(name);
            providers.push(serde_json::json!({
                "id": name,
                "configured": configured.is_some(),
                "enabled": true,
                "found": false,
            }));
        }
    }

    if missing_names.is_empty() {
        DoctorCheck {
            id: "providers".to_owned(),
            status: CheckStatus::Ok,
            message: format!(
                "all {found_count}/{enabled_count} enabled provider CLI binaries located on disk/PATH (env secrets redacted)"
            ),
            remediation: None,
            details: Some(serde_json::json!({
                "envRedacted": true,
                "providers": providers,
            })),
        }
    } else {
        DoctorCheck {
            id: "providers".to_owned(),
            status: CheckStatus::Warn,
            message: format!(
                "{found_count}/{enabled_count} enabled provider CLI binaries found; missing: {}",
                missing_names.join(", ")
            ),
            remediation: Some(
                "install missing provider CLIs or configure their command paths in Settings → Providers or via --pi-bin/--codex-bin/--agy-bin/--claude-bin"
                    .to_owned(),
            ),
            details: Some(serde_json::json!({
                "envRedacted": true,
                "providers": providers,
            })),
        }
    }
}

fn is_builtin_provider_id(id: &str) -> bool {
    matches!(id, "pi" | "codex" | "antigravity" | "claude")
}

fn check_acp_agents(
    providers: &std::collections::BTreeMap<String, cgear_contracts::ProviderSettingsEntry>,
) -> DoctorCheck {
    let custom_entries: Vec<(&String, &cgear_contracts::ProviderSettingsEntry)> = providers
        .iter()
        .filter(|(id, _)| !is_builtin_provider_id(id))
        .collect();
    let total = custom_entries.len();
    let mut enabled_count = 0usize;
    let mut disabled_count = 0usize;
    let mut found_enabled = 0usize;
    let mut missing_enabled = Vec::new();
    let mut items = Vec::with_capacity(total);

    for (instance_id, agent) in custom_entries {
        let cmd = agent.command.as_deref().unwrap_or("").trim();
        let resolved = (!cmd.is_empty())
            .then(|| resolve_executable(cmd))
            .flatten();
        let found = resolved.is_some();

        if agent.enabled {
            enabled_count += 1;
            if found {
                found_enabled += 1;
            } else {
                missing_enabled.push(instance_id.as_str());
            }
        } else {
            disabled_count += 1;
        }

        // Never emit `env` keys or values in doctor output.
        let mut entry = serde_json::Map::new();
        entry.insert("instanceId".to_owned(), serde_json::json!(instance_id));
        entry.insert(
            "displayName".to_owned(),
            serde_json::json!(agent.display_name.as_deref().unwrap_or(instance_id)),
        );
        entry.insert("command".to_owned(), serde_json::json!(cmd));
        entry.insert("enabled".to_owned(), serde_json::json!(agent.enabled));
        entry.insert("found".to_owned(), serde_json::json!(found));
        if let Some(ref path) = resolved {
            entry.insert(
                "resolvedPath".to_owned(),
                serde_json::json!(path.display().to_string()),
            );
        }
        items.push(serde_json::Value::Object(entry));
    }

    let details = serde_json::json!({
        "total": total,
        "enabled": enabled_count,
        "disabled": disabled_count,
        "missingEnabled": missing_enabled.len(),
        "envRedacted": true,
        "acpAgents": items,
    });

    if missing_enabled.is_empty() {
        let message = if enabled_count == 0 {
            format!("0 enabled ACP agent(s) ({disabled_count} disabled; env secrets redacted)")
        } else {
            format!(
                "{found_enabled}/{enabled_count} enabled ACP agent CLI binaries found ({total} configured; env secrets redacted)"
            )
        };
        DoctorCheck {
            id: "acp_agents".to_owned(),
            status: CheckStatus::Ok,
            message,
            remediation: None,
            details: Some(details),
        }
    } else {
        DoctorCheck {
            id: "acp_agents".to_owned(),
            status: CheckStatus::Warn,
            message: format!(
                "{} enabled ACP agent CLI binary(s) not found: {}",
                missing_enabled.len(),
                missing_enabled.join(", ")
            ),
            remediation: Some(
                "install missing ACP agent binaries or update their command paths in Settings → Providers"
                    .to_owned(),
            ),
            details: Some(details),
        }
    }
}

fn resolve_executable(bin: &str) -> Option<PathBuf> {
    let candidate = Path::new(bin);
    if bin.contains(std::path::MAIN_SEPARATOR) || bin.contains('/') {
        return is_executable_file(candidate).then(|| candidate.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let full = dir.join(bin);
        if is_executable_file(&full) {
            return Some(full);
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn print_human_report(report: &DoctorReport) {
    println!("cgear doctor ({})", match report.status {
        OverallStatus::Ok => "ok",
        OverallStatus::Warn => "warn",
        OverallStatus::Fail => "fail",
    });
    println!("Data dir: {}", report.data_dir);
    println!("Database: {} (read-only)", report.db_path);
    println!(
        "Runtime: {} (DISPLAY={}, WAYLAND_DISPLAY={})",
        if report.runtime.headless {
            "headless"
        } else {
            "display-present"
        },
        if report.runtime.display_present { "set" } else { "unset" },
        if report.runtime.wayland_display_present { "set" } else { "unset" },
    );
    if let Some(ref db) = report.database {
        println!(
            "Storage: size={}B wal={}B reclaimable={}B journal={} auto_vacuum={}",
            db.size_bytes,
            db.wal_bytes,
            db.reclaimable_bytes,
            db.journal_mode.as_deref().unwrap_or("unknown"),
            db.auto_vacuum
                .map(|v| v.to_string())
                .unwrap_or_else(|| "unknown".to_owned()),
        );
    }
    println!();
    for check in &report.checks {
        let label = match check.status {
            CheckStatus::Ok => "OK",
            CheckStatus::Warn => "WARN",
            CheckStatus::Fail => "FAIL",
        };
        println!("  [{label:<4}] {}: {}", check.id, check.message);
        if let Some(ref remediation) = check.remediation {
            println!("         remediation: {remediation}");
        }
    }
    println!(
        "\nSummary: {} ok, {} warnings, {} failures (exit={})",
        report.summary.ok, report.summary.warnings, report.summary.failures, report.exit_code
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layerfs_root_alone_marks_backend_configured() {
        let settings = ServerSettings {
            layerfs_root: Some("/var/lib/layerfs".to_owned()),
            ..ServerSettings::default()
        };
        let check = check_layerfs_backend(Some(&settings), 0);
        let details = check.details.expect("layerfs details");
        assert_eq!(details["configured"], true);
        if details["available"] == false {
            assert_eq!(check.status, CheckStatus::Warn);
        }
    }

    #[test]
    fn acp_agents_check_reports_availability_and_redacts_env() {
        use std::collections::BTreeMap;
        use cgear_contracts::{ProviderDriverKind, ProviderSettingsEntry};

        let mut secret_env = BTreeMap::new();
        secret_env.insert("ACP_API_KEY".to_owned(), "super-secret-doctor-token".to_owned());

        let existing_exe = std::env::current_exe().expect("current exe");
        let mut agents = BTreeMap::new();
        agents.insert(
            "acp-ok".to_owned(),
            ProviderSettingsEntry {
                driver: ProviderDriverKind::Acp,
                enabled: true,
                display_name: Some("Working ACP".to_owned()),
                command: Some(existing_exe.display().to_string()),
                args: vec!["--acp".to_owned()],
                env: secret_env.clone(),
                default_model: Some("m-1".to_owned()),
                options: Default::default(),
            },
        );
        agents.insert(
            "acp-disabled-missing".to_owned(),
            ProviderSettingsEntry {
                driver: ProviderDriverKind::Acp,
                enabled: false,
                display_name: Some("Disabled Missing ACP".to_owned()),
                command: Some("/nonexistent/disabled-acp-bin".to_owned()),
                args: Vec::new(),
                env: secret_env,
                default_model: None,
                options: Default::default(),
            },
        );

        let ok_check = check_acp_agents(&agents);
        assert_eq!(ok_check.status, CheckStatus::Ok);
        let rendered = serde_json::to_string(&ok_check).expect("serialize check");
        assert!(!rendered.contains("super-secret-doctor-token"));
        assert!(!rendered.contains("ACP_API_KEY"));
        let details = ok_check.details.expect("details");
        assert_eq!(details["total"], 2);
        assert_eq!(details["enabled"], 1);
        assert_eq!(details["disabled"], 1);
        let items = details["acpAgents"].as_array().expect("acpAgents array");
        let ok_item = items.iter().find(|v| v["instanceId"] == "acp-ok").expect("acp-ok item");
        let dis_item = items
            .iter()
            .find(|v| v["instanceId"] == "acp-disabled-missing")
            .expect("disabled item");
        assert_eq!(ok_item["found"], true);
        assert_eq!(ok_item["resolvedPath"], existing_exe.display().to_string());
        assert_eq!(dis_item["found"], false);
        assert!(dis_item.get("resolvedPath").is_none());

        let mut with_missing_enabled = agents;
        with_missing_enabled.insert(
            "acp-missing".to_owned(),
            ProviderSettingsEntry {
                driver: ProviderDriverKind::Acp,
                enabled: true,
                display_name: Some("Missing Enabled ACP".to_owned()),
                command: Some("/nonexistent/enabled-acp-bin".to_owned()),
                args: Vec::new(),
                env: BTreeMap::new(),
                default_model: None,
                options: Default::default(),
            },
        );
        let warn_check = check_acp_agents(&with_missing_enabled);
        assert_eq!(warn_check.status, CheckStatus::Warn);
        assert!(warn_check.message.contains("acp-missing"));
        assert!(!warn_check.message.contains("acp-disabled-missing"));
    }

    #[test]
    fn providers_check_skips_disabled_builtins_and_redacts_env() {
        use std::collections::BTreeMap;
        use cgear_contracts::{ProviderDriverKind, ProviderSettingsEntry};

        let mut secret_env = BTreeMap::new();
        secret_env.insert("PROVIDER_SECRET".to_owned(), "never-leak-this-secret".to_owned());

        let mut providers = BTreeMap::new();
        providers.insert(
            "pi".to_owned(),
            ProviderSettingsEntry {
                driver: ProviderDriverKind::Pi,
                enabled: false,
                command: Some("/nonexistent/pi".to_owned()),
                env: secret_env.clone(),
                ..ProviderSettingsEntry::new(ProviderDriverKind::Pi)
            },
        );
        providers.insert(
            "codex".to_owned(),
            ProviderSettingsEntry {
                driver: ProviderDriverKind::Codex,
                enabled: false,
                command: Some("/nonexistent/codex".to_owned()),
                env: secret_env.clone(),
                ..ProviderSettingsEntry::new(ProviderDriverKind::Codex)
            },
        );
        providers.insert(
            "antigravity".to_owned(),
            ProviderSettingsEntry {
                driver: ProviderDriverKind::Antigravity,
                enabled: false,
                command: Some("/nonexistent/agy".to_owned()),
                env: secret_env,
                ..ProviderSettingsEntry::new(ProviderDriverKind::Antigravity)
            },
        );
        let settings = ServerSettings {
            providers,
            ..ServerSettings::default()
        };
        let check = check_providers(Some(&settings));
        assert_eq!(check.status, CheckStatus::Ok);
        let rendered = serde_json::to_string(&check).expect("serialize");
        assert!(!rendered.contains("never-leak-this-secret"));
        assert!(!rendered.contains("PROVIDER_SECRET"));
    }
}
