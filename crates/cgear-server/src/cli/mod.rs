//! Scriptable CLI helpers, exit codes, and read-only diagnostics.

pub mod doctor;
pub mod invite;
pub mod readonly_db;
pub mod update;

use std::path::Path;
use std::process::ExitCode;

use chrono::{DateTime, Utc};
use cgear_contracts::SessionInfo;
use serde::Serialize;

use cgear_server::auth::{auth_scope_to_str, runtime_mode_to_str};
use readonly_db::{
    PeerLinkCounts, ReadOnlyDbError, open_readonly, read_environment_meta, read_peer_link_counts,
    read_projects, read_sessions, table_exists,
};

/// Successful execution (for `doctor`, no failing checks; under `--strict`, no warnings either).
pub const EXIT_OK: i32 = 0;
/// Runtime error, missing/invalid state, or failing diagnostic check.
pub const EXIT_ERROR: i32 = 1;
/// Invalid CLI arguments or usage error (matches clap's default exit code).
pub const EXIT_USAGE: i32 = 2;

/// Outcome of a CLI command carrying an explicit scriptable exit code.
#[derive(Debug)]
pub struct CliOutcome {
    pub code: i32,
    pub stderr_message: Option<String>,
}

impl CliOutcome {
    pub fn ok() -> Self {
        Self {
            code: EXIT_OK,
            stderr_message: None,
        }
    }

