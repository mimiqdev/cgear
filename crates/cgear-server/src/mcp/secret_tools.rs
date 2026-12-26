use std::time::Duration;

use cgear_contracts::{
    CommandId, CommandReceiptStatus, IsoDateTime, SecretDeliveryMode, SecretRequestStatus,
    TurnItemId,
};
use cgear_core::{ProjectionStore, orchestrator::check_handoff_mutation_lock};

use crate::auth::random_hex;
use crate::secret_requests::{
    DEFAULT_SECRET_TTL_SECONDS, MAX_SECRET_KIND_CHARS, MAX_SECRET_LABEL_CHARS,
    MAX_SECRET_PLACEHOLDER_CHARS, MAX_SECRET_REASON_CHARS, MAX_SECRET_TTL_SECONDS,
    MIN_SECRET_TTL_SECONDS, PendingSecretMetadata, SecretResolution, validate_secret_request_url,
};

use super::*;

pub(super) fn definitions() -> Vec<Value> {
    vec![json!({
        "name": "request_secret",
        "description": "Ask the user for a secret via a masked card. Defaults to delivery=\"file\" (0600 expiring file, returns filePath only).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "label": { "type": "string", "minLength": 1, "maxLength": MAX_SECRET_LABEL_CHARS },
                "reason": { "type": "string", "minLength": 1, "maxLength": MAX_SECRET_REASON_CHARS },
                "delivery": { "type": "string", "enum": ["file", "inline"], "default": "file" },
                "ttlSeconds": { "type": "integer", "minimum": MIN_SECRET_TTL_SECONDS, "maximum": MAX_SECRET_TTL_SECONDS, "default": DEFAULT_SECRET_TTL_SECONDS },
                "kind": { "type": "string", "maxLength": MAX_SECRET_KIND_CHARS },
                "placeholder": { "type": "string", "maxLength": MAX_SECRET_PLACEHOLDER_CHARS },
                "url": { "type": "string" }
            },
            "required": ["label", "reason"],
            "additionalProperties": false
        },
        "annotations": {
            "title": "Request a secret",
            "destructiveHint": false
        }
    })]
}

fn bounded_required_str(
    args: &Value,
    key: &str,
    max_chars: usize,
) -> Result<String, McpToolError> {
    let val = required_str(args, &[key])?;
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Err(McpToolError::invalid(format!(
            "`{key}` must be a non-empty string."
        )));
    }
    if trimmed.chars().count() > max_chars {
        return Err(McpToolError::invalid(format!(
            "`{key}` must be at most {max_chars} characters."
        )));
    }
    Ok(trimmed.to_owned())
}

fn bounded_optional_str(
    args: &Value,
    key: &str,
    max_chars: usize,
) -> Result<Option<String>, McpToolError> {
    let Some(val) = optional_str(args, &[key])? else {
        return Ok(None);
    };
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_chars {
        return Err(McpToolError::invalid(format!(
            "`{key}` must be at most {max_chars} characters."
        )));
    }
    Ok(Some(trimmed.to_owned()))
}

fn parse_delivery(args: &Value) -> Result<SecretDeliveryMode, McpToolError> {
    match optional_str(args, &["delivery"])? {
        None => Ok(SecretDeliveryMode::File),
        Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "file" => Ok(SecretDeliveryMode::File),
            "inline" => Ok(SecretDeliveryMode::Inline),
            other => Err(McpToolError::invalid(format!(
                "Invalid `delivery` value `{other}`; expected `file` or `inline`."
            ))),
        },
    }
}

fn parse_ttl_seconds(args: &Value) -> Result<u64, McpToolError> {
    let Some(raw) = arg_value(args, &["ttlSeconds", "ttl_seconds"]) else {
        return Ok(DEFAULT_SECRET_TTL_SECONDS);
    };
    if raw.is_null() {
        return Ok(DEFAULT_SECRET_TTL_SECONDS);
    }
    let Some(num) = raw.as_i64() else {
        return Err(McpToolError::invalid(
            "`ttlSeconds` must be an integer between 1 and 3600.",
        ));
    };
    if !(MIN_SECRET_TTL_SECONDS as i64..=MAX_SECRET_TTL_SECONDS as i64).contains(&num) {
        return Err(McpToolError::invalid(format!(
            "`ttlSeconds` must be between {MIN_SECRET_TTL_SECONDS} and {MAX_SECRET_TTL_SECONDS}."
        )));
    }
    Ok(num as u64)
}

