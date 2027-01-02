//! Topic & Memory MCP tools for Topic Lead coordinators.

use super::*;
use cgear_contracts::{
    CommandId, CommandReceiptStatus, OrchestrationCommand, TopicId, TopicMemoryAuthor,
    TopicMemoryEntry, TopicMemoryEntryId, TopicMemoryInjectionScope, TopicMemoryKind, TopicMemorySourceAnchor, TopicMemoryStatus,
};
use cgear_core::projection::topic_recall::{MemorySearch, ThreadSearch};
use serde_json::{Value, json};

#[path = "topic_tools/history.rs"]
mod history;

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
            "description": "List this Topic's memory with summary and injectionScope. Optional keywords rank matching slugs, summaries and content by BM25 before pagination.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "maxLength": 1024, "description": "All keywords must match. FTS operators are literal text." },
                    "scope": { "type": "string", "enum": ["all", "topic", "project"], "description": "All visible entries (default), Topic-wide only, or project-scoped only." },
                    "injectionScope": { "type": "string", "enum": ["always", "on_demand", "lead_only"] },
                    "needsReview": { "type": "boolean", "description": "True for entries whose reviewAfter has arrived, false for all others." },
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
                    "summary": {
                        "type": "string", "maxLength": 120,
                        "description": "One-line index summary. Defaults to the first line of content."
                    },
                    "injectionScope": {
                        "type": "string", "enum": ["always", "on_demand", "lead_only"],
                        "description": "Always include the body, index for Lead and normal Workers (default), or index for Lead only. Omit on update to retain scope."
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
                    },
                    "projectId": {
                        "type": "string",
                        "description": "Optional bound project this entry applies to. Workers in other projects never receive it. Omit for a Topic-wide entry; an update without it makes the entry Topic-wide."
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
            "name": "cgear_topic_thread_find",
            "description": "Find threads in this Topic, including archived threads by default. Workers search their own bound project. Combine filters to narrow results. Leads can follow up with cgear_topic_thread_read.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "maxLength": 1024, "description": "BM25 keywords in a title, linked Issue or PR, delegated summary or finished assistant message. Operators are literal text." },
                    "filePath": { "type": "string", "description": "Repository path recorded in tool inputs, including file changes." },
                    "issueNumber": { "type": "integer", "minimum": 1 },
                    "prNumber": { "type": "integer", "minimum": 1 },
                    "includeArchived": { "type": "boolean", "default": true },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 25, "default": 10 }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_thread_read",
            "description": "Read messages, errors and secret-request metadata from a thread within the current Topic (Lead or Topic Workers), bounded by maxBytes. Without itemId it pages from newest to oldest (items inside a page are chronological), optionally filtered by query; while hasMore is true, call again with nextCursor, even when a page is empty, because older history is still unsearched. With itemId it returns that item plus optional before/after neighbors (for example a proposal and the reply that rejected it), with olderCursor/newerCursor to continue from the window. Does not consume delegated task notifications.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": {
                        "type": "string",
                        "description": "Target thread ID belonging to this Topic (Lead or Worker)."
                    },
                    "itemId": {
                        "type": "string",
                        "description": "Optional exact TurnItemId to fetch (e.g. a search hit or from rollover <omitted_items>). Cannot be combined with query or cursor."
                    },
                    "before": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10,
                        "description": "With itemId: number of preceding items to include (default 0)."
                    },
                    "after": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10,
                        "description": "With itemId: number of following items to include (default 0)."
                    },
                    "query": {
                        "type": "string",
                        "description": "Optional case-insensitive substring filter across item text."
                    },
                    "cursor": {
                        "type": "string",
                        "description": "A nextCursor, olderCursor or newerCursor returned for this threadId. It fixes the direction and the history snapshot, so items appended meanwhile do not shift pages."
                    },
                    "maxBytes": {
                        "type": "integer",
                        "minimum": 256,
                        "maximum": 24000,
                        "description": "Maximum serialized bytes of the returned items array (default 16000). Values outside 256-24000 are rejected. Clipped items keep their start and end and carry truncated: true."
                    }
                },
                "required": ["threadId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_ask",
            "description": "Ask another Topic's Lead in the same environment a read-only question and receive a bounded attributed summary back in this Topic's timeline. Requires prior user approval for the target Topic; never exposes raw target Memory, scratch directories, or transcripts; counts against this Topic's auto-turn budget.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "targetTopicId": {
                        "type": "string",
                        "description": "ID of the target Topic in the same environment."
                    },
                    "question": {
                        "type": "string",
                        "description": "Concise question for the target Topic's Lead (max 4000 UTF-8 bytes)."
                    }
                },
                "required": ["targetTopicId", "question"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_topic_handoff",
            "description": "Hand off an executable task with provenance and automatic reply to another Topic's Lead in the same environment. Requires separate write approval per target Topic (distinct from read-only cgear_topic_ask); enforces hop depth and cycle guards; counts against this Topic's auto-turn budget; auto-replies back to this Topic without bypassing human acceptance.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "targetTopicId": {
                        "type": "string",
                        "description": "ID of the target Topic in the same environment."
                    },
                    "taskBrief": {
                        "type": "string",
                        "description": "Trimmed, sanitized task context for the target Topic (max 8000 UTF-8 bytes)."
                    },
                    "expectedOutput": {
                        "type": "string",
                        "description": "Concrete expected deliverable or outcome (max 2000 UTF-8 bytes)."
                    },
                    "senderAgent": {
                        "type": "string",
                        "description": "Optional sender label/role shown in handoff cards (default: Lead)."
                    },
                    "deliverables": {
                        "type": "array",
                        "description": "Optional reference deliverables attached with source Topic provenance.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": { "type": "string" },
                                "reference": { "type": "string" }
                            },
                            "required": ["label", "reference"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["targetTopicId", "taskBrief", "expectedOutput"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cgear_task_context_get",
            "description": "Read the delegation context C-Gear attached to this Worker's task: the user's messages behind it and the Topic constraints it must follow, at the revisions used. Without itemId, slug or brief it returns an index with byte sizes, retention-cap truncation info (`omittedCorrectionCount`, `sourcesTruncated`), and any requirements that changed since (stale). With one of them it returns that retained text in full, paged by offset. Only reads this thread's own tasks.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": {
                        "type": "string",
                        "description": "Optional task ID; defaults to the latest task this thread ran."
                    },
                    "itemId": {
                        "type": "string",
                        "description": "Return the full text of this source message."
                    },
                    "slug": {
                        "type": "string",
                        "description": "Return the retained body or on-demand summary. Use cgear_topic_memory_get for an indexed body."
                    },
                    "brief": {
                        "type": "boolean",
                        "description": "Return the full Topic Brief the context used."
                    },
                    "offset": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Byte offset into the text (default 0); use nextOffset to continue."
                    },
                    "maxBytes": {
                        "type": "integer",
                        "minimum": 256,
                        "maximum": 24000,
                        "description": "Maximum text bytes to return (default 16000)."
                    }
                },
                "additionalProperties": false
            }
        }),
    ]
}

