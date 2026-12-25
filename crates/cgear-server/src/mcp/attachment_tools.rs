//! Deferred agent attachment MCP tools (`cgear_attachment_*`, `cgear_thread_send_attachments`).
//!
//! Aligned with upstream T3 Code's `apps/server/src/mcp/toolkits/attachment/`, adapted for
//! C-Gear's `AttachmentStore` and direct-IP `/api/attachments` endpoint.

use std::fs;
use std::path::Path;

use cgear_contracts::{
    Actor, ChatAttachment, CommandId, CommandReceiptStatus, CreationSource,
    OrchestrationCommand, RunId, ThreadId, ThreadStatus,
};
use cgear_core::{AttachmentStore, MAX_ATTACHMENT_BYTES, is_valid_attachment_id};
use serde_json::{Value, json};

use super::*;

pub const MAX_ATTACHMENTS_PER_SEND: usize = 8;
pub const MAX_ATTACHMENT_MESSAGE_CHARS: usize = 120_000;

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_attachment_prepare_upload",
            "description": "Reserve an attachment ID for POST to `relativeUrl` (`/api/attachments`), or upload directly via `dataBase64` or a jailed workspace `filePath`. Send via `cgear_thread_send_attachments`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "upload": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "mimeType": { "type": "string" },
                            "sizeBytes": { "type": "integer", "minimum": 1 }
                        },
                        "required": ["name", "sizeBytes"],
                        "additionalProperties": false
                    },
                    "name": { "type": "string" },
                    "mimeType": { "type": "string" },
                    "sizeBytes": { "type": "integer", "minimum": 1 },
                    "dataBase64": { "type": "string", "description": "Optional base64 bytes (or data URL) to store immediately without a separate HTTP POST." },
                    "filePath": { "type": "string", "description": "Optional workspace-relative or jailed absolute path inside the calling thread's workspace root to store immediately." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Prepare attachment upload",
                "readOnlyHint": false,
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_attachment_discard",
            "description": "Discard a pending or unreferenced attachment from AttachmentStore by `attachmentId` (rejects invalid IDs and already-sent attachments).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "attachmentId": { "type": "string" }
                },
                "required": ["attachmentId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Discard attachment",
                "readOnlyHint": false,
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_send_attachments",
            "description": "Send a message with 1..8 stored attachments (`attachmentId`s in AttachmentStore) to a target thread within mode limits. Retry with the same `clientRequestId`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "clientRequestId": { "type": "string" },
                    "message": { "type": "string", "maxLength": MAX_ATTACHMENT_MESSAGE_CHARS },
                    "mode": { "type": "string", "enum": ["auto", "queue", "restart"] },
                    "attachments": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_ATTACHMENTS_PER_SEND,
                        "items": {
                            "oneOf": [
                                { "type": "string" },
                                {
                                    "type": "object",
                                    "properties": {
                                        "id": { "type": "string" },
                                        "attachmentId": { "type": "string" },
                                        "name": { "type": "string" },
                                        "mimeType": { "type": "string" },
                                        "sizeBytes": { "type": "integer", "minimum": 1 }
                                    },
                                    "additionalProperties": false
                                }
                            ]
                        }
                    }
                },
                "required": ["attachments"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Send attachments to thread",
                "readOnlyHint": false,
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
    ]
}

fn require_attachment_store(svc: &OrchestratorMcpService) -> Result<&AttachmentStore, McpToolError> {
    svc.attachment_store
        .as_deref()
        .ok_or_else(|| McpToolError::internal("AttachmentStore is not configured."))
}

fn parse_prepare_field_str(args: &Value, keys: &[&str]) -> Result<Option<String>, McpToolError> {
    if let Some(val) = optional_str(args, keys)? {
        return Ok(Some(val));
    }
    if let Some(upload) = args.get("upload").and_then(Value::as_object) {
        for key in keys {
            if let Some(raw) = upload.get(*key) {
                if raw.is_null() {
                    continue;
                }
                let s = raw
                    .as_str()
                    .ok_or_else(|| McpToolError::invalid(format!("`upload.{key}` must be a string.")))?;
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Ok(Some(trimmed.to_owned()));
                }
            }
        }
    }
    Ok(None)
}

