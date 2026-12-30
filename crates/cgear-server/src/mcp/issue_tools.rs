//! Deferred issue linking, reading, listing, creating, updating, and commenting MCP tools
//! (`link_issue`, `unlink_issue`, `issue_read`, `issue_list`, `issue_create`, `issue_update`, `issue_comment`).

use super::*;
use cgear_contracts::{IssueLinkSource, IssueState, ThreadIssueLink};
use cgear_workspace::forge_issues::{
    CreateIssueInput, DEFAULT_ISSUE_LIST_LIMIT, IssueListState, MAX_ISSUE_BODY_BYTES,
    MAX_ISSUE_COMMENT_BYTES, MAX_ISSUE_LABELS, MAX_ISSUE_LIST_LIMIT, MAX_ISSUE_TITLE_CHARS,
    ParsedIssueTarget, UpdateIssueInput,
};

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "link_issue",
            "description": "Link a GitHub/Forgejo issue to a thread. Fetches canonical title/state from the forge.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "reference": { "type": "string", "description": "owner/repo#123, #123, or 123." },
                    "number": { "type": "integer", "minimum": 1 },
                    "repository": { "type": "string" },
                    "host": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Link issue to thread",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "unlink_issue",
            "description": "Remove an issue link from a thread. Does not modify the issue itself.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "reference": { "type": "string", "description": "owner/repo#123, #123, or 123." },
                    "number": { "type": "integer", "minimum": 1 },
                    "repository": { "type": "string" },
                    "host": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Unlink issue from thread",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "issue_read",
            "description": "Read a GitHub/Forgejo issue's body, state, labels, assignees, and recent comments.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "reference": { "type": "string", "description": "owner/repo#123, #123, or 123." },
                    "number": { "type": "integer", "minimum": 1 },
                    "repository": { "type": "string" },
                    "host": { "type": "string" },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read issue",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "issue_list",
            "description": "List issues in this thread's GitHub/Forgejo repository.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "state": { "type": "string", "enum": ["open", "closed", "all"], "description": "Default: open." },
                    "query": { "type": "string", "maxLength": 200 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Default: 30." },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List issues",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "issue_create",
            "description": "Create a new issue in a bound project's GitHub/Forgejo repository.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "minLength": 1, "maxLength": MAX_ISSUE_TITLE_CHARS },
                    "body": { "type": "string", "maxLength": MAX_ISSUE_BODY_BYTES },
                    "labels": {
                        "type": "array",
                        "items": { "type": "string", "minLength": 1 },
                        "maxItems": MAX_ISSUE_LABELS
                    },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "required": ["title"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Create issue",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "issue_update",
            "description": "Update an existing issue's title, body, state (open/closed), or labels in a bound project's GitHub/Forgejo repository.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "reference": { "type": "string", "description": "owner/repo#123, #123, or 123." },
                    "number": { "type": "integer", "minimum": 1 },
                    "repository": { "type": "string" },
                    "host": { "type": "string" },
                    "title": { "type": "string", "minLength": 1, "maxLength": MAX_ISSUE_TITLE_CHARS },
                    "body": { "type": "string", "maxLength": MAX_ISSUE_BODY_BYTES },
                    "state": { "type": "string", "enum": ["open", "closed"] },
                    "labels": {
                        "type": "array",
                        "items": { "type": "string", "minLength": 1 },
                        "maxItems": MAX_ISSUE_LABELS,
                        "description": "Replaces existing labels when provided; pass [] to clear."
                    },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Update issue",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "issue_comment",
            "description": "Post a comment on an issue in this project's own repository.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "reference": { "type": "string", "description": "owner/repo#123, #123, or 123." },
                    "number": { "type": "integer", "minimum": 1 },
                    "repository": { "type": "string" },
                    "host": { "type": "string" },
                    "body": { "type": "string", "minLength": 1, "maxLength": 65536 },
                    "threadId": { "type": "string" }
                },
                "required": ["body"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Comment on issue",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
    ]
}

