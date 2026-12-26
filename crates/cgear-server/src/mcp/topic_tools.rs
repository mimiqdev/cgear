//! Topic & Memory MCP tools for Topic Lead coordinators.

use super::*;
use cgear_contracts::{
    CommandId, CommandReceiptStatus, OrchestrationCommand, TopicId, TopicMemoryAuthor,
    TopicMemoryEntryId, TopicMemoryKind, TopicMemorySourceAnchor, TopicMemoryStatus,
};
use serde_json::{Value, json};

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_topic_get",
            "description": "Read the current Topic's metadata, full Brief markdown, bound projects, and memory count summary.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "topicId": {
                        "type": "string",
                        "description": "Optional Topic ID. Must match the Lead's own Topic if provided."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_memory_list",
            "description": "List memory entries for this Topic with optional status/kind filters and pagination.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "enum": ["active", "superseded", "all"],
                        "description": "Filter by memory status (default: active)."
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["decision", "constraint", "fact", "open_question"],
                        "description": "Optional filter by memory kind."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 200,
                        "description": "Maximum entries to return (default: 50)."
                    },
                    "offset": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Offset for pagination (default: 0)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_memory_get",
            "description": "Read a single Topic memory entry by entryId or slug, optionally including revision history.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "entryId": {
                        "type": "string",
                        "description": "Memory entry ID."
                    },
                    "slug": {
                        "type": "string",
                        "description": "Memory entry slug."
                    },
                    "includeHistory": {
                        "type": "boolean",
                        "description": "Include revision history records (default: false)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_memory_upsert",
            "description": "Create or update an unlocked Topic memory entry by slug (requires expectedRevision on update). Locked entries cannot be created or modified by Lead.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "slug": {
                        "type": "string",
                        "description": "Stable kebab-case slug identifying the memory entry."
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["decision", "constraint", "fact", "open_question"]
                    },
                    "content": {
                        "type": "string",
                        "description": "Markdown content of the memory entry."
                    },
                    "expectedRevision": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Required when updating an existing entry (optimistic lock)."
                    },
                    "eventDate": {
                        "type": "string",
                        "description": "Optional ISO date/timestamp anchoring when the event/fact occurred."
                    },
                    "reviewAfter": {
                        "type": "string",
                        "description": "Optional ISO date/timestamp when this memory should be reviewed."
                    },
                    "sourceAnchors": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "threadId": { "type": "string" },
                                "messageId": { "type": "string" },
                                "sentAt": { "type": "string" },
                                "timeZone": { "type": "string" }
                            },
                            "required": ["threadId", "sentAt"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["slug", "kind", "content"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_memory_supersede",
            "description": "Mark an existing unlocked Topic memory entry as superseded (requires expectedRevision). Locked entries cannot be superseded by Lead.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "entryId": {
                        "type": "string",
                        "description": "Memory entry ID to supersede."
                    },
                    "expectedRevision": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Expected current revision of the entry (optimistic lock)."
                    }
                },
                "required": ["entryId", "expectedRevision"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_thread_read",
            "description": "Read targeted history items from a thread within the current Topic (Lead or Topic Workers) by exact itemId, case-insensitive query, or cursor pagination strictly bounded by maxBytes. Does not consume delegated task notifications.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": {
                        "type": "string",
                        "description": "Target thread ID belonging to this Topic (Lead or Worker)."
                    },
                    "itemId": {
                        "type": "string",
                        "description": "Optional exact TurnItemId to fetch (e.g. from rollover <omitted_items>)."
                    },
                    "query": {
                        "type": "string",
                        "description": "Optional case-insensitive substring filter across item text."
                    },
                    "cursor": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Zero-based pagination offset into matched items."
                    },
                    "maxBytes": {
                        "type": "integer",
                        "minimum": 256,
                        "maximum": 24000,
                        "description": "Maximum total UTF-8 bytes of returned items (default 16000, max 24000)."
                    }
                },
                "required": ["threadId"],
                "additionalProperties": false
            }
        }),
    ]
}

fn require_topic_read_id(access: &ResolvedToolAccess) -> Result<TopicId, McpToolError> {
    match &access.role {
        ThreadToolRole::TopicLead { topic_id }
        | ThreadToolRole::TopicWorker { topic_id, .. } => Ok(topic_id.clone()),
        ThreadToolRole::BlindWorker | ThreadToolRole::Normal => Err(McpToolError::new(
            "tool_unavailable",
            "Topic read tools are only available to non-blind Topic Lead or Topic Worker sessions.",
        )),
    }
}