impl OrchestratorMcpService {
    pub(super) async fn request_secret(&self, args: &Value) -> Result<Value, McpToolError> {
        let manager = self
            .secret_requests
            .as_ref()
            .ok_or_else(|| McpToolError::internal("Secret request manager is not configured."))?
            .clone();

        let label = bounded_required_str(args, "label", MAX_SECRET_LABEL_CHARS)?;
        let reason = bounded_required_str(args, "reason", MAX_SECRET_REASON_CHARS)?;
        let delivery = parse_delivery(args)?;
        let ttl_seconds = parse_ttl_seconds(args)?;
        let kind = bounded_optional_str(args, "kind", MAX_SECRET_KIND_CHARS)?;
        let placeholder = bounded_optional_str(args, "placeholder", MAX_SECRET_PLACEHOLDER_CHARS)?;
        let url = match optional_str(args, &["url"])? {
            Some(raw) => Some(
                validate_secret_request_url(&raw)
                    .map_err(McpToolError::invalid)?,
            ),
            None => None,
        };

        let thread_id = self.scope.parent_thread_id.clone();
        let run_id = self.scope.parent_run_id.clone();

        // Require live caller on a non-archived, non-handoff-locked thread.
        {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let thread = ProjectionStore::get_thread_shell(conn, &thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
            if thread.archived_at.is_some() {
                return Err(McpToolError::forbidden(
                    "Cannot request a secret on an archived thread.",
                ));
            }
            if let Some(lock_reason) = check_handoff_mutation_lock(&thread) {
                return Err(McpToolError::new("handoff_locked", lock_reason));
            }
            if delivery == SecretDeliveryMode::Inline {
                let is_topic_lead =
                    ProjectionStore::get_topic_by_lead_thread_id(conn, &thread_id)
                        .map_err(|e| McpToolError::internal(e.to_string()))?
                        .is_some();
                let is_topic_worker = thread
                    .lineage
                    .parent_thread_id
                    .as_ref()
                    .and_then(|pid| {
                        ProjectionStore::get_topic_by_lead_thread_id(conn, pid)
                            .ok()
                            .flatten()
                    })
                    .is_some()
                    || thread
                        .link_origin
                        .as_ref()
                        .and_then(|o| o.source_topic_id.as_ref())
                        .is_some();
                if is_topic_lead || is_topic_worker {
                    return Err(McpToolError::forbidden(
                        "Inline secret delivery is disabled for Topic sessions; use `delivery: \"file\"` instead.",
                    ));
                }
            }
            let run = ProjectionStore::get_run(conn, &run_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::forbidden("Calling run no longer exists."))?;
            if run.status.is_terminal() {
                return Err(McpToolError::forbidden(
                    "Cannot request a secret from a completed run.",
                ));
            }
        }

        let request_id = format!("sec_{}", random_hex(12));
        let turn_item_id = TurnItemId::new(format!("turn-item:secret:{request_id}"));
        let meta = PendingSecretMetadata {
            request_id: request_id.clone(),
            turn_item_id,
            thread_id,
            run_id: Some(run_id),
            label,
            reason,
            kind,
            delivery,
            placeholder,
            url,
            ttl_seconds,
        };

        // Persist metadata-only pending card before waiting so all connected UIs render it immediately.
        let open_receipt = self
            .orchestrator
            .dispatch(meta.record_command(
                CommandId::new(format!("secret-request:{request_id}:pending")),
                SecretRequestStatus::Pending,
                None,
            ))
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        if open_receipt.status != CommandReceiptStatus::Accepted {
            return Err(McpToolError::new(
                "secret_request_rejected",
                open_receipt
                    .error
                    .unwrap_or_else(|| "Failed to create secret request card.".to_owned()),
            ));
        }

        let (mut guard, rx) = manager.register(meta.clone(), self.orchestrator.clone());

        match tokio::time::timeout(Duration::from_secs(ttl_seconds), rx).await {
            Ok(Ok(SecretResolution::SavedFile {
                file_path,
                expires_at,
            })) => {
                guard.disarm();
                Ok(json!({
                    "status": "saved",
                    "delivery": "file",
                    "requestId": request_id,
                    "filePath": file_path.to_string_lossy(),
                    "ttlSeconds": ttl_seconds,
                    "expiresAt": expires_at,
                }))
            }
            Ok(Ok(SecretResolution::SavedInline { value })) => {
                guard.disarm();
                Ok(json!({
                    "status": "saved",
                    "delivery": "inline",
                    "requestId": request_id,
                    "value": value,
                    "ttlSeconds": ttl_seconds,
                }))
            }
            Ok(Ok(SecretResolution::Declined)) => {
                guard.disarm();
                Ok(json!({
                    "status": "declined",
                    "requestId": request_id,
                    "message": "User declined the secret request.",
                }))
            }
            Ok(Err(_dropped)) => {
                guard.disarm();
                let _ = self
                    .orchestrator
                    .dispatch(meta.record_command(
                        CommandId::new(format!("secret-request:{request_id}:cancelled")),
                        SecretRequestStatus::Cancelled,
                        Some(IsoDateTime::now()),
                    ))
                    .await;
                Ok(json!({
                    "status": "cancelled",
                    "requestId": request_id,
                    "message": "Secret request was cancelled.",
                }))
            }
            Err(_elapsed) => {
                let still_pending = manager.take_pending(&request_id).is_some();
                guard.disarm();
                if still_pending {
                    let _ = self
                        .orchestrator
                        .dispatch(meta.record_command(
                            CommandId::new(format!("secret-request:{request_id}:expired")),
                            SecretRequestStatus::Expired,
                            Some(IsoDateTime::now()),
                        ))
                        .await;
                }
                Ok(json!({
                    "status": "expired",
                    "requestId": request_id,
                    "ttlSeconds": ttl_seconds,
                    "message": "Secret request expired before the user responded.",
                }))
            }
        }
    }
}
