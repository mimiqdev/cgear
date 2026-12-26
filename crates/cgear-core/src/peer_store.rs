use anyhow::{Context, Result, bail};
use cgear_contracts::{
    DelegatedTaskId, EnvironmentId, HandoffId, HandoffWorkspaceSummary, IsoDateTime, PeerLinkId,
    PeerLinkRecord, ProjectId, RemoteDelegationRecord, RunId, RunStatus, RuntimeMode,
    ThreadHandoffMode, ThreadHandoffRecord, ThreadHandoffStatus, ThreadId,
};
use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::projection::{enum_from_str, enum_to_str};

const PEER_LINK_REMOTE_SESSION_PREFIX: &str = "peer_link_remote_session:";

fn remote_session_meta_key(link_id: &PeerLinkId) -> String {
    format!("{PEER_LINK_REMOTE_SESSION_PREFIX}{}", link_id.as_str())
}

/// Stateless SQLite persistence helper for `peer_links`, `remote_delegations`,
/// and `thread_handoffs`.
///
/// Accepts `&Connection` so callers can pass either a database connection or
/// an active `&Transaction<'_>` (which derefs to `&Connection`).
pub struct PeerStore;

impl PeerStore {
    // --- peer_links ---

    pub fn insert_peer_link(
        conn: &Connection,
        link: &PeerLinkRecord,
        peer_access_token: &str,
    ) -> Result<()> {
        let max_runtime_mode = enum_to_str(&link.max_runtime_mode)?;
        conn.execute(
            "INSERT INTO peer_links (
                id, peer_environment_id, peer_name, peer_base_url,
                max_runtime_mode, access_token_hint, peer_access_token,
                created_at, revoked_at, last_checked_at, last_reachable_at, last_error
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                link.id.as_str(),
                link.peer_environment_id.as_str(),
                link.peer_name,
                link.peer_base_url,
                max_runtime_mode,
                link.access_token_hint,
                peer_access_token,
                link.created_at.as_str(),
                link.revoked_at.as_ref().map(IsoDateTime::as_str),
                link.last_checked_at.as_ref().map(IsoDateTime::as_str),
                link.last_reachable_at.as_ref().map(IsoDateTime::as_str),
                link.last_error.as_deref(),
            ],
        )
        .context("failed to insert peer link")?;
        Ok(())
    }

    /// Inserts a peer link together with the exact remote session ID returned by
    /// the peer's pairing exchange. Call inside a SQLite transaction for atomicity.
    ///
    /// Stored in `environment_meta` under a link-scoped key so the link-to-session
    /// binding persists across restarts without changing `schema.sql`.
    pub fn insert_peer_link_with_remote_session(
        conn: &Connection,
        link: &PeerLinkRecord,
        peer_access_token: &str,
        remote_session_id: &str,
    ) -> Result<()> {
        let trimmed_session_id = remote_session_id.trim();
        if trimmed_session_id.is_empty() {
            bail!("remote session id must not be empty");
        }
        Self::insert_peer_link(conn, link, peer_access_token)?;
        let key = remote_session_meta_key(&link.id);
        conn.execute(
            "INSERT INTO environment_meta (key, value, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![key, trimmed_session_id, link.created_at.as_str()],
        )
        .context("failed to store peer link remote session id")?;
        Ok(())
    }

    pub fn get_peer_link_remote_session(
        conn: &Connection,
        id: &PeerLinkId,
    ) -> Result<Option<String>> {
        let key = remote_session_meta_key(id);
        conn.query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [key],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .context("failed to query peer link remote session id")
        .map(|opt| opt.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()))
    }

    pub fn clear_peer_link_remote_session(conn: &Connection, id: &PeerLinkId) -> Result<bool> {
        let key = remote_session_meta_key(id);
        let deleted = conn
            .execute("DELETE FROM environment_meta WHERE key = ?1", [key])
            .context("failed to clear peer link remote session id")?;
        Ok(deleted > 0)
    }

    pub fn get_active_peer_link_by_environment(
        conn: &Connection,
        peer_environment_id: &EnvironmentId,
    ) -> Result<Option<PeerLinkRecord>> {
        conn.query_row(
            "SELECT id, peer_environment_id, peer_name, peer_base_url,
                    max_runtime_mode, access_token_hint, created_at, revoked_at,
                    last_checked_at, last_reachable_at, last_error
             FROM peer_links
             WHERE peer_environment_id = ?1 AND revoked_at IS NULL",
            [peer_environment_id.as_str()],
            map_peer_link_row,
        )
        .optional()
        .context("failed to query active peer link by environment")
    }

    pub fn list_peer_links(
        conn: &Connection,
        include_revoked: bool,
    ) -> Result<Vec<PeerLinkRecord>> {
        let sql = if include_revoked {
            "SELECT id, peer_environment_id, peer_name, peer_base_url,
                    max_runtime_mode, access_token_hint, created_at, revoked_at,
                    last_checked_at, last_reachable_at, last_error
             FROM peer_links
             ORDER BY created_at DESC"
        } else {
            "SELECT id, peer_environment_id, peer_name, peer_base_url,
                    max_runtime_mode, access_token_hint, created_at, revoked_at,
                    last_checked_at, last_reachable_at, last_error
             FROM peer_links
             WHERE revoked_at IS NULL
             ORDER BY created_at DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], map_peer_link_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_peer_link(conn: &Connection, id: &PeerLinkId) -> Result<Option<PeerLinkRecord>> {
        conn.query_row(
            "SELECT id, peer_environment_id, peer_name, peer_base_url,
                    max_runtime_mode, access_token_hint, created_at, revoked_at,
                    last_checked_at, last_reachable_at, last_error
             FROM peer_links
             WHERE id = ?1",
            [id.as_str()],
            map_peer_link_row,
        )
        .optional()
        .context("failed to query peer link")
    }

    pub fn get_peer_link_with_token(
        conn: &Connection,
        id: &PeerLinkId,
    ) -> Result<Option<(PeerLinkRecord, String)>> {
        conn.query_row(
            "SELECT id, peer_environment_id, peer_name, peer_base_url,
                    max_runtime_mode, access_token_hint, created_at, revoked_at,
                    last_checked_at, last_reachable_at, last_error,
                    peer_access_token
             FROM peer_links
             WHERE id = ?1",
            [id.as_str()],
            |row| {
                let record = map_peer_link_row(row)?;
                let token: String = row.get(11)?;
                Ok((record, token))
            },
        )
        .optional()
        .context("failed to query peer link with token")
    }

    pub fn record_peer_link_health(
        conn: &Connection,
        id: &PeerLinkId,
        checked_at: &IsoDateTime,
        reachable: bool,
        error: Option<&str>,
    ) -> Result<Option<PeerLinkRecord>> {
        let updated = conn
            .execute(
                "UPDATE peer_links
                 SET last_checked_at = ?1,
                     last_reachable_at = CASE WHEN ?2 THEN ?1 ELSE last_reachable_at END,
                     last_error = ?3
                 WHERE id = ?4 AND revoked_at IS NULL",
                params![checked_at.as_str(), reachable, error, id.as_str()],
            )
            .context("failed to update peer link health")?;
        if updated == 0 {
            return Ok(None);
        }
        Self::get_peer_link(conn, id)
    }

    pub fn revoke_peer_link(
        conn: &Connection,
        id: &PeerLinkId,
        revoked_at: &IsoDateTime,
    ) -> Result<bool> {
        let updated = conn
            .execute(
                "UPDATE peer_links
                 SET revoked_at = ?1, peer_access_token = ''
                 WHERE id = ?2 AND revoked_at IS NULL",
                params![revoked_at.as_str(), id.as_str()],
            )
            .context("failed to revoke peer link")?;
        if updated > 0 {
            let _ = Self::clear_peer_link_remote_session(conn, id)?;
        }
        Ok(updated > 0)
    }

    // --- remote_delegations ---

    /// Inserts or updates a remote delegation record, idempotent by
    /// `(parent_run_id, client_request_id)` when `client_request_id` is present.
    ///
    /// If a different `task_id` already exists for `(parent_run_id, client_request_id)`,
    /// returns the existing record without modifying it.
    pub fn upsert_remote_delegation(
        conn: &Connection,
        record: &RemoteDelegationRecord,
    ) -> Result<RemoteDelegationRecord> {
        if let Some(ref client_request_id) = record.client_request_id
            && let Some(existing) = conn
                .query_row(
                    "SELECT task_id, parent_thread_id, parent_run_id, target_environment_id,
                            remote_thread_id, remote_run_id, client_request_id, status,
                            summary, created_at, updated_at
                     FROM remote_delegations
                     WHERE parent_run_id = ?1 AND client_request_id = ?2",
                    params![record.parent_run_id.as_str(), client_request_id],
                    map_remote_delegation_row,
                )
                .optional()
                .context("failed to check existing remote delegation")?
            && existing.task_id != record.task_id
        {
            return Ok(existing);
        }

        let status = enum_to_str(&record.status)?;
        conn.execute(
            "INSERT INTO remote_delegations (
                task_id, parent_thread_id, parent_run_id, target_environment_id,
                remote_thread_id, remote_run_id, client_request_id, status,
                summary, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(task_id) DO UPDATE SET
                remote_thread_id = excluded.remote_thread_id,
                remote_run_id = excluded.remote_run_id,
                status = excluded.status,
                summary = excluded.summary,
                updated_at = excluded.updated_at",
            params![
                record.task_id.as_str(),
                record.parent_thread_id.as_str(),
                record.parent_run_id.as_str(),
                record.target_environment_id.as_str(),
                record.remote_thread_id.as_ref().map(ThreadId::as_str),
                record.remote_run_id.as_ref().map(RunId::as_str),
                record.client_request_id,
                status,
                record.summary,
                record.created_at.as_str(),
                record.updated_at.as_str(),
            ],
        )
        .context("failed to upsert remote delegation")?;

        Ok(record.clone())
    }

    /// Atomically claims a remote delegation slot before issuing remote HTTP requests.
    /// Returns `(record, true)` if newly claimed, or `(existing, false)` if a concurrent
    /// or prior call already claimed `(parent_run_id, client_request_id)`.
    pub fn claim_remote_delegation(
        conn: &Connection,
        record: &RemoteDelegationRecord,
    ) -> Result<(RemoteDelegationRecord, bool)> {
        if let Some(ref client_request_id) = record.client_request_id
            && let Some(existing) = conn
                .query_row(
                    "SELECT task_id, parent_thread_id, parent_run_id, target_environment_id,
                            remote_thread_id, remote_run_id, client_request_id, status,
                            summary, created_at, updated_at
                     FROM remote_delegations
                     WHERE parent_run_id = ?1 AND client_request_id = ?2",
                    params![record.parent_run_id.as_str(), client_request_id],
                    map_remote_delegation_row,
                )
                .optional()
                .context("failed to check existing remote delegation claim")?
        {
            return Ok((existing, false));
        }

        let status = enum_to_str(&record.status)?;
        conn.execute(
            "INSERT INTO remote_delegations (
                task_id, parent_thread_id, parent_run_id, target_environment_id,
                remote_thread_id, remote_run_id, client_request_id, status,
                summary, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                record.task_id.as_str(),
                record.parent_thread_id.as_str(),
                record.parent_run_id.as_str(),
                record.target_environment_id.as_str(),
                record.remote_thread_id.as_ref().map(ThreadId::as_str),
                record.remote_run_id.as_ref().map(RunId::as_str),
                record.client_request_id,
                status,
                record.summary,
                record.created_at.as_str(),
                record.updated_at.as_str(),
            ],
        )
        .context("failed to claim remote delegation")?;
        Ok((record.clone(), true))
    }

    pub fn delete_remote_delegation(
        conn: &Connection,
        task_id: &DelegatedTaskId,
    ) -> Result<()> {
        conn.execute(
            "DELETE FROM remote_delegations WHERE task_id = ?1",
            [task_id.as_str()],
        )
        .context("failed to delete remote delegation")?;
        Ok(())
    }

    pub fn update_remote_delegation_attention(
        conn: &Connection,
        task_id: &DelegatedTaskId,
        items: &[cgear_contracts::PendingAttentionItem],
    ) -> Result<()> {
        let json_val = if items.is_empty() {
            None
        } else {
            Some(serde_json::to_string(items)?)
        };
        conn.execute(
            "UPDATE remote_delegations SET pending_attention_json = ?1 WHERE task_id = ?2",
            params![json_val, task_id.as_str()],
        )
        .context("failed to update remote delegation attention")?;
        Ok(())
    }

    pub fn get_remote_delegation(
        conn: &Connection,
        task_id: &DelegatedTaskId,
    ) -> Result<Option<RemoteDelegationRecord>> {
        conn.query_row(
            "SELECT task_id, parent_thread_id, parent_run_id, target_environment_id,
                    remote_thread_id, remote_run_id, client_request_id, status,
                    summary, created_at, updated_at
             FROM remote_delegations
             WHERE task_id = ?1",
            [task_id.as_str()],
            map_remote_delegation_row,
        )
        .optional()
        .context("failed to query remote delegation")
    }

    pub fn list_remote_delegations(
        conn: &Connection,
        parent_thread_id: &ThreadId,
    ) -> Result<Vec<RemoteDelegationRecord>> {
        let mut stmt = conn.prepare(
            "SELECT task_id, parent_thread_id, parent_run_id, target_environment_id,
                    remote_thread_id, remote_run_id, client_request_id, status,
                    summary, created_at, updated_at
             FROM remote_delegations
             WHERE parent_thread_id = ?1
             ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([parent_thread_id.as_str()], map_remote_delegation_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn update_remote_delegation_status(
        conn: &Connection,
        task_id: &DelegatedTaskId,
        status: RunStatus,
        summary: Option<&str>,
        updated_at: &IsoDateTime,
    ) -> Result<Option<RemoteDelegationRecord>> {
        let status_str = enum_to_str(&status)?;
        let affected = conn
            .execute(
                "UPDATE remote_delegations
                 SET status = ?1, summary = COALESCE(?2, summary), updated_at = ?3
                 WHERE task_id = ?4",
                params![status_str, summary, updated_at.as_str(), task_id.as_str()],
            )
            .context("failed to update remote delegation status")?;
        if affected == 0 {
            return Ok(None);
        }
        Self::get_remote_delegation(conn, task_id)
    }

    // --- thread_handoffs ---

    pub fn save_handoff(conn: &Connection, handoff: &ThreadHandoffRecord) -> Result<()> {
        let mode = enum_to_str(&handoff.mode)?;
        let status = enum_to_str(&handoff.status)?;
        let summary_json = handoff
            .summary
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        conn.execute(
            "INSERT INTO thread_handoffs (
                id, thread_id, mode, status, source_environment_id,
                target_environment_id, target_project_id, summary_json,
                error, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
                mode = excluded.mode,
                status = excluded.status,
                target_environment_id = excluded.target_environment_id,
                target_project_id = excluded.target_project_id,
                summary_json = excluded.summary_json,
                error = excluded.error,
                updated_at = excluded.updated_at",
            params![
                handoff.id.as_str(),
                handoff.thread_id.as_str(),
                mode,
                status,
                handoff.source_environment_id.as_str(),
                handoff.target_environment_id.as_str(),
                handoff.target_project_id.as_ref().map(ProjectId::as_str),
                summary_json,
                handoff.error,
                handoff.created_at.as_str(),
                handoff.updated_at.as_str(),
            ],
        )
        .context("failed to save thread handoff")?;
        Ok(())
    }

    pub fn get_handoff(
        conn: &Connection,
        handoff_id: &HandoffId,
    ) -> Result<Option<ThreadHandoffRecord>> {
        conn.query_row(
            "SELECT id, thread_id, mode, status, source_environment_id,
                    target_environment_id, target_project_id, summary_json,
                    error, created_at, updated_at
             FROM thread_handoffs
             WHERE id = ?1",
            [handoff_id.as_str()],
            map_handoff_row,
        )
        .optional()
        .context("failed to query thread handoff")
    }

    pub fn list_handoffs_for_thread(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Vec<ThreadHandoffRecord>> {
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, mode, status, source_environment_id,
                    target_environment_id, target_project_id, summary_json,
                    error, created_at, updated_at
             FROM thread_handoffs
             WHERE thread_id = ?1
             ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], map_handoff_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

fn from_sql_err(err: anyhow::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, err.into())
}

fn map_peer_link_row(row: &Row<'_>) -> rusqlite::Result<PeerLinkRecord> {
    let max_runtime_mode: RuntimeMode =
        enum_from_str(&row.get::<_, String>(4)?).map_err(from_sql_err)?;
    let revoked_at: Option<String> = row.get(7)?;
    let last_checked_at: Option<String> = row.get(8)?;
    let last_reachable_at: Option<String> = row.get(9)?;
    let last_error: Option<String> = row.get(10)?;
    Ok(PeerLinkRecord {
        id: PeerLinkId::new(row.get::<_, String>(0)?),
        peer_environment_id: EnvironmentId::new(row.get::<_, String>(1)?),
        peer_name: row.get(2)?,
        peer_base_url: row.get(3)?,
        max_runtime_mode,
        access_token_hint: row.get(5)?,
        created_at: IsoDateTime::new(row.get::<_, String>(6)?),
        revoked_at: revoked_at.map(IsoDateTime::new),
        last_checked_at: last_checked_at.map(IsoDateTime::new),
        last_reachable_at: last_reachable_at.map(IsoDateTime::new),
        last_error,
    })
}

fn map_remote_delegation_row(row: &Row<'_>) -> rusqlite::Result<RemoteDelegationRecord> {
    let remote_thread_id: Option<String> = row.get(4)?;
    let remote_run_id: Option<String> = row.get(5)?;
    let status: RunStatus = enum_from_str(&row.get::<_, String>(7)?).map_err(from_sql_err)?;
    Ok(RemoteDelegationRecord {
        task_id: DelegatedTaskId::new(row.get::<_, String>(0)?),
        parent_thread_id: ThreadId::new(row.get::<_, String>(1)?),
        parent_run_id: RunId::new(row.get::<_, String>(2)?),
        target_environment_id: EnvironmentId::new(row.get::<_, String>(3)?),
        remote_thread_id: remote_thread_id.map(ThreadId::new),
        remote_run_id: remote_run_id.map(RunId::new),
        client_request_id: row.get(6)?,
        status,
        summary: row.get(8)?,
        created_at: IsoDateTime::new(row.get::<_, String>(9)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(10)?),
    })
}

fn map_handoff_row(row: &Row<'_>) -> rusqlite::Result<ThreadHandoffRecord> {
    let mode: ThreadHandoffMode = enum_from_str(&row.get::<_, String>(2)?).map_err(from_sql_err)?;
    let status: ThreadHandoffStatus =
        enum_from_str(&row.get::<_, String>(3)?).map_err(from_sql_err)?;
    let target_project_id: Option<String> = row.get(6)?;
    let summary_json: Option<String> = row.get(7)?;
    let summary: Option<HandoffWorkspaceSummary> = summary_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    Ok(ThreadHandoffRecord {
        id: HandoffId::new(row.get::<_, String>(0)?),
        thread_id: ThreadId::new(row.get::<_, String>(1)?),
        mode,
        status,
        source_environment_id: EnvironmentId::new(row.get::<_, String>(4)?),
        target_environment_id: EnvironmentId::new(row.get::<_, String>(5)?),
        target_project_id: target_project_id.map(ProjectId::new),
        summary,
        error: row.get(8)?,
        created_at: IsoDateTime::new(row.get::<_, String>(9)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(10)?),
    })
}