fn parse_prepare_size_bytes(args: &Value) -> Result<Option<u64>, McpToolError> {
    if let Some(val) = optional_u64(args, &["sizeBytes", "size_bytes"])? {
        return Ok(Some(val));
    }
    if let Some(upload) = args.get("upload").and_then(Value::as_object) {
        for key in ["sizeBytes", "size_bytes"] {
            if let Some(raw) = upload.get(key) {
                if raw.is_null() {
                    continue;
                }
                let n = raw.as_u64().ok_or_else(|| {
                    McpToolError::invalid(format!("`upload.{key}` must be a positive integer."))
                })?;
                return Ok(Some(n));
            }
        }
    }
    Ok(None)
}

fn resolve_jailed_workspace_file(workspace_root: &str, raw_path: &str) -> Result<std::path::PathBuf, McpToolError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(McpToolError::invalid("`filePath` must be a non-empty valid path."));
    }
    let root = fs::canonicalize(workspace_root).map_err(|err| {
        McpToolError::invalid(format!("Workspace root `{workspace_root}` is unavailable: {err}"))
    })?;
    let candidate = if Path::new(trimmed).is_absolute() {
        Path::new(trimmed).to_path_buf()
    } else {
        root.join(trimmed)
    };
    let canonical = fs::canonicalize(&candidate).map_err(|err| {
        McpToolError::invalid(format!("Attachment file `{trimmed}` is unavailable: {err}"))
    })?;
    if !canonical.starts_with(&root) {
        return Err(McpToolError::forbidden(
            "Attachment `filePath` escapes the calling thread's workspace root.",
        ));
    }
    let meta = fs::metadata(&canonical)
        .map_err(|err| McpToolError::invalid(format!("Cannot inspect `{trimmed}`: {err}")))?;
    if !meta.is_file() {
        return Err(McpToolError::invalid(format!(
            "Attachment `{trimmed}` is not a regular file."
        )));
    }
    if meta.len() == 0 {
        return Err(McpToolError::invalid(format!(
            "Attachment `{trimmed}` is empty."
        )));
    }
    if meta.len() > MAX_ATTACHMENT_BYTES as u64 {
        return Err(McpToolError::invalid(format!(
            "Attachment `{trimmed}` exceeds maximum allowed size of {MAX_ATTACHMENT_BYTES} bytes."
        )));
    }
    Ok(canonical)
}

fn attachment_is_referenced_in_db(
    orchestrator: &Orchestrator,
    attachment_id: &str,
) -> Result<bool, McpToolError> {
    let db = orchestrator
        .db()
        .lock()
        .map_err(|_| McpToolError::internal("database lock poisoned"))?;
    let exists: bool = db
        .connection()
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM runs
                WHERE attachments_json IS NOT NULL
                  AND attachments_json != ''
                  AND EXISTS (
                      SELECT 1 FROM json_each(runs.attachments_json)
                      WHERE json_extract(value, '$.id') = ?1
                  )
            )",
            [attachment_id],
            |row| row.get(0),
        )
        .map_err(|err| McpToolError::internal(format!("Failed to check attachment references: {err}")))?;
    Ok(exists)
}

