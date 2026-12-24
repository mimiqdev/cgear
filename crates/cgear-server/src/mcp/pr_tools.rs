//! Deferred PR list and write MCP tools (`pull_request_list`, `pull_request_update`,
//! `pull_request_respond`, `pull_request_review`, `pull_request_merge`).

use super::*;
use cgear_workspace::forge::{
    InlineReviewComment, MergePullRequestInput, PullRequestInvolvement, PullRequestListState,
    PullRequestMergeMethod, PullRequestReviewVerdict, PullRequestUpdateState,
    RespondPullRequestInput, ReviewCommentSide, ReviewPullRequestInput, UpdatePullRequestInput,
};

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "pull_request_list",
            "description": "List PRs in this thread's repository, recently updated first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "state": { "type": "string", "enum": ["open", "closed", "merged", "all"], "description": "Default: open." },
                    "involvement": { "type": "string", "enum": ["all", "reviewing", "authored"] },
                    "query": { "type": "string", "maxLength": 200 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Default: 30." },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List pull requests",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "pull_request_update",
            "description": "Edit a PR's title, body, labels, or reviewers, close or reopen it, or set ready (false: back to draft).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "number": { "type": "integer", "minimum": 1, "description": "Default: branch PR." },
                    "repository": { "type": "string" },
                    "url": { "type": "string" },
                    "host": { "type": "string" },
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "ready": { "type": "boolean" },
                    "state": { "type": "string", "enum": ["open", "closed"] },
                    "addLabels": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 25 },
                    "removeLabels": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 25 },
                    "requestReviewers": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 25 },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Update pull request",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "pull_request_respond",
            "description": "Reply to, resolve, or reopen a review thread. Without reviewThreadId, comment on the PR.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "number": { "type": "integer", "minimum": 1, "description": "Default: branch PR." },
                    "repository": { "type": "string" },
                    "url": { "type": "string" },
                    "host": { "type": "string" },
                    "reviewThreadId": { "type": "string" },
                    "body": { "type": "string" },
                    "resolved": { "type": "boolean" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Respond on pull request",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "pull_request_review",
            "description": "Submit a review: approve, request changes, or comment, with optional line comments. Approving needs expectedHeadSha (headSha in pull_request_read). Refuses if the head moved from it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "number": { "type": "integer", "minimum": 1, "description": "Default: branch PR." },
                    "repository": { "type": "string" },
                    "url": { "type": "string" },
                    "host": { "type": "string" },
                    "verdict": { "type": "string", "enum": ["approve", "request-changes", "comment"] },
                    "expectedHeadSha": { "type": "string" },
                    "body": { "type": "string" },
                    "comments": {
                        "type": "array",
                        "maxItems": 50,
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "line": { "type": "integer", "minimum": 1 },
                                "startLine": { "type": "integer", "minimum": 1 },
                                "side": { "type": "string", "enum": ["new", "old"] },
                                "body": { "type": "string" }
                            },
                            "required": ["path", "line", "body"],
                            "additionalProperties": false
                        }
                    },
                    "threadId": { "type": "string" }
                },
                "required": ["verdict"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Review pull request",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "pull_request_merge",
            "description": "Merge a PR. Refuses if the head moved from expectedHeadSha (headSha in pull_request_read). Suppresses redundant self-merge watch wakes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "number": { "type": "integer", "minimum": 1, "description": "Default: branch PR." },
                    "repository": { "type": "string" },
                    "url": { "type": "string" },
                    "host": { "type": "string" },
                    "expectedHeadSha": { "type": "string" },
                    "method": { "type": "string", "enum": ["merge", "squash", "rebase"] },
                    "auto": { "type": "boolean" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Merge pull request",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
    ]
}

