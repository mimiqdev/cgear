//! Strictly read-only SQLite access helpers for CLI inspection commands.
//!
//! Never creates directories or database files, never applies WAL mode changes
//! or schema migrations, and never selects credential columns such as
//! `token_hash`, `code_hash`, or `peer_access_token`.

use std::fmt;

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use chrono::Utc;
use cgear_contracts::{AuthScope, IsoDateTime, ProjectShell, SessionId, SessionInfo};
use cgear_core::ProjectionStore;
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension};
use serde::Serialize;

use cgear_server::auth::runtime_mode_from_str;
use crate::cli::is_iso_expired;

pub const EXPECTED_TABLES: &[&str] = &[
    "environment_meta",
    "projects",
    "layerfs_mount_lifecycle",
    "threads",
    "runs",
    "turn_items",
    "runtime_requests",
    "delegated_tasks",
    "delegated_completion_delivery",
    "notification_mailbox",
    "events",
    "command_receipts",
    "effect_outbox",
    "provider_sessions",
    "provider_turn_bindings",
    "checkpoint_recovery",
    "pairing_links",
    "auth_sessions",
    "checkpoints",
    "peer_links",
    "thread_handoffs",
    "remote_delegations",
    "server_settings",
    "mcp_servers",
    "scheduled_tasks",
    "restart_recovery_state",
];

pub struct ReadOnlyDatabase {
    pub conn: Connection,
    /// True when opening required `immutable=1` (e.g. a WAL DB in a read-only directory).
    pub immutable_fallback: bool,
}

#[derive(Debug)]
pub enum ReadOnlyDbError {
    Missing(PathBuf),
    NotAFile(PathBuf),
    PermissionDenied(PathBuf, String),
    OpenFailed(PathBuf, String),
}

impl fmt::Display for ReadOnlyDbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing(path) => write!(f, "database file not found: {}", path.display()),
            Self::NotAFile(path) => write!(f, "database path is not a regular file: {}", path.display()),
            Self::PermissionDenied(path, err) => {
                write!(f, "database file is not readable ({}): {err}", path.display())
            }
            Self::OpenFailed(path, err) => {
                write!(f, "failed to open database read-only ({}): {err}", path.display())
            }
        }
    }
}

impl std::error::Error for ReadOnlyDbError {}

/// Opens an existing SQLite database strictly read-only.
///
/// Fails cleanly if the path is missing, unreadable, not a file, or not a valid SQLite database.
pub fn open_readonly(db_path: &Path) -> Result<ReadOnlyDatabase, ReadOnlyDbError> {
    let meta = match std::fs::metadata(db_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(ReadOnlyDbError::Missing(db_path.to_path_buf()));
        }
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(ReadOnlyDbError::PermissionDenied(
                db_path.to_path_buf(),
                err.to_string(),
            ));
        }
        Err(err) => {
            return Err(ReadOnlyDbError::OpenFailed(
                db_path.to_path_buf(),
                err.to_string(),
            ));
        }
    };
    if !meta.is_file() {
        return Err(ReadOnlyDbError::NotAFile(db_path.to_path_buf()));
    }

    // Confirm OS-level read permission before touching SQLite so permission errors report clearly.
    match std::fs::File::open(db_path) {
        Ok(_) => (),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(ReadOnlyDbError::PermissionDenied(
                db_path.to_path_buf(),
                err.to_string(),
            ));
        }
        Err(err) => {
            return Err(ReadOnlyDbError::OpenFailed(
                db_path.to_path_buf(),
                err.to_string(),
            ));
        }
    };
    // SQLite can create a missing sidecar even on a read-only connection.
    // Immutable mode skips WAL frames, so never use it with a nonempty WAL.
    let wal_exists = sidecar_exists(db_path, "-wal");
    let shm_exists = sidecar_exists(db_path, "-shm");
    if wal_exists != shm_exists {
        return Err(ReadOnlyDbError::OpenFailed(
            db_path.to_path_buf(),
            "incomplete SQLite WAL sidecars, cannot inspect safely".to_owned(),
        ));
    }
    if !wal_exists {
        let uri = sqlite_ro_immutable_uri(db_path).map_err(|uri_err| {
            ReadOnlyDbError::OpenFailed(db_path.to_path_buf(), uri_err.to_string())
        })?;
        let uri_flags = OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = try_open_and_probe(Connection::open_with_flags(uri, uri_flags))
            .map_err(|err| ReadOnlyDbError::OpenFailed(db_path.to_path_buf(), err.to_string()))?;
        return Ok(ReadOnlyDatabase {
            conn,
            immutable_fallback: false,
        });
    }

    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    match try_open_and_probe(Connection::open_with_flags(db_path, flags)) {
        Ok(conn) => Ok(ReadOnlyDatabase {
            conn,
            immutable_fallback: false,
        }),
        Err(err) if is_readonly_shm_error(&err)
            && std::fs::metadata(db_path.with_extension("db-wal")).is_ok_and(|m| m.len() == 0) => {
            let uri = sqlite_ro_immutable_uri(db_path).map_err(|uri_err| {
                ReadOnlyDbError::OpenFailed(db_path.to_path_buf(), uri_err.to_string())
            })?;
            let uri_flags = OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            let conn = try_open_and_probe(Connection::open_with_flags(uri, uri_flags)).map_err(
                |fallback_err| {
                    ReadOnlyDbError::OpenFailed(db_path.to_path_buf(), fallback_err.to_string())
                },
            )?;
            Ok(ReadOnlyDatabase {
                conn,
                immutable_fallback: true,
            })
        }
        Err(err) => Err(ReadOnlyDbError::OpenFailed(
            db_path.to_path_buf(),
            err.to_string(),
        )),
    }
}

