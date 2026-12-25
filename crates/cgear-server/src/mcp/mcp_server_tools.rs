use super::*;
use cgear_contracts::{McpServerConfig, McpTransport};

use crate::mcp_probe::{DEFAULT_MCP_PROBE_TIMEOUT, probe_mcp_server};
use crate::settings_api::{
    ensure_unique_mcp_server_name, redact_mcp_server_json, restore_redacted_secrets,
    validate_mcp_server_name, validate_mcp_transport,
};

const HOT_RELOAD_NOTE: &str = "Applies immediately to newly opened provider sessions.";

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_mcp_servers_read",
            "description": "List external MCP servers (secrets redacted).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true }
        }),
        json!({
            "name": "cgear_mcp_server_update",
            "description": "Add/update/delete (server:null) an external MCP server. Full-access top-level caller only. Hot-applies to new/idle sessions.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "server": {
                        "type": ["object", "null"],
                        "properties": {
                            "name": { "type": "string" },
                            "enabled": { "type": "boolean" },
                            "transport": { "type": "object" }
                        },
                        "additionalProperties": false
                    },
                    "probe": { "type": "boolean" }
                },
                "additionalProperties": false
            },
            "annotations": { "destructiveHint": true, "openWorldHint": true }
        }),
    ]
}

fn redacted_servers_list(servers: &[McpServerConfig]) -> Vec<Value> {
    servers.iter().map(redact_mcp_server_json).collect()
}

fn optional_trimmed_str(args: &Value, key: &str) -> Result<Option<String>, McpToolError> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    match value {
        Value::Null => Ok(None),
        Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_owned()))
            }
        }
        _ => Err(McpToolError::invalid(format!(
            "Argument `{key}` must be a string."
        ))),
    }
}

fn parse_mcp_transport_arg(value: &Value) -> Result<McpTransport, McpToolError> {
    let parsed: McpTransport = serde_json::from_value(value.clone())
        .map_err(|err| McpToolError::invalid(format!("Invalid `server.transport`: {err}")))?;
    validate_mcp_transport(parsed).map_err(McpToolError::invalid)
}