fn recall_query(args: &Value) -> Result<Option<String>, McpToolError> {
    let query = optional_str(args, &["query"])?;
    if let Some(q) = &query
        && (q.contains('\0') || q.chars().count() > 1024)
    {
        return Err(McpToolError::invalid(
            "Use at most 1024 characters without NUL in `query`.",
        ));
    }
    Ok(query)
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

fn injection_scope(args: &Value) -> Result<Option<TopicMemoryInjectionScope>, McpToolError> {
    args.get("injectionScope")
        .map(|value| serde_json::from_value(value.clone())
            .map_err(|_| McpToolError::invalid("Use always, on_demand or lead_only for injectionScope.")))
        .transpose()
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

        let mut detail = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_topic_detail(db.connection(), &topic_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::new("not_found", format!("Topic `{topic_id}` not found")))?
        };

        if matches!(access.role, ThreadToolRole::TopicWorker { .. }) {
            detail.memory_entries.retain(|e| e.injection_scope != TopicMemoryInjectionScope::LeadOnly);
        }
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

        let mut groups = json!(detail.candidate_groups);
        if !matches!(access.role, ThreadToolRole::TopicLead { .. }) {
            for group in groups.as_array_mut().unwrap() {
                for entry in group["entries"].as_array_mut().unwrap() {
                    if let Some(result) = entry["verifyResult"].as_object_mut() {
                        result.remove("output");
                    }
                }
            }
        }
        Ok(json!({
            "topic": detail.topic,
            "candidateGroups": groups,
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

    pub(super) fn cgear_topic_thread_find(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_topic_read_id(access)?;
        let query = recall_query(args)?;
        let path = optional_str(args, &["filePath"])?;
        let file_path = path.as_deref().map(|s| s.trim_start_matches("./"));
        if file_path.is_some_and(|s| s.trim().is_empty() || s.contains('\0')) {
            return Err(McpToolError::invalid("Use a non-empty `filePath`."));
        }
        let number = |key: &str| {
            let n = optional_u64(args, &[key])?;
            if n.is_some_and(|n| n == 0 || n > i64::MAX as u64) {
                return Err(McpToolError::invalid(format!("Invalid `{key}`.")));
            }
            Ok(n)
        };
        let search = ThreadSearch {
            query: query.as_deref(),
            file_path,
            issue_number: number("issueNumber")?,
            pr_number: number("prNumber")?,
            include_archived: optional_bool(args, &["includeArchived"])?.unwrap_or(true),
            limit: optional_u64(args, &["limit"])?.unwrap_or(10).clamp(1, 25),
        };
        let threads = self
            .orchestrator
            .with_read_connection(|conn| {
                ProjectionStore::find_topic_threads(
                    conn,
                    &topic_id,
                    &self.scope.parent_thread_id,
                    search,
                )
            })
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        Ok(json!({ "topicId": topic_id, "threads": threads }))
    }

    pub(super) fn cgear_topic_memory_list(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_topic_read_id(access)?;
        let query = recall_query(args)?;
        let status = optional_str(args, &["status"])?;
        let kind = optional_str(args, &["kind"])?;
        let search = MemorySearch {
            query: query.as_deref(),
            injection_scope: injection_scope(args)?,
            status: match status.as_deref().unwrap_or("active") {
                "all" => None,
                "active" => Some(TopicMemoryStatus::Active),
                "superseded" => Some(TopicMemoryStatus::Superseded),
                _ => return Err(McpToolError::invalid("Invalid memory status.")),
            },
            kind: kind.as_deref().map(parse_memory_kind).transpose()?,
            project_scoped: match optional_str(args, &["scope"])?.as_deref() {
                None | Some("all") => None,
                Some("topic") => Some(false),
                Some("project") => Some(true),
                _ => {
                    return Err(McpToolError::invalid(
                        "Use `all`, `topic` or `project` for scope.",
                    ));
                }
            },
            needs_review: optional_bool(args, &["needsReview"])?,
        };
        let limit = optional_u64(args, &["limit"])?.unwrap_or(50).clamp(1, 200) as usize;
        let offset = optional_u64(args, &["offset"])?.unwrap_or(0) as usize;
        let filtered = self
            .orchestrator
            .with_read_connection(|conn| {
                ProjectionStore::search_topic_memory(
                    conn,
                    &topic_id,
                    &self.scope.parent_thread_id,
                    search,
                )
            })
            .map_err(|e| McpToolError::internal(e.to_string()))?;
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
            let not_found = || McpToolError::new("not_found", "Topic memory entry not found");
            let worker_project = if matches!(access.role, ThreadToolRole::TopicWorker { .. }) {
                Some(ProjectionStore::topic_memory_worker_project(
                    conn, &topic_id, &self.scope.parent_thread_id,
                ).map_err(|e| McpToolError::internal(e.to_string()))?.ok_or_else(not_found)?)
            } else {
                None
            };
            let visible = |entry: &TopicMemoryEntry| {
                worker_project.as_ref().is_none_or(|project| {
                    entry.injection_scope != TopicMemoryInjectionScope::LeadOnly
                        && entry.project_id.as_ref().is_none_or(|id| id == project)
                })
            };
            let entry = entry.filter(visible).ok_or_else(not_found)?;
            let history = if include_history {
                let mut records = ProjectionStore::list_topic_memory_history(conn, &entry.id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                records.retain(|record| visible(&record.snapshot));
                Some(records)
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
        let project_id = args
            .get("projectId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(cgear_contracts::ProjectId::new);

        let receipt = self
            .orchestrator
            .dispatch(OrchestrationCommand::TopicMemoryUpsert {
                    command_id: CommandId::generate(),
                    topic_id: topic_id.clone(),
                    slug: slug.clone(),
                    kind,
                    content,
                    summary: optional_str(args, &["summary"])?,
                    injection_scope: injection_scope(args)?,
                    author: TopicMemoryAuthor::Lead,
                    locked: None,
                    expected_revision,
                    source_anchors,
                    event_date,
                    review_after,
                    project_id,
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

    #[inline(never)]
    pub(super) async fn cgear_topic_ask(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let source_topic_id = require_lead_topic_id(access)?;
        let target_topic_id = args
            .get("targetTopicId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid("`targetTopicId` is required and must be non-empty"))?;
        let question = args
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid("`question` is required and must be non-empty"))?;
        let target_id = TopicId::new(target_topic_id);

        match self
            .orchestrator
            .submit_topic_ask(
                &source_topic_id,
                &self.scope.parent_thread_id,
                &self.scope.parent_run_id,
                &target_id,
                question,
            )
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?
        {
            cgear_core::orchestrator::TopicAskSubmitOutcome::ApprovalRequired(ask) => {
                Err(McpToolError::new(
                    "approval_required",
                    format!(
                        "Cross-Topic ask `{}` to Topic `{}` ({}) requires explicit user approval. A pending approval request is now shown in Needs You.",
                        ask.id, ask.target_topic_title, ask.target_topic_id
                    ),
                ))
            }
            cgear_core::orchestrator::TopicAskSubmitOutcome::Rejected { code, message } => {
                Err(McpToolError::new(code, message))
            }
            cgear_core::orchestrator::TopicAskSubmitOutcome::Dispatched {
                ask,
                target_paused,
            } => {
                let message = if target_paused {
                    format!(
                        "Target Topic `{}` is paused; ask `{}` is queued and will run when the target Topic resumes. You will receive a bounded attributed summary when it completes.",
                        ask.target_topic_title, ask.id
                    )
                } else {
                    format!(
                        "Ask `{}` sent to Topic `{}` ({}). You will receive a bounded attributed summary in this thread when its Lead responds.",
                        ask.id, ask.target_topic_title, ask.target_topic_id
                    )
                };
                // Never expose targetThreadId or raw target data.
                Ok(json!({
                    "askId": ask.id,
                    "status": if target_paused { "target_paused" } else { ask.status.as_str() },
                    "sourceTopicId": ask.source_topic_id,
                    "targetTopicId": ask.target_topic_id,
                    "targetTopicTitle": ask.target_topic_title,
                    "targetPaused": target_paused,
                    "createdAt": ask.created_at,
                    "message": message,
                }))
            }
        }
    }

    #[inline(never)]
    pub(super) async fn cgear_topic_handoff(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let source_topic_id = require_lead_topic_id(access)?;
        let target_topic_id = args
            .get("targetTopicId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                McpToolError::invalid("`targetTopicId` is required and must be non-empty")
            })?;
        let task_brief = args
            .get("taskBrief")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                McpToolError::invalid("`taskBrief` is required and must be non-empty")
            })?;
        let expected_output = args
            .get("expectedOutput")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                McpToolError::invalid("`expectedOutput` is required and must be non-empty")
            })?;
        let sender_agent = args
            .get("senderAgent")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let deliverables: Vec<cgear_contracts::TopicHandoffDeliverable> = match args
            .get("deliverables")
        {
            None => Vec::new(),
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|item| {
                    let label = item.get("label")?.as_str()?.trim();
                    let reference = item.get("reference")?.as_str()?.trim();
                    if label.is_empty() || reference.is_empty() {
                        return None;
                    }
                    Some(cgear_contracts::TopicHandoffDeliverable {
                        label: label.to_owned(),
                        reference: reference.to_owned(),
                        source_topic_id: None,
                        source_topic_title: None,
                    })
                })
                .collect(),
            Some(_) => {
                return Err(McpToolError::invalid(
                    "`deliverables` must be an array of { label, reference } objects",
                ));
            }
        };

        let input = cgear_core::orchestrator::SubmitTopicHandoffInput {
            source_topic_id,
            source_thread_id: self.scope.parent_thread_id.clone(),
            source_run_id: self.scope.parent_run_id.clone(),
            target_topic_id: TopicId::new(target_topic_id),
            sender_agent,
            task_brief: task_brief.to_owned(),
            expected_output: expected_output.to_owned(),
            deliverables,
        };

        match self
            .orchestrator
            .submit_topic_handoff(input)
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?
        {
            cgear_core::orchestrator::TopicHandoffSubmitOutcome::ApprovalRequired(handoff) => {
                Err(McpToolError::new(
                    "approval_required",
                    format!(
                        "Cross-Topic handoff `{}` to Topic `{}` ({}) requires explicit user write approval. A pending approval request is now shown in Needs You.",
                        handoff.id, handoff.target_topic_title, handoff.target_topic_id
                    ),
                ))
            }
            cgear_core::orchestrator::TopicHandoffSubmitOutcome::Rejected { code, message } => {
                Err(McpToolError::new(code, message))
            }
            cgear_core::orchestrator::TopicHandoffSubmitOutcome::Dispatched {
                handoff,
                target_paused,
            } => {
                let message = if target_paused {
                    format!(
                        "Target Topic `{}` is paused; handoff `{}` is queued and will run when the target Topic resumes. A reply card will be delivered back here automatically (human acceptance still required).",
                        handoff.target_topic_title, handoff.id
                    )
                } else {
                    format!(
                        "Handoff `{}` dispatched to Topic `{}` ({}, hop {}/{}). A reply card will be delivered back here automatically when it completes (human acceptance still required).",
                        handoff.id,
                        handoff.target_topic_title,
                        handoff.target_topic_id,
                        handoff.hop_depth,
                        cgear_core::topic_handoffs::MAX_TOPIC_HANDOFF_HOPS
                    )
                };
                Ok(json!({
                    "handoffId": handoff.id,
                    "rootHandoffId": handoff.root_handoff_id,
                    "hopDepth": handoff.hop_depth,
                    "status": handoff.status.as_str(),
                    "sourceTopicId": handoff.source_topic_id,
                    "targetTopicId": handoff.target_topic_id,
                    "targetTopicTitle": handoff.target_topic_title,
                    "targetPaused": target_paused,
                    "acceptanceRequired": true,
                    "createdAt": handoff.created_at,
                    "message": message,
                }))
            }
        }
    }
}

const TASK_CONTEXT_ARGUMENTS: &[&str] =
    &["taskId", "itemId", "slug", "brief", "offset", "maxBytes"];

/// One page of `text` starting at byte `offset`, moved forward to a character boundary.
fn text_page(text: &str, offset: usize, max_bytes: usize) -> Value {
    let mut start = offset.min(text.len());
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    let rest = &text[start..];
    let (slice, truncated) = cgear_core::topic_prompt::utf8_safe_truncate(rest, max_bytes);
    json!({
        "text": slice,
        "offset": start,
        "totalBytes": text.len(),
        "nextOffset": truncated.then_some(start + slice.len()),
    })
}

impl OrchestratorMcpService {
    pub(super) fn cgear_task_context_get(&self, args: &Value) -> Result<Value, McpToolError> {
        if let Some(unknown) = args
            .as_object()
            .and_then(|map| map.keys().find(|key| !TASK_CONTEXT_ARGUMENTS.contains(&key.as_str())))
        {
            return Err(McpToolError::invalid(format!("Unknown argument `{unknown}`.")));
        }
        let item_id = args.get("itemId").and_then(Value::as_str);
        let slug = args.get("slug").and_then(Value::as_str);
        let brief = args.get("brief").and_then(Value::as_bool).unwrap_or(false);
        if [item_id.is_some(), slug.is_some(), brief].iter().filter(|b| **b).count() > 1 {
            return Err(McpToolError::invalid(
                "Pass at most one of `itemId`, `slug` or `brief`.",
            ));
        }
        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let max_bytes = match args.get("maxBytes").and_then(Value::as_u64) {
            None => 16_000,
            Some(n @ 256..=24_000) => n as usize,
            Some(_) => return Err(McpToolError::invalid("`maxBytes` must be from 256 to 24000")),
        };

        let caller = &self.scope.parent_thread_id;
        let context = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            match args.get("taskId").and_then(Value::as_str) {
                Some(task_id) => ProjectionStore::get_delegation_context(
                    conn,
                    &DelegatedTaskId::new(task_id),
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .filter(|ctx| &ctx.child_thread_id == caller),
                None => ProjectionStore::list_delegation_contexts_for_child(conn, caller, 1)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .pop(),
            }
        }
        .ok_or_else(|| {
            McpToolError::not_found("No delegation context exists for a task in this thread.")
        })?;

        if let Some(item_id) = item_id {
            let source = context
                .sources
                .iter()
                .find(|s| s.item_id.as_str() == item_id)
                .ok_or_else(|| McpToolError::not_found(format!("Source `{item_id}` is not part of this context.")))?;
            let mut page = text_page(&source.text, offset, max_bytes);
            page["itemId"] = json!(source.item_id);
            page["role"] = json!(source.role);
            page["sentAt"] = json!(source.sent_at);
            return Ok(page);
        }
        if let Some(slug) = slug {
            let constraint = context
                .constraints
                .iter()
                .find(|c| c.slug == slug)
                .ok_or_else(|| McpToolError::not_found(format!("Constraint `{slug}` is not part of this context.")))?;
            let mut page = text_page(&constraint.content, offset, max_bytes);
            page["slug"] = json!(constraint.slug);
            page["revision"] = json!(constraint.revision);
            page["locked"] = json!(constraint.locked);
            page["injectionScope"] = json!(constraint.injection_scope);
            return Ok(page);
        }
        if brief {
            let text = context.brief.as_deref().ok_or_else(|| {
                McpToolError::not_found("This context carries no Topic Brief.")
            })?;
            let mut page = text_page(text, offset, max_bytes);
            page["briefRevision"] = json!(context.brief_revision);
            return Ok(page);
        }
        Ok(delegation_context_index(&context))
    }
}

/// Index of a delegation context without long text: identities, revisions, sizes, staleness.
pub(super) fn delegation_context_index(context: &cgear_contracts::DelegationContextRecord) -> Value {
    json!({
        "taskId": context.task_id,
        "revision": context.revision,
        "runId": context.run_id,
        "originRunId": context.origin_run_id,
        "projectId": context.project_id,
        "contextPolicy": context.context_policy,
        "assembledAt": context.assembled_at,
        "topicRevision": context.topic_revision,
        "briefRevision": context.brief_revision,
        "sources": context.sources.iter().map(|s| json!({
            "itemId": s.item_id,
            "role": s.role,
            "sentAt": s.sent_at,
            "bytes": s.text.len(),
        })).collect::<Vec<_>>(),
        "omittedCorrectionCount": context.omitted_correction_count.unwrap_or(0),
        "sourcesTruncated": context.omitted_correction_count.unwrap_or(0) > 0,
        "constraints": context.constraints.iter().map(|c| json!({
            "slug": c.slug,
            "kind": c.kind,
            "revision": c.revision,
            "locked": c.locked,
            "injectionScope": c.injection_scope,
            "injected": c.injected,
            "projectId": c.project_id,
            "bytes": c.content.len(),
        })).collect::<Vec<_>>(),
        "changes": context.changes,
        "stale": context.stale.as_ref().map(|stale| json!({
            "since": stale.since,
            "changes": stale.changes,
            "summary": cgear_core::delegation_context::describe_stale(stale),
        })),
    })
}