fn sidecar_exists(db_path: &Path, suffix: &str) -> bool {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os).exists()
}

fn try_open_and_probe(opened: rusqlite::Result<Connection>) -> rusqlite::Result<Connection> {
    let conn = opened?;
    conn.pragma_update(None, "query_only", "ON")?;
    conn.busy_timeout(std::time::Duration::from_secs(2))?;
    // Forces SQLite to read the schema header immediately instead of deferring errors.
    let _: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master", [], |row| row.get(0))?;
    Ok(conn)
}

fn is_readonly_shm_error(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(ErrorCode::ReadOnly | ErrorCode::CannotOpen)
    )
}

fn sqlite_ro_immutable_uri(path: &Path) -> Result<String> {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = abs
        .to_str()
        .context("database path is not valid UTF-8 for SQLite immutable URI")?;
    let mut encoded = String::with_capacity(raw.len() + 24);
    encoded.push_str("file:");
    for ch in raw.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3f"),
            '#' => encoded.push_str("%23"),
            ' ' => encoded.push_str("%20"),
            _ => encoded.push(ch),
        }
    }
    encoded.push_str("?mode=ro&immutable=1");
    Ok(encoded)
}

pub fn list_table_names(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
    )?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn table_exists(conn: &Connection, table: &str) -> Result<bool> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
            [table],
            |row| row.get(0),
        )
        .optional()?;
    Ok(exists.is_some())
}

#[derive(Debug, Default)]
pub struct ReadOnlyEnvironmentMeta {
    pub environment_id: Option<String>,
    pub display_name: Option<String>,
}