impl OrchestratorMcpService {
    /// Rejects PR mutations from fenced peer links, handoff-released (read-only) threads,
    /// cross-project threads, or sessions whose ceiling is below the target thread.
    fn ensure_pr_write_allowed(&self, thread_id: &ThreadId) -> Result<ThreadShell, McpToolError> {
        let caller = self.parent_thread()?;
        if caller.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Pull request write operations are not allowed on fenced peer links.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&caller) {
            return Err(McpToolError::forbidden(reason));
        }
        let target = self.ensure_thread_in_project(thread_id)?;
        if target.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Pull request write operations are not allowed on fenced peer links.",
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

    async fn resolve_pr_number_target(
        &self,
        args: &Value,
        thread_id: &ThreadId,
        root: &str,
    ) -> Result<cgear_workspace::forge::ParsedPullRequestTarget, McpToolError> {
        let url = optional_str(args, &["url"])?;
        let repository = optional_str(args, &["repository", "repo"])?;
        let number = optional_u64(args, &["number"])?;

        if url.is_some() || repository.is_some() || number.is_some() {
            if url.is_none()
                && repository.is_none()
                && let Some(num) = number
            {
                let linked_match = self.orchestrator.db().lock().ok().and_then(|db| {
                    ProjectionStore::list_thread_pull_requests(db.connection(), thread_id, None)
                        .ok()?
                        .into_iter()
                        .find(|l| l.number == num)
                });
                if let Some(link) = linked_match {
                    return Ok(cgear_workspace::forge::ParsedPullRequestTarget {
                        host: link.host,
                        repository: link.repository,
                        number: link.number,
                        url: link.url,
                    });
                }
            }
            return self.resolve_pr_target_for_mcp(args, Some(root));
        }

        let root_for_call = root.to_owned();
        tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let path = std::path::Path::new(&root_for_call);
            let snap = cgear_workspace::forge::get_branch_pull_request(path, None);
            if let Some(err) = snap.error {
                anyhow::bail!("{err}");
            }
            let pr = snap.pull_request.ok_or_else(|| {
                anyhow::anyhow!(
                    "This thread's branch has no known PR. Pass number, or open one with pull_request_create."
                )
            })?;
            Ok(cgear_workspace::forge::parse_pull_request_url(&pr.url).unwrap_or_else(|_| {
                let h = cgear_workspace::forge::detect_forge_remote(path)
                    .map(|r| r.host.to_ascii_lowercase())
                    .unwrap_or_else(|| "github.com".to_owned());
                cgear_workspace::forge::ParsedPullRequestTarget {
                    host: h,
                    repository: pr.repo,
                    number: pr.number,
                    url: pr.url,
                }
            }))
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))
    }

    pub(super) async fn pull_request_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_in_project(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;

        let state = match optional_str(args, &["state"])?.as_deref() {
            Some(raw) => PullRequestListState::parse(raw)
                .map_err(|e| McpToolError::invalid(e.to_string()))?,
            None => PullRequestListState::Open,
        };
        let involvement = match optional_str(args, &["involvement"])?.as_deref() {
            Some(raw) => PullRequestInvolvement::parse(raw)
                .map_err(|e| McpToolError::invalid(e.to_string()))?,
            None => PullRequestInvolvement::All,
        };
        let query = optional_str(args, &["query"])?;
        if query.as_deref().is_some_and(|q| q.chars().count() > 200) {
            return Err(McpToolError::invalid(
                "Argument `query` must be at most 200 characters.",
            ));
        }
        let limit = optional_u64(args, &["limit"])?.unwrap_or(30) as usize;
        if !(1..=100).contains(&limit) {
            return Err(McpToolError::invalid(
                "Argument `limit` must be between 1 and 100.",
            ));
        }

        let entries = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::list_pull_requests(
                root,
                state,
                involvement,
                query.as_deref(),
                limit,
            )
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        let truncated = entries.len() >= limit;
        Ok(json!({
            "pullRequests": entries,
            "truncated": truncated,
            "nextCursor": Value::Null,
        }))
    }

    pub(super) async fn pull_request_update(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_pr_write_allowed(&thread_id)?;

        let state = match optional_str(args, &["state"])?.as_deref() {
            Some(raw) => Some(
                PullRequestUpdateState::parse(raw)
                    .map_err(|e| McpToolError::invalid(e.to_string()))?,
            ),
            None => None,
        };
        let input = UpdatePullRequestInput {
            title: optional_str(args, &["title"])?,
            body: optional_str(args, &["body"])?,
            ready: optional_bool(args, &["ready"])?,
            state,
            add_labels: optional_str_array(args, &["addLabels", "add_labels"])?.unwrap_or_default(),
            remove_labels: optional_str_array(args, &["removeLabels", "remove_labels"])?
                .unwrap_or_default(),
            request_reviewers: optional_str_array(
                args,
                &["requestReviewers", "request_reviewers"],
            )?
            .unwrap_or_default(),
        };
        if input.is_empty() {
            return Err(McpToolError::invalid(
                "Pass title, body, ready, state, addLabels, removeLabels, or requestReviewers.",
            ));
        }

        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let target = self.resolve_pr_number_target(args, &thread_id, &root).await?;
        let root_for_call = root.clone();
        let number = target.number;
        let updated_info = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::update_pull_request(root_for_call, number, &input)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        self.pr_watcher.invalidate_workspace(&root);
        if state == Some(PullRequestUpdateState::Closed) {
            let _ = self.pr_watcher.suppress_watch_on_self_end(
                &self.orchestrator,
                &thread_id,
                &target.host,
                &target.repository,
                target.number,
                updated_info.as_ref(),
            );
        } else if let Some(ref info) = updated_info
            && let Ok(db) = self.orchestrator.db().lock()
        {
            let _ = ProjectionStore::update_thread_pull_request_snapshot(
                db.connection(),
                &thread_id,
                &target.host,
                &target.repository,
                target.number,
                info,
            );
        }

        Ok(json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "url": target.url,
        }))
    }

    pub(super) async fn pull_request_respond(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_pr_write_allowed(&thread_id)?;

        let input = RespondPullRequestInput {
            review_thread_id: optional_str(args, &["reviewThreadId", "review_thread_id"])?,
            body: optional_str(args, &["body"])?,
            resolved: optional_bool(args, &["resolved"])?,
        };
        let has_body = input.body.as_deref().is_some_and(|s| !s.trim().is_empty());
        let has_thread = input
            .review_thread_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        if !has_body && (!has_thread || input.resolved.is_none()) {
            return Err(McpToolError::invalid(
                "Pass body, or reviewThreadId with resolved.",
            ));
        }
        if !has_thread && input.resolved.is_some() {
            return Err(McpToolError::invalid("resolved needs reviewThreadId."));
        }

        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let target = self.resolve_pr_number_target(args, &thread_id, &root).await?;
        let number = target.number;
        let outcome = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::respond_pull_request(root, number, &input)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        Ok(json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "url": target.url,
            "replied": outcome.replied,
            "resolved": outcome.resolved,
        }))
    }

    pub(super) async fn pull_request_review(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_pr_write_allowed(&thread_id)?;

        let verdict = PullRequestReviewVerdict::parse(&required_str(args, &["verdict"])?)
            .map_err(|e| McpToolError::invalid(e.to_string()))?;
        let expected_head_sha = optional_str(args, &["expectedHeadSha", "expected_head_sha"])?;
        if verdict == PullRequestReviewVerdict::Approve && expected_head_sha.is_none() {
            return Err(McpToolError::invalid(
                "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.",
            ));
        }
        let body = optional_str(args, &["body"])?;
        let comments = parse_inline_review_comments(args)?;
        let input = ReviewPullRequestInput {
            verdict,
            expected_head_sha,
            body,
            comments,
        };

        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let target = self.resolve_pr_number_target(args, &thread_id, &root).await?;
        let root_for_call = root.clone();
        let number = target.number;
        tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::review_pull_request(root_for_call, number, &input)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        self.pr_watcher.invalidate_workspace(&root);
        Ok(json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "url": target.url,
        }))
    }

    pub(super) async fn pull_request_merge(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_pr_write_allowed(&thread_id)?;

        let expected_head_sha = optional_str(args, &["expectedHeadSha", "expected_head_sha"])?;
        let method = match optional_str(args, &["method"])?.as_deref() {
            Some(raw) => PullRequestMergeMethod::parse(raw)
                .map_err(|e| McpToolError::invalid(e.to_string()))?,
            None => PullRequestMergeMethod::Merge,
        };
        let auto = optional_bool(args, &["auto"])?.unwrap_or(false);
        let input = MergePullRequestInput {
            expected_head_sha,
            method,
            auto,
        };

        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let target = self.resolve_pr_number_target(args, &thread_id, &root).await?;
        let root_for_call = root.clone();
        let number = target.number;
        let outcome = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::merge_pull_request(root_for_call, number, &input)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        self.pr_watcher.invalidate_workspace(&root);
        let ended_now = !auto
            || matches!(outcome.state.as_deref(), Some("merged") | Some("closed"));
        if ended_now {
            let _ = self.pr_watcher.suppress_watch_on_self_end(
                &self.orchestrator,
                &thread_id,
                &target.host,
                &target.repository,
                target.number,
                outcome.updated_info.as_ref(),
            );
        } else if let Some(ref info) = outcome.updated_info
            && let Ok(db) = self.orchestrator.db().lock()
        {
            let _ = ProjectionStore::update_thread_pull_request_snapshot(
                db.connection(),
                &thread_id,
                &target.host,
                &target.repository,
                target.number,
                info,
            );
        }

        let mut out = json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "url": target.url,
            "state": outcome.state,
            "autoMergeEnabled": outcome.auto_merge_enabled,
        });
        if let Some(note) = outcome.note {
            out["note"] = json!(note);
        }
        Ok(out)
    }
}