fn require_lead_topic_id(access: &ResolvedToolAccess) -> Result<TopicId, McpToolError> {
    match &access.role {
        ThreadToolRole::TopicLead { topic_id } => Ok(topic_id.clone()),
        ThreadToolRole::BlindWorker
        | ThreadToolRole::TopicWorker { .. }
        | ThreadToolRole::Normal => Err(McpToolError::new(
            "tool_unavailable",
            "Topic write tools are only available to Topic Lead sessions.",
        )),
    }
}

fn parse_memory_kind(raw: &str) -> Result<TopicMemoryKind, McpToolError> {
    match raw {
        "decision" => Ok(TopicMemoryKind::Decision),
        "constraint" => Ok(TopicMemoryKind::Constraint),
        "fact" => Ok(TopicMemoryKind::Fact),
        "open_question" => Ok(TopicMemoryKind::OpenQuestion),
        other => Err(McpToolError::invalid(format!(
            "invalid memory kind `{other}`"
        ))),
    }
}

fn parse_source_anchors(val: Option<&Value>) -> Result<Vec<TopicMemorySourceAnchor>, McpToolError> {
    let Some(v) = val else {
        return Ok(Vec::new());
    };
    serde_json::from_value(v.clone())
        .map_err(|e| McpToolError::invalid(format!("invalid sourceAnchors: {e}")))
}

impl OrchestratorMcpService {
    pub(super) fn cgear_topic_get(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_topic_read_id(access)?;
        if let Some(req_id) = args.get("topicId").and_then(Value::as_str)
            && req_id != topic_id.as_str()
        {
            return Err(McpToolError::new(
                "forbidden",
                format!("Topic Lead cannot access another Topic `{req_id}`."),
            ));
        }

        let detail = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_topic_detail(db.connection(), &topic_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::new("not_found", format!("Topic `{topic_id}` not found")))?
        };

        let active_count = detail
            .memory_entries
            .iter()
            .filter(|e| e.status == TopicMemoryStatus::Active)
            .count();
        let locked_count = detail
            .memory_entries
            .iter()
            .filter(|e| e.status == TopicMemoryStatus::Active && e.locked)
            .count();
        let superseded_count = detail
            .memory_entries
            .iter()
            .filter(|e| e.status == TopicMemoryStatus::Superseded)
            .count();