impl OrchestratorMcpService {
    /// Rejects issue mutations on archived threads, fenced peer links, handoff-released
    /// threads, cross-project threads, or sessions whose ceiling is below the target thread.
    fn ensure_issue_caller_writable(&self) -> Result<ThreadShell, McpToolError> {
        let caller = self.parent_thread()?;
        if caller.archived_at.is_some() {
            return Err(McpToolError::forbidden(
                "Issue write operations are not allowed on archived threads.",
            ));
        }
        if caller.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Issue write operations are not allowed on fenced peer links.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&caller) {
            return Err(McpToolError::forbidden(reason));
        }
        Ok(caller)
    }

    fn ensure_issue_write_allowed(&self, thread_id: &ThreadId) -> Result<ThreadShell, McpToolError> {
        let _caller = self.ensure_issue_caller_writable()?;
        let target = self.ensure_thread_in_project(thread_id)?;
        if target.archived_at.is_some() {
            return Err(McpToolError::forbidden(
                "Issue write operations are not allowed on archived threads.",
            ));
        }
        if target.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Issue write operations are not allowed on fenced peer links.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&target) {
            return Err(McpToolError::forbidden(reason));
        }
        if thread_id != &self.scope.parent_thread_id
            && target
                .runtime_mode
                .is_above(self.scope.effective_runtime_mode)
        {
            return Err(McpToolError::forbidden(
                "Target thread runtime mode is above this session's ceiling.",
            ));
        }
        Ok(target)
    }

    fn resolve_issue_target_for_mcp(
        &self,
        args: &Value,
        root: &str,
        thread_id: Option<&ThreadId>,
    ) -> Result<ParsedIssueTarget, McpToolError> {
        let url = optional_str(args, &["url"])?;
        let reference = optional_str(args, &["reference", "ref", "key"])?;
        let repository = optional_str(args, &["repository", "repo"])?;
        let number = optional_u64(args, &["number"])?;
        let host = optional_str(args, &["host"])?;

        // When only a bare number is supplied, prefer an existing linked issue on the thread.
        if url.is_none()
            && reference.is_none()
            && repository.is_none()
            && host.is_none()
            && let Some(num) = number
            && let Some(tid) = thread_id
        {
            let linked = self.orchestrator.db().lock().ok().and_then(|db| {
                ProjectionStore::list_thread_issues(db.connection(), tid)
                    .ok()?
                    .into_iter()
                    .find(|link| link.number == num)
            });
            if let Some(link) = linked {
                return cgear_workspace::forge_issues::resolve_issue_target(
                    Some(std::path::Path::new(root)),
                    Some(&link.url),
                    None,
                    Some(&link.repository),
                    Some(link.number),
                    Some(&link.host),
                )
                .map_err(|e| McpToolError::invalid(e.to_string()));
            }
        }

        cgear_workspace::forge_issues::resolve_issue_target(
            Some(std::path::Path::new(root)),
            url.as_deref(),
            reference.as_deref(),
            repository.as_deref(),
            number,
            host.as_deref(),
        )
        .map_err(|e| McpToolError::invalid(e.to_string()))
    }

    pub(super) async fn link_issue(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_issue_write_allowed(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let target = self.resolve_issue_target_for_mcp(args, &root, Some(&thread_id))?;
        self.ensure_lead_remote_matches_project(&root, &target.host, &target.repository)?;

        let root_for_call = root.clone();
        let remote = target.to_remote();
        let number = target.number;
        let detail = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge_issues::read_issue(root_for_call, Some(&remote), number)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        let link = ThreadIssueLink {
            thread_id: thread_id.clone(),
            forge: detail.forge,
            host: detail.host,
            repository: detail.repository,
            number: detail.number,
            url: detail.url,
            display_key: detail.display_key,
            title: detail.title,
            state: detail.state,
            source: IssueLinkSource::Agent,
            linked_at: IsoDateTime::now(),
        };
        let (saved, already_linked) = self
            .orchestrator
            .link_thread_issue(&link)
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        Ok(json!({
            "issue": saved,
            "alreadyLinked": already_linked,
        }))
    }

    pub(super) async fn unlink_issue(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_issue_write_allowed(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let target = self.resolve_issue_target_for_mcp(args, &root, Some(&thread_id))?;
        self.ensure_lead_remote_matches_project(&root, &target.host, &target.repository)?;

        let was_linked = self
            .orchestrator
            .unlink_thread_issue(&thread_id, &target.host, &target.repository, target.number)
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        Ok(json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "url": target.url,
            "wasLinked": was_linked,
        }))
    }

    pub(super) async fn issue_read(&self, args: &Value) -> Result<Value, McpToolError> {
        let repo_target = self.resolve_readonly_repo_target(args)?;
        let root = repo_target.root;
        let target =
            self.resolve_issue_target_for_mcp(args, &root, repo_target.thread_id.as_ref())?;
        self.ensure_lead_remote_matches_project(&root, &target.host, &target.repository)?;

        let remote = target.to_remote();
        let number = target.number;
        let detail = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge_issues::read_issue(root, Some(&remote), number)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        serde_json::to_value(detail).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn issue_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let root = self.resolve_readonly_repo_target(args)?.root;

        let state = match optional_str(args, &["state"])?.as_deref() {
            Some(raw) => {
                IssueListState::parse(raw).map_err(|e| McpToolError::invalid(e.to_string()))?
            }
            None => IssueListState::Open,
        };
        let query = optional_str(args, &["query"])?;
        if query.as_deref().is_some_and(|q| q.chars().count() > 200) {
            return Err(McpToolError::invalid(
                "Argument `query` must be at most 200 characters.",
            ));
        }
        let limit = optional_u64(args, &["limit"])?.unwrap_or(DEFAULT_ISSUE_LIST_LIMIT as u64) as usize;
        if !(1..=MAX_ISSUE_LIST_LIMIT).contains(&limit) {
            return Err(McpToolError::invalid(format!(
                "Argument `limit` must be between 1 and {MAX_ISSUE_LIST_LIMIT}."
            )));
        }

        let response = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge_issues::list_issues(root, state, query.as_deref(), limit)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        serde_json::to_value(response).map_err(|e| McpToolError::internal(e.to_string()))
    }

    fn parse_optional_labels(args: &Value) -> Result<Option<Vec<String>>, McpToolError> {
        let Some(val) = args.get("labels") else {
            return Ok(None);
        };
        if val.is_null() {
            return Ok(None);
        }
        let arr = val
            .as_array()
            .ok_or_else(|| McpToolError::invalid("Argument `labels` must be an array of strings."))?;
        if arr.len() > MAX_ISSUE_LABELS {
            return Err(McpToolError::invalid(format!(
                "Argument `labels` may contain at most {MAX_ISSUE_LABELS} items."
            )));
        }
        let mut labels = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item
                .as_str()
                .ok_or_else(|| McpToolError::invalid("Each entry in `labels` must be a string."))?;
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err(McpToolError::invalid("Issue label cannot be empty."));
            }
            labels.push(trimmed.to_owned());
        }
        Ok(Some(labels))
    }

    fn resolve_issue_write_repo_target(
        &self,
        args: &Value,
    ) -> Result<super::git_tools::ResolvedRepoTarget, McpToolError> {
        let thread_id_arg = optional_str(args, &["threadId", "thread_id"])?.map(ThreadId::new);
        if let Some(ref tid) = thread_id_arg {
            self.ensure_issue_write_allowed(tid)?;
        } else {
            self.ensure_issue_caller_writable()?;
        }
        self.resolve_readonly_repo_target(args)
    }

    pub(super) async fn issue_create(&self, args: &Value) -> Result<Value, McpToolError> {
        let repo_target = self.resolve_issue_write_repo_target(args)?;
        let title = required_str(args, &["title"])?;
        if title.chars().count() > MAX_ISSUE_TITLE_CHARS {
            return Err(McpToolError::invalid(format!(
                "Argument `title` must be at most {MAX_ISSUE_TITLE_CHARS} characters."
            )));
        }
        let body = optional_str(args, &["body"])?;
        if body.as_deref().is_some_and(|b| b.len() > MAX_ISSUE_BODY_BYTES) {
            return Err(McpToolError::invalid(format!(
                "Argument `body` must be at most {MAX_ISSUE_BODY_BYTES} bytes."
            )));
        }
        let labels = Self::parse_optional_labels(args)?.unwrap_or_default();
        let root = repo_target.root;
        let input = CreateIssueInput {
            title,
            body,
            labels,
        };
        let detail = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge_issues::create_issue(root, None, &input)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("outside the project's repository") {
                McpToolError::forbidden(msg)
            } else {
                McpToolError::new("forge_error", msg)
            }
        })?;

        serde_json::to_value(detail).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn issue_update(&self, args: &Value) -> Result<Value, McpToolError> {
        let repo_target = self.resolve_issue_write_repo_target(args)?;
        let root = repo_target.root;
        let target =
            self.resolve_issue_target_for_mcp(args, &root, repo_target.thread_id.as_ref())?;
        self.ensure_lead_remote_matches_project(&root, &target.host, &target.repository)?;

        let title = optional_str(args, &["title"])?;
        if title.as_deref().is_some_and(|t| t.chars().count() > MAX_ISSUE_TITLE_CHARS) {
            return Err(McpToolError::invalid(format!(
                "Argument `title` must be at most {MAX_ISSUE_TITLE_CHARS} characters."
            )));
        }
        let body = optional_str(args, &["body"])?;
        if body.as_deref().is_some_and(|b| b.len() > MAX_ISSUE_BODY_BYTES) {
            return Err(McpToolError::invalid(format!(
                "Argument `body` must be at most {MAX_ISSUE_BODY_BYTES} bytes."
            )));
        }
        let state = match optional_str(args, &["state"])?.as_deref() {
            Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
                "open" => Some(IssueState::Open),
                "closed" => Some(IssueState::Closed),
                other => {
                    return Err(McpToolError::invalid(format!(
                        "Invalid issue state `{other}`. Expected `open` or `closed`."
                    )));
                }
            },
            None => None,
        };
        let labels = Self::parse_optional_labels(args)?;
        let input = UpdateIssueInput {
            title,
            body,
            state,
            labels,
        };
        if input.is_empty() {
            return Err(McpToolError::invalid(
                "Provide at least one field to update (`title`, `body`, `state`, or `labels`).",
            ));
        }
        let remote = target.to_remote();
        let number = target.number;
        let detail = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge_issues::update_issue(root, Some(&remote), number, &input)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("outside the project's repository") {
                McpToolError::forbidden(msg)
            } else {
                McpToolError::new("forge_error", msg)
            }
        })?;

        serde_json::to_value(detail).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn issue_comment(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_issue_write_allowed(&thread_id)?;
        let body = required_str(args, &["body"])?;
        if body.len() > MAX_ISSUE_COMMENT_BYTES {
            return Err(McpToolError::invalid(format!(
                "Argument `body` must be at most {MAX_ISSUE_COMMENT_BYTES} bytes."
            )));
        }
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let target = self.resolve_issue_target_for_mcp(args, &root, Some(&thread_id))?;
        self.ensure_lead_remote_matches_project(&root, &target.host, &target.repository)?;

        let remote = target.to_remote();
        let number = target.number;
        let comment = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge_issues::comment_issue(root, Some(&remote), number, &body)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("outside the project's repository") {
                McpToolError::forbidden(msg)
            } else {
                McpToolError::new("forge_error", msg)
            }
        })?;

        Ok(json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "url": target.url,
            "comment": comment,
        }))
    }
}