fn parse_inline_review_comments(args: &Value) -> Result<Vec<InlineReviewComment>, McpToolError> {
    let Some(val) = arg_value(args, &["comments"]) else {
        return Ok(Vec::new());
    };
    let arr = val
        .as_array()
        .ok_or_else(|| McpToolError::invalid("Argument `comments` must be an array."))?;
    if arr.len() > 50 {
        return Err(McpToolError::invalid(
            "Argument `comments` accepts at most 50 inline comments.",
        ));
    }
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let obj = item.as_object().ok_or_else(|| {
            McpToolError::invalid(format!("comments[{idx}] must be an object."))
        })?;
        let path = obj
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                McpToolError::invalid(format!("comments[{idx}].path must be a non-empty string."))
            })?
            .to_owned();
        let line = obj
            .get("line")
            .and_then(Value::as_u64)
            .filter(|n| *n > 0)
            .ok_or_else(|| {
                McpToolError::invalid(format!("comments[{idx}].line must be a positive integer."))
            })?;
        let start_line = match obj.get("startLine").or_else(|| obj.get("start_line")) {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_u64().filter(|n| *n > 0).ok_or_else(|| {
                McpToolError::invalid(format!(
                    "comments[{idx}].startLine must be a positive integer."
                ))
            })?),
        };
        let side = match obj.get("side").and_then(Value::as_str) {
            None => ReviewCommentSide::New,
            Some(raw) => {
                ReviewCommentSide::parse(raw).map_err(|e| McpToolError::invalid(e.to_string()))?
            }
        };
        let body = obj
            .get("body")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                McpToolError::invalid(format!("comments[{idx}].body must be a non-empty string."))
            })?
            .to_owned();
        out.push(InlineReviewComment {
            path,
            line,
            start_line,
            side,
            body,
        });
    }
    Ok(out)
}