/// Reads only `environment_id` and `environment_name` without initializing missing rows.
pub fn read_environment_meta(conn: &Connection) -> Result<ReadOnlyEnvironmentMeta> {
    let environment_id = conn
        .query_row(
            "SELECT value FROM environment_meta WHERE key = 'environment_id'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .filter(|value| !value.is_empty());
    let display_name = conn
        .query_row(
            "SELECT value FROM environment_meta WHERE key = 'environment_name'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .filter(|value| !value.is_empty());
    Ok(ReadOnlyEnvironmentMeta {
        environment_id,
        display_name,
    })
}

pub fn read_projects(conn: &Connection) -> Result<Vec<ProjectShell>> {
    ProjectionStore::list_projects(conn, true)
}

/// Reads non-secret session metadata from `auth_sessions` (never selects `token_hash`).
pub fn read_sessions(conn: &Connection) -> Result<Vec<SessionInfo>> {
    let mut stmt = conn.prepare(
        "SELECT session_id, device_label, device_os, device_type, scopes_json,
                max_runtime_mode, issued_at, expires_at, last_connected_at, revoked_at
         FROM auth_sessions ORDER BY issued_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, Option<String>>(8)?,
            row.get::<_, Option<String>>(9)?,
        ))
    })?;

    let mut out = Vec::new();
    for row in rows {
        let (
            session_id_raw,
            device_label,
            device_os,
            device_type,
            scopes_json,
            mode_str,
            issued_at,
            expires_at,
            last_connected_at,
            revoked_at,
        ) = row?;
        let scopes: Vec<AuthScope> = serde_json::from_str(&scopes_json)
            .context("invalid auth_sessions.scopes_json payload")?;
        let max_runtime_mode = runtime_mode_from_str(&mode_str)
            .context("invalid auth_sessions.max_runtime_mode value")?;
        out.push(SessionInfo {
            session_id: SessionId::new(session_id_raw),
            device_label,
            device_os,
            device_type,
            scopes,
            max_runtime_mode,
            issued_at: IsoDateTime::new(issued_at),
            expires_at: IsoDateTime::new(expires_at),
            last_connected_at: last_connected_at.map(IsoDateTime::new),
            revoked_at: revoked_at.map(IsoDateTime::new),
            current: false,
        });
    }
    Ok(out)
}

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCounts {
    pub total: usize,
    pub active: usize,
    pub expired: usize,
    pub revoked: usize,
    pub invalid: usize,
}

/// Counts auth sessions without reading `token_hash` or leaking labels/tokens.
pub fn read_session_counts(conn: &Connection) -> Result<SessionCounts> {
    let now = Utc::now();
    let mut stmt =
        conn.prepare("SELECT scopes_json, max_runtime_mode, expires_at, revoked_at FROM auth_sessions")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    let mut counts = SessionCounts::default();
    for row in rows {
        let (scopes_json, mode_str, expires_at, revoked_at) = row?;
        counts.total += 1;
        let scopes_ok = serde_json::from_str::<Vec<AuthScope>>(&scopes_json).is_ok();
        let mode_ok = runtime_mode_from_str(&mode_str).is_some();
        if !scopes_ok || !mode_ok {
            counts.invalid += 1;
        }
        if revoked_at.is_some() {
            counts.revoked += 1;
        } else if is_iso_expired(&expires_at, now) {
            counts.expired += 1;
        } else {
            counts.active += 1;
        }
    }
    Ok(counts)
}

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingLinkCounts {
    pub total: usize,
    pub active: usize,
    pub consumed: usize,
    pub expired: usize,
    pub revoked: usize,
}

/// Counts pairing invites without reading `code_hash`.
pub fn read_pairing_link_counts(conn: &Connection) -> Result<PairingLinkCounts> {
    let now = Utc::now();
    let mut stmt = conn.prepare("SELECT expires_at, consumed_at, revoked_at FROM pairing_links")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;
    let mut counts = PairingLinkCounts::default();
    for row in rows {
        let (expires_at, consumed_at, revoked_at) = row?;
        counts.total += 1;
        if revoked_at.is_some() {
            counts.revoked += 1;
        } else if consumed_at.is_some() {
            counts.consumed += 1;
        } else if is_iso_expired(&expires_at, now) {
            counts.expired += 1;
        } else {
            counts.active += 1;
        }
    }
    Ok(counts)
}

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLinkCounts {
    pub total: usize,
    pub active: usize,
    pub revoked: usize,
}

/// Counts peer links without reading `peer_access_token`, `access_token_hint`, or `peer_base_url`.
pub fn read_peer_link_counts(conn: &Connection) -> Result<PeerLinkCounts> {
    let mut stmt = conn.prepare("SELECT revoked_at FROM peer_links")?;
    let rows = stmt.query_map([], |row| row.get::<_, Option<String>>(0))?;
    let mut counts = PeerLinkCounts::default();
    for row in rows {
        let revoked_at = row?;
        counts.total += 1;
        if revoked_at.is_some() {
            counts.revoked += 1;
        } else {
            counts.active += 1;
        }
    }
    Ok(counts)
}