impl OrchestratorMcpService {
    fn check_mcp_server_write_access(&self) -> Result<(), McpToolError> {
        if !self.scope.active {
            return Err(McpToolError::forbidden(
                "Modifying MCP servers requires a live active caller session in full-access mode.",
            ));
        }
        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let conn = db.connection();
        let caller = ProjectionStore::get_thread_shell(conn, &self.scope.parent_thread_id)
            .map_err(|err| McpToolError::internal(err.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!(
                    "Caller thread {} not found.",
                    self.scope.parent_thread_id
                ))
            })?;
        if caller.archived_at.is_some() {
            return Err(McpToolError::forbidden(
                "Modifying MCP servers is not allowed from an archived thread.",
            ));
        }
        if caller.lineage.relationship_to_parent == Some(ThreadRelationship::Subagent) {
            return Err(McpToolError::forbidden(
                "Modifying MCP servers requires a top-level thread in full-access mode; subagent threads are not permitted.",
            ));
        }
        if caller.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Modifying MCP servers is not allowed on fenced peer links.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&caller) {
            return Err(McpToolError::forbidden(reason));
        }
        let mut effective_mode =
            narrow_runtime_mode(self.scope.effective_runtime_mode, caller.runtime_mode);
        if let Some(run) = ProjectionStore::get_run(conn, &self.scope.parent_run_id)
            .map_err(|err| McpToolError::internal(err.to_string()))?
        {
            if run.status.is_terminal() {
                return Err(McpToolError::forbidden(
                    "Modifying MCP servers requires a live active run.",
                ));
            }
            effective_mode = narrow_runtime_mode(effective_mode, run.runtime_mode);
        }
        if effective_mode != RuntimeMode::FullAccess {
            return Err(McpToolError::forbidden(format!(
                "Modifying MCP servers requires `full-access` runtime mode on a top-level thread (current effective mode: `{}`).",
                runtime_mode_to_str(effective_mode)
            )));
        }
        Ok(())
    }

    pub(super) fn cgear_mcp_servers_read(&self) -> Result<Value, McpToolError> {
        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let servers = SettingsStore::list_mcp_servers(db.connection())
            .map_err(|err| McpToolError::internal(err.to_string()))?;
        Ok(json!({
            "servers": redacted_servers_list(&servers),
        }))
    }

    pub(super) async fn cgear_mcp_server_update(
        &self,
        args: &Value,
    ) -> Result<Value, McpToolError> {
        self.check_mcp_server_write_access()?;

        let target_id = optional_trimmed_str(args, "id")?;
        let top_name = optional_trimmed_str(args, "name")?;
        let probe = match args.get("probe") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => {
                return Err(McpToolError::invalid("Argument `probe` must be a boolean."));
            }
        };
        let Some(server_arg) = args.get("server") else {
            return Err(McpToolError::invalid(
                "Missing required argument `server` (object to add/update, or null to delete).",
            ));
        };

        if target_id.is_none() && top_name.is_none() {
            return Err(McpToolError::invalid(
                "Provide `name` (or `id`) to identify the MCP server.",
            ));
        }

        // Delete path: `server: null`
        if server_arg.is_null() {
            let (deleted_server, remaining) = {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                let conn = db.connection();
                let existing_list = SettingsStore::list_mcp_servers(conn)
                    .map_err(|err| McpToolError::internal(err.to_string()))?;
                let found = if let Some(ref id) = target_id {
                    existing_list.iter().find(|s| &s.id == id).cloned()
                } else {
                    let needle = top_name.as_deref().unwrap_or("").to_ascii_lowercase();
                    existing_list
                        .iter()
                        .find(|s| s.name.trim().to_ascii_lowercase() == needle)
                        .cloned()
                };
                let Some(deleted) = found else {
                    let label = target_id
                        .as_deref()
                        .or(top_name.as_deref())
                        .unwrap_or("unknown");
                    return Err(McpToolError::not_found(format!(
                        "MCP server `{label}` not found."
                    )));
                };
                SettingsStore::delete_mcp_server(conn, &deleted.id)
                    .map_err(|err| McpToolError::internal(err.to_string()))?;
                let remaining = SettingsStore::list_mcp_servers(conn)
                    .map_err(|err| McpToolError::internal(err.to_string()))?;
                (deleted, remaining)
            };
            return Ok(json!({
                "action": "deleted",
                "server": redact_mcp_server_json(&deleted_server),
                "servers": redacted_servers_list(&remaining),
                "hotReloadNote": HOT_RELOAD_NOTE,
            }));
        }

        let Some(server_obj) = server_arg.as_object() else {
            return Err(McpToolError::invalid(
                "Argument `server` must be an object or null.",
            ));
        };

        let server_inner_name = match server_obj.get("name") {
            None | Some(Value::Null) => None,
            Some(Value::String(raw)) => Some(validate_mcp_server_name(raw).map_err(McpToolError::invalid)?),
            Some(_) => {
                return Err(McpToolError::invalid("`server.name` must be a string."));
            }
        };
        let requested_enabled = match server_obj.get("enabled") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(value)) => Some(*value),
            Some(_) => {
                return Err(McpToolError::invalid("`server.enabled` must be a boolean."));
            }
        };
        let requested_transport = match server_obj.get("transport") {
            None | Some(Value::Null) => None,
            Some(value) => Some(parse_mcp_transport_arg(value)?),
        };

        let (action, saved, all_servers) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let existing_list = SettingsStore::list_mcp_servers(conn)
                .map_err(|err| McpToolError::internal(err.to_string()))?;
            let existing = if let Some(ref id) = target_id {
                existing_list.iter().find(|s| &s.id == id).cloned()
            } else {
                let needle = top_name.as_deref().unwrap_or("").to_ascii_lowercase();
                existing_list
                    .iter()
                    .find(|s| s.name.trim().to_ascii_lowercase() == needle)
                    .cloned()
            };

            let (action, record) = match existing {
                Some(mut current) => {
                    let desired_name = if let Some(inner) = server_inner_name {
                        Some(inner)
                    } else if target_id.is_some() {
                        match top_name {
                            Some(raw) => Some(
                                validate_mcp_server_name(&raw).map_err(McpToolError::invalid)?,
                            ),
                            None => None,
                        }
                    } else {
                        None
                    };
                    if let Some(name) = desired_name {
                        ensure_unique_mcp_server_name(&existing_list, &name, Some(&current.id))
                            .map_err(|msg| McpToolError::new("conflict", msg))?;
                        current.name = name;
                    }
                    if let Some(transport) = requested_transport {
                        current.transport =
                            restore_redacted_secrets(transport, Some(&current.transport))
                                .map_err(McpToolError::invalid)?;
                    }
                    if let Some(enabled) = requested_enabled {
                        current.enabled = enabled;
                    }
                    current.updated_at = IsoDateTime::now();
                    ("updated", current)
                }
                None => {
                    if let Some(id) = target_id {
                        return Err(McpToolError::not_found(format!(
                            "MCP server `{id}` not found."
                        )));
                    }
                    let raw_name = server_inner_name
                        .or(top_name)
                        .ok_or_else(|| {
                            McpToolError::invalid(
                                "Missing required `name` when creating a new MCP server.",
                            )
                        })?;
                    let name =
                        validate_mcp_server_name(&raw_name).map_err(McpToolError::invalid)?;
                    ensure_unique_mcp_server_name(&existing_list, &name, None)
                        .map_err(|msg| McpToolError::new("conflict", msg))?;
                    let transport = requested_transport.ok_or_else(|| {
                        McpToolError::invalid(
                            "Missing required `server.transport` when creating a new MCP server.",
                        )
                    })?;
                    let transport = restore_redacted_secrets(transport, None)
                        .map_err(McpToolError::invalid)?;
                    let now = IsoDateTime::now();
                    (
                        "created",
                        McpServerConfig {
                            id: format!("mcp_{}", uuid::Uuid::new_v4()),
                            name,
                            transport,
                            enabled: requested_enabled.unwrap_or(true),
                            created_at: now.clone(),
                            updated_at: now,
                        },
                    )
                }
            };

            SettingsStore::upsert_mcp_server(conn, &record)
                .map_err(|err| McpToolError::internal(err.to_string()))?;
            let all_servers = SettingsStore::list_mcp_servers(conn)
                .map_err(|err| McpToolError::internal(err.to_string()))?;
            (action, record, all_servers)
        };

        let mut response = json!({
            "action": action,
            "server": redact_mcp_server_json(&saved),
            "servers": redacted_servers_list(&all_servers),
            "hotReloadNote": HOT_RELOAD_NOTE,
        });
        if probe {
            let probe_result = probe_mcp_server(&saved, DEFAULT_MCP_PROBE_TIMEOUT).await;
            response["probeResult"] = serde_json::to_value(&probe_result)
                .map_err(|err| McpToolError::internal(err.to_string()))?;
        }
        Ok(response)
    }
}