        Ok(json!({
            "topic": detail.topic,
            "briefMarkdown": detail.topic.brief_md,
            "projects": detail.topic.projects,
            "memorySummary": {
                "activeCount": active_count,
                "lockedCount": locked_count,
                "supersededCount": superseded_count,
                "totalCount": detail.memory_entries.len(),
            }
        }))
    }

    pub(super) fn cgear_topic_memory_list(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_topic_read_id(access)?;
        let status_filter = args
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("active");
        let kind_filter = match args.get("kind").and_then(Value::as_str) {
            Some(raw) => Some(parse_memory_kind(raw)?),
            None => None,
        };
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, 200) as usize;
        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;

        let detail = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_topic_detail(db.connection(), &topic_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::new("not_found", format!("Topic `{topic_id}` not found")))?
        };

        let filtered: Vec<_> = detail
            .memory_entries
            .into_iter()
            .filter(|e| match status_filter {
                "all" => true,
                "active" => e.status == TopicMemoryStatus::Active,
                "superseded" => e.status == TopicMemoryStatus::Superseded,
                _ => false,
            })
            .filter(|e| kind_filter.is_none_or(|k| e.kind == k))
            .collect();

        let total = filtered.len();
        let page: Vec<_> = filtered.into_iter().skip(offset).take(limit).collect();

        Ok(json!({
            "topicId": topic_id,
            "total": total,
            "offset": offset,
            "limit": limit,
            "entries": page,
        }))
    }

    pub(super) fn cgear_topic_memory_get(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_topic_read_id(access)?;
        let entry_id = args.get("entryId").and_then(Value::as_str);
        let slug = args.get("slug").and_then(Value::as_str);
        let include_history = args
            .get("includeHistory")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if entry_id.is_none() && slug.is_none() {
            return Err(McpToolError::invalid(
                "Either `entryId` or `slug` must be provided.",
            ));
        }

        let (entry, history) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let entry = if let Some(id) = entry_id {
                let entry_id_typed = TopicMemoryEntryId::new(id);
                ProjectionStore::get_topic_memory_entry(conn, &entry_id_typed)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .filter(|e| e.topic_id == topic_id)
            } else if let Some(s) = slug {
                ProjectionStore::get_topic_memory_entry_by_slug(conn, &topic_id, s)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
            } else {
                None
            };
            let entry = entry.ok_or_else(|| {
                McpToolError::new("not_found", "Topic memory entry not found")
            })?;
            let history = if include_history {
                Some(
                    ProjectionStore::list_topic_memory_history(conn, &entry.id)
                        .map_err(|e| McpToolError::internal(e.to_string()))?,
                )
            } else {
                None
            };
            (entry, history)
        };

        Ok(json!({
            "entry": entry,
            "history": history,
        }))
    }

    pub(super) async fn cgear_topic_memory_upsert(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_lead_topic_id(access)?;
        let slug = args
            .get("slug")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid("`slug` is required and must be non-empty"))?
            .to_owned();
        let kind = args
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| McpToolError::invalid("`kind` is required"))
            .and_then(parse_memory_kind)?;
        let content = args
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| McpToolError::invalid("`content` is required"))?
            .to_owned();
        let expected_revision = args.get("expectedRevision").and_then(Value::as_u64);
        let event_date = args
            .get("eventDate")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let review_after = args
            .get("reviewAfter")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let source_anchors = parse_source_anchors(args.get("sourceAnchors"))?;

        let receipt = self
            .orchestrator
            .dispatch(OrchestrationCommand::TopicMemoryUpsert {
                    command_id: CommandId::generate(),
                    topic_id: topic_id.clone(),
                    slug: slug.clone(),
                    kind,
                    content,
                    author: TopicMemoryAuthor::Lead,
                    locked: None,
                    expected_revision,
                    source_anchors,
                    event_date,
                    review_after,
                },
            )
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "rejected",
                receipt
                    .error
                    .unwrap_or_else(|| "Topic memory upsert rejected".to_owned()),
            ));
        }

        let entry = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_topic_memory_entry_by_slug(db.connection(), &topic_id, &slug)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        Ok(json!({ "entry": entry }))
    }

    pub(super) async fn cgear_topic_memory_supersede(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_lead_topic_id(access)?;
        let raw_entry_id = args
            .get("entryId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| McpToolError::invalid("`entryId` is required"))?;
        let expected_revision = args
            .get("expectedRevision")
            .and_then(Value::as_u64)
            .ok_or_else(|| McpToolError::invalid("`expectedRevision` is required"))?;
        let entry_id = TopicMemoryEntryId::new(raw_entry_id);

        let receipt = self
            .orchestrator
            .dispatch(OrchestrationCommand::TopicMemorySupersede {
                    command_id: CommandId::generate(),
                    topic_id,
                    entry_id: entry_id.clone(),
                    author: TopicMemoryAuthor::Lead,
                    expected_revision,
                },
            )
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "rejected",
                receipt
                    .error
                    .unwrap_or_else(|| "Topic memory supersede rejected".to_owned()),
            ));
        }
        let updated = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_topic_memory_entry(db.connection(), &entry_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        Ok(json!({ "action": "superseded", "entry": updated }))
    }

    pub(super) fn cgear_topic_thread_read(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_lead_topic_id(access)?;
        let thread_id_str = args
            .get("threadId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid("`threadId` is required"))?;
        let target_tid = ThreadId::new(thread_id_str.to_owned());
        let filter_item_id = args
            .get("itemId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let query_lower = args
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);
        let cursor = args
            .get("cursor")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let max_bytes = args
            .get("maxBytes")
            .and_then(Value::as_u64)
            .unwrap_or(16_000)
            .clamp(256, 24_000) as usize;

        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let conn = db.connection();

        let target_thread = ProjectionStore::get_thread_shell(conn, &target_tid)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::new("not_found", format!("Thread `{target_tid}` not found")))?;

        let caller_thread =
            ProjectionStore::get_thread_shell(conn, &self.scope.parent_thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::new("not_found", "Caller thread not found"))?;
        // Reuse the authoritative bidirectional visibility check (also blocks unlinked projects!).
        let visible =
            self.is_thread_visible_to_caller(conn, &caller_thread, &target_thread)?;
        if !visible {
            return Err(McpToolError::new(
                "forbidden",
                format!("Thread `{target_tid}` is not accessible to Topic `{topic_id}`."),
            ));
        }

        // Bounded SQLite reads excluding rewound turns (matching ProjectionStore::list_context_items):
        // exact single-row lookup when itemId is provided, otherwise bounded scan of up to 500 items.
        let raw_items: Vec<cgear_contracts::TurnItem> = if let Some(ref wanted_id) = filter_item_id {
            let mut stmt = conn
                .prepare(
                    "SELECT i.payload_json FROM turn_items i
                     LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
                     WHERE i.thread_id = ?1 AND i.id = ?2 AND b.rewound_to IS NULL
                     LIMIT 1",
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            stmt.query_map(
                rusqlite::params![target_tid.as_str(), wanted_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .filter_map(|r| r.ok())
            .filter_map(|s| serde_json::from_str::<cgear_contracts::TurnItem>(&s).ok())
            .collect()
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT i.payload_json FROM turn_items i
                     LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
                     WHERE i.thread_id = ?1 AND b.rewound_to IS NULL
                     ORDER BY i.ordinal DESC
                     LIMIT 500",
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let mut list: Vec<cgear_contracts::TurnItem> = stmt
                .query_map([target_tid.as_str()], |row| row.get::<_, String>(0))
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .filter_map(|r| r.ok())
                .filter_map(|s| serde_json::from_str::<cgear_contracts::TurnItem>(&s).ok())
                .collect();
            list.reverse();
            list
        };

        let mut matched: Vec<Value> = Vec::new();
        for item in raw_items {
            let (id_str, kind, role, text, created_at) = match &item {
                cgear_contracts::TurnItem::UserMessage {
                    id,
                    created_by,
                    text,
                    created_at,
                    ..
                } => (
                    id.as_str().to_owned(),
                    "user_message",
                    if *created_by == cgear_contracts::Actor::User {
                        "user"
                    } else {
                        "agent"
                    },
                    text.clone(),
                    created_at.as_str().to_owned(),
                ),
                cgear_contracts::TurnItem::AssistantMessage {
                    id,
                    text,
                    created_at,
                    ..
                } => (
                    id.as_str().to_owned(),
                    "assistant_message",
                    "assistant",
                    text.clone(),
                    created_at.as_str().to_owned(),
                ),
                cgear_contracts::TurnItem::Error {
                    id,
                    message,
                    created_at,
                    ..
                } => (
                    id.as_str().to_owned(),
                    "error",
                    "system",
                    message.clone(),
                    created_at.as_str().to_owned(),
                ),
                cgear_contracts::TurnItem::SecretRequest {
                    id,
                    label,
                    reason,
                    status,
                    created_at,
                    ..
                } => (
                    id.as_str().to_owned(),
                    "secret_request",
                    "system",
                    format!("[secret request: {label} ({status:?}) — {reason}]"),
                    created_at.as_str().to_owned(),
                ),
                _ => continue,
            };
            if let Some(ref q) = query_lower
                && !text.to_lowercase().contains(q)
            {
                continue;
            }
            matched.push(json!({
                "itemId": id_str,
                "kind": kind,
                "role": role,
                "text": text,
                "createdAt": created_at,
            }));
        }

        let total_matched = matched.len();
        let mut returned = Vec::new();
        let mut used_bytes = 2usize; // `[]` JSON array overhead
        let mut next_idx = cursor.min(total_matched);
        for mut entry in matched.into_iter().skip(cursor) {
            let comma = if returned.is_empty() { 0 } else { 1 };
            let mut serialized_len = serde_json::to_string(&entry).map(|s| s.len()).unwrap_or(0);
            if !returned.is_empty() && used_bytes + comma + serialized_len > max_bytes {
                break;
            }
            if returned.is_empty() && used_bytes + serialized_len > max_bytes {
                // Shrink single oversized item text until serialized JSON strictly fits `max_bytes`.
                if let Some(orig) = entry.get("text").and_then(Value::as_str).map(ToOwned::to_owned) {
                    let mut budget = max_bytes.saturating_sub(128).min(orig.len());
                    entry["truncated"] = json!(true);
                    loop {
                        let clipped = cgear_core::wake_budget::clip_ends_utf8(&orig, budget);
                        entry["text"] = json!(clipped);
                        serialized_len =
                            serde_json::to_string(&entry).map(|s| s.len()).unwrap_or(0);
                        if used_bytes + serialized_len <= max_bytes || budget == 0 {
                            break;
                        }
                        budget = budget.saturating_sub(((used_bytes + serialized_len) - max_bytes).max(16));
                    }
                }
            }
            used_bytes += comma + serialized_len;
            returned.push(entry);
            next_idx += 1;
        }
        let has_more = next_idx < total_matched;
        Ok(json!({
            "threadId": target_tid,
            "totalMatched": total_matched,
            "returnedCount": returned.len(),
            "cursor": cursor,
            "nextCursor": if has_more { Some(next_idx) } else { None },
            "hasMore": has_more,
            "items": returned,
        }))
    }
}
