use anyhow::{Context, Result};
use cgear_contracts::{
    IsoDateTime, McpServerConfig, McpTransport, ScheduledTaskRecord, ServerSettings,
};
use rusqlite::{Connection, OptionalExtension, params};

const SERVER_SETTINGS_KEY: &str = "server";

/// Stateless SQLite reader/writer for server settings, MCP servers, and scheduled tasks.
pub struct SettingsStore;

impl SettingsStore {
    pub fn get_server_settings(conn: &Connection) -> Result<ServerSettings> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM server_settings WHERE key = ?1",
                [SERVER_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .context("failed to query server settings")?;
        match raw {
            Some(json) => Ok(serde_json::from_str(&json).context("failed to decode server settings")?),
            None => Ok(ServerSettings::default()),
        }
    }

    pub fn save_server_settings(conn: &Connection, settings: &ServerSettings) -> Result<()> {
        let now = IsoDateTime::now();
        let value_json = serde_json::to_string(settings)?;
        conn.execute(
            "INSERT INTO server_settings (key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value_json = excluded.value_json,
                updated_at = excluded.updated_at",
            params![SERVER_SETTINGS_KEY, value_json, now.as_str()],
        )?;
        Ok(())
    }

    pub fn list_mcp_servers(conn: &Connection) -> Result<Vec<McpServerConfig>> {
        let mut stmt = conn.prepare(
            "SELECT id, name, transport_json, enabled, created_at, updated_at
             FROM mcp_servers ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], map_mcp_server_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_mcp_server(conn: &Connection, server: &McpServerConfig) -> Result<()> {
        let transport_json = serde_json::to_string(&server.transport)?;
        conn.execute(
            "INSERT INTO mcp_servers (id, name, transport_json, enabled, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                transport_json = excluded.transport_json,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at",
            params![
                server.id,
                server.name,
                transport_json,
                i64::from(server.enabled),
                server.created_at.as_str(),
                server.updated_at.as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn delete_mcp_server(conn: &Connection, id: &str) -> Result<bool> {
        let deleted = conn.execute("DELETE FROM mcp_servers WHERE id = ?1", [id])?;
        Ok(deleted > 0)
    }

    pub fn list_scheduled_tasks(conn: &Connection) -> Result<Vec<ScheduledTaskRecord>> {
        let mut stmt = conn.prepare(
            "SELECT id, project_id, thread_id, name, cron_expression, run_at, prompt, enabled,
                    last_run_at, next_run_at, last_error, created_at, updated_at
             FROM scheduled_tasks ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], map_scheduled_task_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_scheduled_task(
        conn: &Connection,
        id: &str,
    ) -> Result<Option<ScheduledTaskRecord>> {
        conn.query_row(
            "SELECT id, project_id, thread_id, name, cron_expression, run_at, prompt, enabled,
                    last_run_at, next_run_at, last_error, created_at, updated_at
             FROM scheduled_tasks WHERE id = ?1",
            [id],
            map_scheduled_task_row,
        )
        .optional()
        .context("failed to query scheduled task")
    }

    pub fn upsert_scheduled_task(conn: &Connection, task: &ScheduledTaskRecord) -> Result<()> {
        conn.execute(
            "INSERT INTO scheduled_tasks (
                id, project_id, thread_id, name, cron_expression, run_at, prompt, enabled,
                last_run_at, next_run_at, last_error, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
                project_id = excluded.project_id,
                thread_id = excluded.thread_id,
                name = excluded.name,
                cron_expression = excluded.cron_expression,
                run_at = excluded.run_at,
                prompt = excluded.prompt,
                enabled = excluded.enabled,
                last_run_at = excluded.last_run_at,
                next_run_at = excluded.next_run_at,
                last_error = excluded.last_error,
                updated_at = excluded.updated_at",
            params![
                task.id,
                task.project_id.as_str(),
                task.thread_id.as_ref().map(|id| id.as_str()),
                task.name,
                task.cron_expression,
                task.run_at.as_ref().map(IsoDateTime::as_str),
                task.prompt,
                i64::from(task.enabled),
                task.last_run_at.as_ref().map(IsoDateTime::as_str),
                task.next_run_at.as_ref().map(IsoDateTime::as_str),
                task.last_error,
                task.created_at.as_str(),
                task.updated_at.as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn delete_scheduled_task(conn: &Connection, id: &str) -> Result<bool> {
        let deleted = conn.execute("DELETE FROM scheduled_tasks WHERE id = ?1", [id])?;
        Ok(deleted > 0)
    }
}

fn from_sql_err(err: anyhow::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, err.into())
}

fn map_mcp_server_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<McpServerConfig> {
    let transport_json: String = row.get(2)?;
    let transport: McpTransport =
        serde_json::from_str(&transport_json).map_err(|e| from_sql_err(e.into()))?;
    Ok(McpServerConfig {
        id: row.get(0)?,
        name: row.get(1)?,
        transport,
        enabled: row.get::<_, i64>(3)? != 0,
        created_at: IsoDateTime::new(row.get::<_, String>(4)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(5)?),
    })
}

fn map_scheduled_task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduledTaskRecord> {
    let project_id: String = row.get(1)?;
    let thread_id: Option<String> = row.get(2)?;
    let run_at: Option<String> = row.get(5)?;
    let last_run_at: Option<String> = row.get(8)?;
    let next_run_at: Option<String> = row.get(9)?;
    Ok(ScheduledTaskRecord {
        id: row.get(0)?,
        project_id: project_id.into(),
        thread_id: thread_id.map(Into::into),
        name: row.get(3)?,
        cron_expression: row.get(4)?,
        run_at: run_at.map(IsoDateTime::new),
        prompt: row.get(6)?,
        enabled: row.get::<_, i64>(7)? != 0,
        last_run_at: last_run_at.map(IsoDateTime::new),
        next_run_at: next_run_at.map(IsoDateTime::new),
        last_error: row.get(10)?,
        created_at: IsoDateTime::new(row.get::<_, String>(11)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(12)?),
    })
}