fn parse_attachment_requests(
    args: &Value,
) -> Result<Vec<(String, Option<String>, Option<String>)>, McpToolError> {
    let raw_list = args
        .get("attachments")
        .and_then(Value::as_array)
        .ok_or_else(|| McpToolError::invalid("Missing required array argument `attachments`."))?;
    if raw_list.is_empty() {
        return Err(McpToolError::invalid("`attachments` must include at least 1 item."));
    }
    if raw_list.len() > MAX_ATTACHMENTS_PER_SEND {
        return Err(McpToolError::invalid(format!(
            "`attachments` exceeds the maximum of {MAX_ATTACHMENTS_PER_SEND} items per send."
        )));
    }
    let mut parsed = Vec::with_capacity(raw_list.len());
    for (idx, item) in raw_list.iter().enumerate() {
        if let Some(id_str) = item.as_str() {
            let trimmed = id_str.trim();
            if !is_valid_attachment_id(trimmed) {
                return Err(McpToolError::invalid(format!(
                    "Invalid attachment ID at `attachments[{idx}]`."
                )));
            }
            parsed.push((trimmed.to_owned(), None, None));
            continue;
        }
        let Some(obj) = item.as_object() else {
            return Err(McpToolError::invalid(format!(
                "`attachments[{idx}]` must be an attachmentId string or object."
            )));
        };
        let id = obj
            .get("attachmentId")
            .or_else(|| obj.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !is_valid_attachment_id(id) {
            return Err(McpToolError::invalid(format!(
                "Invalid or missing attachment ID at `attachments[{idx}]`."
            )));
        }
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let mime_type = obj
            .get("mimeType")
            .or_else(|| obj.get("mime_type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        parsed.push((id.to_owned(), name, mime_type));
    }
    Ok(parsed)
}

fn stable_attachment_send_ids(
    scope: &McpRunScope,
    target_thread_id: &ThreadId,
    client_request_id: &str,
    message: &str,
    attachment_ids: &[String],
) -> (CommandId, RunId) {
    let key = serde_json::json!([
        scope.parent_thread_id.as_str(),
        "thread-send-attachments",
        client_request_id,
        target_thread_id.as_str(),
        message,
        attachment_ids,
    ])
    .to_string();
    let digest = sha256_hex(&key);
    let short = &digest[..24];
    (
        CommandId::new(format!("cmd-att-{short}")),
        RunId::new(format!("run-att-{short}")),
    )
}

impl OrchestratorMcpService {
    pub(super) async fn cgear_attachment_prepare_upload(
        &self,
        args: &Value,
    ) -> Result<Value, McpToolError> {
        let caller = self.parent_thread()?;
        let store = require_attachment_store(self)?;

        let data_base64 = optional_str(args, &["dataBase64", "data_base64"])?;
        let file_path = optional_str(args, &["filePath", "file_path"])?;
        if data_base64.is_some() && file_path.is_some() {
            return Err(McpToolError::invalid(
                "Pass at most one of `dataBase64` or `filePath`, not both.",
            ));
        }

        let name_opt = parse_prepare_field_str(args, &["name"])?;
        let mime_type = parse_prepare_field_str(args, &["mimeType", "mime_type"])?.unwrap_or_default();
        let size_opt = parse_prepare_size_bytes(args)?;

        if let Some(raw_b64) = data_base64 {
            let name = name_opt
                .ok_or_else(|| McpToolError::invalid("Missing required string argument `name`."))?;
            let store_clone = store.clone();
            let mime_clone = mime_type.clone();
            let saved = tokio::task::spawn_blocking(move || {
                store_clone.save_base64(&name, &mime_clone, &raw_b64)
            })
            .await
            .map_err(|err| McpToolError::internal(format!("attachment worker panicked: {err}")))?
            .map_err(|err| McpToolError::invalid(err.to_string()))?;
            let size = saved.size_bytes.unwrap_or(0);
            return Ok(json!({
                "attachmentId": saved.id,
                "relativeUrl": format!("/api/attachments/{}", saved.id),
                "maxBytes": MAX_ATTACHMENT_BYTES,
                "name": saved.name,
                "mimeType": saved.mime_type,
                "sizeBytes": size,
                "uploaded": true,
                "attachment": saved,
            }));
        }

        if let Some(raw_path) = file_path {
            let workspace_root = self.resolve_workspace_root_for_mcp(&caller.id)?;
            let resolved = resolve_jailed_workspace_file(&workspace_root, &raw_path)?;
            let inferred_name = resolved
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment")
                .to_owned();
            let name = name_opt.unwrap_or(inferred_name);
            let store_clone = store.clone();
            let mime_clone = mime_type.clone();
            let saved = tokio::task::spawn_blocking(move || -> anyhow::Result<ChatAttachment> {
                let bytes = fs::read(&resolved)?;
                store_clone.save_bytes(&name, &mime_clone, &bytes)
            })
            .await
            .map_err(|err| McpToolError::internal(format!("attachment worker panicked: {err}")))?
            .map_err(|err| McpToolError::invalid(err.to_string()))?;
            let size = saved.size_bytes.unwrap_or(0);
            return Ok(json!({
                "attachmentId": saved.id,
                "relativeUrl": format!("/api/attachments/{}", saved.id),
                "maxBytes": MAX_ATTACHMENT_BYTES,
                "name": saved.name,
                "mimeType": saved.mime_type,
                "sizeBytes": size,
                "uploaded": true,
                "attachment": saved,
            }));
        }

        let name = name_opt
            .ok_or_else(|| McpToolError::invalid("Missing required string argument `name`."))?;
        let size_bytes = size_opt
            .ok_or_else(|| McpToolError::invalid("Missing required positive integer `sizeBytes`."))?;
        let reserved = store
            .reserve_upload(
                &name,
                &mime_type,
                size_bytes,
                Some(self.scope.parent_thread_id.to_string()),
            )
            .map_err(|err| McpToolError::invalid(err.to_string()))?;

        Ok(json!({
            "attachmentId": reserved.id,
            "relativeUrl": "/api/attachments",
            "maxBytes": MAX_ATTACHMENT_BYTES,
            "name": reserved.name,
            "mimeType": reserved.mime_type,
            "sizeBytes": reserved.size_bytes,
            "uploaded": false,
        }))
    }

    pub(super) async fn cgear_attachment_discard(
        &self,
        args: &Value,
    ) -> Result<Value, McpToolError> {
        let _caller = self.parent_thread()?;
        let store = require_attachment_store(self)?;
        let attachment_id = required_str(args, &["attachmentId", "attachment_id"])?;
        if !is_valid_attachment_id(&attachment_id) {
            return Err(McpToolError::invalid(format!(
                "Invalid attachment id `{attachment_id}`."
            )));
        }
        if let Some(pending) = store.get_pending_upload(&attachment_id) {
            if let Some(owner) = pending.owner_thread_id.as_deref() {
                if owner != self.scope.parent_thread_id.as_str() {
                    return Err(McpToolError::forbidden(
                        "Only the thread that prepared a pending upload can discard it.",
                    ));
                }
            }
        }
        if attachment_is_referenced_in_db(&self.orchestrator, &attachment_id)? {
            return Err(McpToolError::invalid(format!(
                "Attachment `{attachment_id}` has already been sent to a thread and cannot be discarded."
            )));
        }
        let store_clone = store.clone();
        let id_clone = attachment_id.clone();
        let discarded = tokio::task::spawn_blocking(move || store_clone.delete(&id_clone))
            .await
            .map_err(|err| McpToolError::internal(format!("attachment worker panicked: {err}")))?
            .map_err(|err| McpToolError::invalid(err.to_string()))?;

        Ok(json!({
            "attachmentId": attachment_id,
            "discarded": discarded,
        }))
    }

    pub(super) async fn cgear_thread_send_attachments(
        &self,
        args: &Value,
    ) -> Result<Value, McpToolError> {
        let caller = self.parent_thread()?;
        let store = require_attachment_store(self)?;

        if caller.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Cannot send attachments from a fenced peer link.",
            ));
        }

        let target_thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&target_thread_id)?;

        let target = self
            .orchestrator
            .get_thread_shell(&target_thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {target_thread_id} not found.")))?;

        if target.archived_at.is_some() {
            return Err(McpToolError::invalid(
                "Unarchive the target thread before sending attachments.",
            ));
        }
        if target.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Cannot send attachments to a fenced peer link thread.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&target) {
            return Err(McpToolError::forbidden(reason));
        }

        let message = optional_str(args, &["message", "text"])?.unwrap_or_default();
        if message.chars().count() > MAX_ATTACHMENT_MESSAGE_CHARS {
            return Err(McpToolError::invalid(format!(
                "`message` exceeds maximum length of {MAX_ATTACHMENT_MESSAGE_CHARS} characters."
            )));
        }
        let mode = optional_str(args, &["mode"])?.unwrap_or_else(|| "auto".to_owned());
        if !matches!(mode.as_str(), "auto" | "queue" | "restart") {
            return Err(McpToolError::invalid(format!(
                "Unknown send mode `{mode}`; expected auto, queue, or restart."
            )));
        }
        let client_request_id =
            optional_str(args, &["clientRequestId", "client_request_id", "requestId"])?;

        let requested = parse_attachment_requests(args)?;
        let mut resolved_attachments = Vec::with_capacity(requested.len());
        let mut id_list = Vec::with_capacity(requested.len());

        for (id, opt_name, opt_mime) in requested {
            let meta = store
                .metadata(&id)
                .map_err(|err| McpToolError::invalid(err.to_string()))?;
            let Some((size_bytes, stored_mime)) = meta else {
                return Err(McpToolError::invalid(format!(
                    "Attachment `{id}` was not found in AttachmentStore. Upload its bytes before sending."
                )));
            };
            let pending = store.get_pending_upload(&id);
            let name = opt_name
                .or_else(|| pending.as_ref().map(|p| p.name.clone()))
                .unwrap_or_else(|| id.clone());
            let mime_type = opt_mime.unwrap_or(stored_mime);
            id_list.push(id.clone());
            resolved_attachments.push(ChatAttachment {
                id,
                name,
                mime_type,
                data_base64: None,
                file_path: None,
                size_bytes: Some(size_bytes),
            });
        }

        let (command_id, run_id) = match client_request_id.as_deref() {
            Some(key) => stable_attachment_send_ids(
                &self.scope,
                &target_thread_id,
                key,
                &message,
                &id_list,
            ),
            None => (CommandId::generate(), RunId::generate()),
        };

        let active_run = target.active_run_id.clone().filter(|_| {
            matches!(
                target.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            )
        });
        let restart_active = mode == "restart";
        let queue_if_running =
            !restart_active && (mode == "queue" || (mode == "auto" && active_run.is_some()));

        let ceiling = self.scope.effective_runtime_mode;
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::RunSendMessage {
                    command_id: command_id.clone(),
                    thread_id: target_thread_id.clone(),
                    run_id: run_id.clone(),
                    text: message,
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Mcp,
                    sender_thread_id: Some(self.scope.parent_thread_id.clone()),
                    model_selection: None,
                    queue_if_running,
                    fresh_context: false,
                    restart_active,
                    attachments: resolved_attachments.clone(),
                    output_schema: None,
                },
                ceiling,
            )
            .await
            .map_err(|err| McpToolError::new("orchestration_error", err.to_string()))?;

        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "send attachments rejected".to_owned()),
            ));
        }

        for id in &id_list {
            let _ = store.take_pending_upload(id);
        }

        Ok(json!({
            "threadId": target_thread_id,
            "runId": run_id,
            "commandId": receipt.command_id,
            "mode": mode,
            "queued": queue_if_running && active_run.is_some(),
            "attachmentCount": resolved_attachments.len(),
            "attachmentIds": id_list,
            "status": receipt.status,
        }))
    }
}