    pub fn silent(code: i32) -> Self {
        Self {
            code,
            stderr_message: None,
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Self {
            code: EXIT_ERROR,
            stderr_message: Some(message.into()),
        }
    }

    pub fn into_exit_code(self) -> ExitCode {
        if let Some(msg) = self.stderr_message {
            eprintln!("error: {msg}");
        }
        ExitCode::from(u8::try_from(self.code.clamp(0, 255)).unwrap_or(1))
    }
}

pub(crate) fn is_iso_expired(expires_at: &str, now: DateTime<Utc>) -> bool {
    match DateTime::parse_from_rfc3339(expires_at) {
        Ok(exp) => exp.with_timezone(&Utc) <= now,
        Err(_) => expires_at <= now.to_rfc3339().as_str(),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonErrorPayload<'a> {
    ok: bool,
    status: &'static str,
    exit_code: i32,
    error: JsonErrorBody<'a>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonErrorBody<'a> {
    code: &'a str,
    message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusPayload {
    ok: bool,
    exit_code: i32,
    environment: StatusEnvironment,
    database: StatusDatabase,
    projects: Vec<cgear_contracts::ProjectShell>,
    sessions: Vec<SessionInfo>,
    peer_links_summary: PeerLinkCounts,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusEnvironment {
    environment_id: Option<String>,
    name: String,
    initialized: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusDatabase {
    path: String,
    read_only: bool,
    size_bytes: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    immutable_fallback: bool,
}

fn emit_status_error(json: bool, code: &str, message: impl Into<String>) -> CliOutcome {
    let message = message.into();
    if json {
        let payload = JsonErrorPayload {
            ok: false,
            status: "error",
            exit_code: EXIT_ERROR,
            error: JsonErrorBody { code, message },
        };
        if let Ok(rendered) = serde_json::to_string_pretty(&payload) {
            println!("{rendered}");
        }
        return CliOutcome::silent(EXIT_ERROR);
    }
    CliOutcome::error(message)
}

/// Inspects environment, projects, sessions, and peer-link counts without modifying the database.
pub fn run_status(data_dir: &Path, json: bool) -> CliOutcome {
    let db_path = data_dir.join("cgear.db");
    let opened = match open_readonly(&db_path) {
        Ok(opened) => opened,
        Err(err) => {
            let code = match err {
                ReadOnlyDbError::Missing(_) => "database_missing",
                ReadOnlyDbError::NotAFile(_) => "database_not_file",
                ReadOnlyDbError::PermissionDenied(_, _) => "database_permission_denied",
                ReadOnlyDbError::OpenFailed(_, _) => "database_unreadable",
            };
            return emit_status_error(json, code, err.to_string());
        }
    };

    let size_bytes = std::fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    let conn = &opened.conn;

    let env_meta = match table_exists(conn, "environment_meta") {
        Ok(true) => match read_environment_meta(conn) {
            Ok(meta) => meta,
            Err(err) => return emit_status_error(json, "schema_error", err.to_string()),
        },
        Ok(false) => {
            return emit_status_error(
                json,
                "schema_incomplete",
                format!(
                    "database {} is missing required table `environment_meta`; run `cgear doctor` for details",
                    db_path.display()
                ),
            );
        }
        Err(err) => return emit_status_error(json, "database_error", err.to_string()),
    };

    let projects = match table_exists(conn, "projects") {
        Ok(true) => match read_projects(conn) {
            Ok(projects) => projects,
            Err(err) => return emit_status_error(json, "schema_error", err.to_string()),
        },
        Ok(false) => {
            return emit_status_error(
                json,
                "schema_incomplete",
                format!(
                    "database {} is missing required table `projects`; run `cgear doctor` for details",
                    db_path.display()
                ),
            );
        }
        Err(err) => return emit_status_error(json, "database_error", err.to_string()),
    };

    let sessions = match table_exists(conn, "auth_sessions") {
        Ok(true) => match read_sessions(conn) {
            Ok(sessions) => sessions,
            Err(err) => return emit_status_error(json, "schema_error", err.to_string()),
        },
        Ok(false) => {
            return emit_status_error(
                json,
                "schema_incomplete",
                format!(
                    "database {} is missing required table `auth_sessions`; run `cgear doctor` for details",
                    db_path.display()
                ),
            );
        }
        Err(err) => return emit_status_error(json, "database_error", err.to_string()),
    };

    let peer_links_summary = match table_exists(conn, "peer_links") {
        Ok(true) => match read_peer_link_counts(conn) {
            Ok(counts) => counts,
            Err(err) => return emit_status_error(json, "schema_error", err.to_string()),
        },
        Ok(false) => PeerLinkCounts::default(),
        Err(err) => return emit_status_error(json, "database_error", err.to_string()),
    };

    let initialized = env_meta.environment_id.is_some();
    let display_name = env_meta
        .display_name
        .unwrap_or_else(cgear_core::default_server_display_name);

    if json {
        let payload = StatusPayload {
            ok: true,
            exit_code: EXIT_OK,
            environment: StatusEnvironment {
                environment_id: env_meta.environment_id,
                name: display_name,
                initialized,
            },
            database: StatusDatabase {
                path: db_path.display().to_string(),
                read_only: true,
                size_bytes,
                immutable_fallback: opened.immutable_fallback,
            },
            projects,
            sessions,
            peer_links_summary,
        };
        match serde_json::to_string_pretty(&payload) {
            Ok(rendered) => {
                println!("{rendered}");
                return CliOutcome::ok();
            }
            Err(err) => return CliOutcome::error(format!("failed to serialize status JSON: {err}")),
        }
    }

    let env_id_display = env_meta
        .environment_id
        .as_deref()
        .unwrap_or("uninitialized");
    println!("Environment: {display_name} ({env_id_display})");
    if opened.immutable_fallback {
        println!(
            "Warning: database opened with immutable fallback; WAL changes may not be visible"
        );
    }
    println!("Projects ({}):", projects.len());
    for project in &projects {
        println!(
            "  {}  {}  {}",
            project.id, project.title, project.workspace_root
        );
    }
    println!("Sessions ({}):", sessions.len());
    for session in &sessions {
        let state = if session.revoked_at.is_some() {
            "revoked"
        } else {
            "active"
        };
        let scopes = session
            .scopes
            .iter()
            .map(|scope| auth_scope_to_str(*scope))
            .collect::<Vec<_>>()
            .join(",");
        println!(
            "  {}  {}  scopes=[{}]  max={}  issued={}  expires={}  lastConnected={}  {}",
            session.session_id,
            session.device_label,
            scopes,
            runtime_mode_to_str(session.max_runtime_mode),
            session.issued_at,
            session.expires_at,
            session
                .last_connected_at
                .as_ref()
                .map(|value| value.as_str())
                .unwrap_or("-"),
            state,
        );
    }
    println!(
        "Peer links: {} active, {} revoked ({} total)",
        peer_links_summary.active, peer_links_summary.revoked, peer_links_summary.total
    );
    CliOutcome::ok()
}
