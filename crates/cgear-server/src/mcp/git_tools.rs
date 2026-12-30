//! Strict read-only Git MCP tools (`cgear_git_status`, `cgear_git_diff`, `cgear_git_log`).
//!
//! All three tools are scoped to a bound user project or an authorized Worker's worktree.
//! Private `topic_scratch` workspaces, unbound projects, external threads, and `blind`
//! Workers are always rejected.

use super::*;
use cgear_contracts::ProjectKind;
use cgear_workspace::vcs::{
    DEFAULT_READONLY_DIFF_MAX_BYTES, DEFAULT_READONLY_LOG_LIMIT, DEFAULT_READONLY_LOG_MAX_BYTES,
    DEFAULT_READONLY_STATUS_MAX_FILES, MAX_READONLY_DIFF_MAX_BYTES, MAX_READONLY_LOG_LIMIT,
    MAX_READONLY_LOG_MAX_BYTES, MAX_READONLY_STATUS_MAX_FILES, MIN_READONLY_DIFF_MAX_BYTES,
    MIN_READONLY_LOG_MAX_BYTES, ReadOnlyGitDiffRequest, ReadOnlyGitLogRequest,
};

pub(super) struct ResolvedRepoTarget {
    pub(super) project_id: ProjectId,
    pub(super) thread_id: Option<ThreadId>,
    pub(super) root: String,
}

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_git_status",
            "description": "Read-only Git status summary (branch, HEAD, ahead/behind, bounded dirty/untracked files) for a bound project or Worker worktree. Rejects topic_scratch.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Bound project ID (mutually exclusive with threadId)." },
                    "threadId": { "type": "string", "description": "Authorized thread/Worker ID to inspect its worktree (mutually exclusive with projectId)." },
                    "maxFiles": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_READONLY_STATUS_MAX_FILES,
                        "description": "Maximum changed file entries to return (default 50)."
                    }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read-only git status",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "cgear_git_diff",
            "description": "Read-only, byte-bounded Git diff (or `--stat`) for a bound project or Worker worktree. Defaults to working tree vs HEAD. Rejects topic_scratch, flag-like refs, and range/colon ref syntax.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Bound project ID (mutually exclusive with threadId)." },
                    "threadId": { "type": "string", "description": "Authorized thread/Worker ID to inspect its worktree (mutually exclusive with projectId)." },
                    "statOnly": { "type": "boolean", "description": "Return `--stat` summary instead of full patch (default false)." },
                    "staged": { "type": "boolean", "description": "Diff staged index against HEAD (cannot be combined with baseRef/headRef)." },
                    "baseRef": { "type": "string", "description": "Verified base commit/branch/tag ref. Alone, diffs against working tree." },
                    "headRef": { "type": "string", "description": "Verified head commit/branch/tag ref. Alone, diffs against its parent commit." },
                    "path": { "type": "string", "description": "Optional workspace-relative path filter (passed after `--`)." },
                    "maxBytes": {
                        "type": "integer",
                        "minimum": MIN_READONLY_DIFF_MAX_BYTES,
                        "maximum": MAX_READONLY_DIFF_MAX_BYTES,
                        "description": "Maximum output bytes (default 16000)."
                    }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read-only git diff",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "cgear_git_log",
            "description": "Read-only, bounded Git commit log for a bound project or Worker worktree. Rejects topic_scratch and unsafe refs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Bound project ID (mutually exclusive with threadId)." },
                    "threadId": { "type": "string", "description": "Authorized thread/Worker ID to inspect its worktree (mutually exclusive with projectId)." },
                    "ref": { "type": "string", "description": "Optional verified commit/branch/tag ref (default HEAD)." },
                    "path": { "type": "string", "description": "Optional workspace-relative path filter (passed after `--`)." },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_READONLY_LOG_LIMIT,
                        "description": "Maximum commits to return (default 20, max 50)."
                    },
                    "maxBytes": {
                        "type": "integer",
                        "minimum": MIN_READONLY_LOG_MAX_BYTES,
                        "maximum": MAX_READONLY_LOG_MAX_BYTES,
                        "description": "Maximum serialized commit JSON bytes (default 16000)."
                    }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read-only git log",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
    ]
}

fn ensure_not_scratch_path(conn: &rusqlite::Connection, path: &str) -> Result<(), McpToolError> {
    if ProjectionStore::has_topic_scratch_project_overlapping_path(conn, path)
        .map_err(|e| McpToolError::internal(e.to_string()))?
    {
        return Err(McpToolError::forbidden(
            "Refusing to access a private topic scratch workspace.",
        ));
    }
    Ok(())
}

impl OrchestratorMcpService {
    /// Resolves a read-only repository target (`projectId` XOR `threadId`, or caller default)
    /// while strictly rejecting `topic_scratch`, unbound projects, external threads, and blind Workers.
    pub(super) fn resolve_readonly_repo_target(
        &self,
        args: &Value,
    ) -> Result<ResolvedRepoTarget, McpToolError> {
        let parent = self.parent_thread()?;
        if parent.context_policy == cgear_contracts::ThreadContextPolicy::Blind {
            return Err(McpToolError::forbidden(
                "Repository inspection tools are blocked for blind context-policy sessions.",
            ));
        }
        let project_id_arg = optional_str(args, &["projectId", "project_id"])?.map(ProjectId::new);
        let thread_id_arg = optional_str(args, &["threadId", "thread_id"])?.map(ThreadId::new);
        if project_id_arg.is_some() && thread_id_arg.is_some() {
            return Err(McpToolError::invalid(
                "Pass either `projectId` or `threadId`, not both.",
            ));
        }

        if let Some(tid) = thread_id_arg {
            let target = self.ensure_thread_in_project(&tid)?;
            let root = {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                let conn = db.connection();
                let project = ProjectionStore::resolve_effective_project(conn, &target)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .ok_or_else(|| {
                        McpToolError::invalid("Topic has no bound project. Bind a project first.")
                    })?;
                if project.project_kind == ProjectKind::TopicScratch {
                    return Err(McpToolError::forbidden(
                        "Refusing to inspect a private topic scratch workspace.",
                    ));
                }
                let root = target
                    .workspace
                    .as_ref()
                    .map(|ws| ws.root_path.trim())
                    .filter(|r| !r.is_empty())
                    .unwrap_or_else(|| project.workspace_root.trim())
                    .to_owned();
                if root.is_empty() {
                    return Err(McpToolError::invalid(format!(
                        "Thread `{tid}` has no configured workspace root."
                    )));
                }
                ensure_not_scratch_path(conn, &root)?;
                root
            };
            let target_project_id = match target.project_id.clone() {
                Some(pid) => pid,
                None => {
                    let db = self.orchestrator.db().lock().expect("database mutex poisoned");
                    ProjectionStore::resolve_effective_project_id(db.connection(), &target)
                        .ok()
                        .flatten()
                        .expect("effective project resolved above")
                }
            };
            return Ok(ResolvedRepoTarget {
                project_id: target_project_id,
                thread_id: Some(target.id),
                root,
            });
        }

        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let conn = db.connection();
        let caller_topic =
            ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?;

        if let Some(pid) = project_id_arg {
            let project = ProjectionStore::get_project_shell(conn, &pid)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::not_found(format!("Project `{pid}` not found.")))?;
            if project.project_kind == ProjectKind::TopicScratch {
                return Err(McpToolError::forbidden(
                    "Refusing to inspect a private topic scratch workspace.",
                ));
            }
            if let Some(ref topic) = caller_topic {
                if !topic.projects.iter().any(|b| b.project_id == pid) {
                    return Err(McpToolError::forbidden(format!(
                        "Project `{pid}` is not bound to this Topic."
                    )));
                }
            } else if Some(&pid) != parent.project_id.as_ref() {
                return Err(McpToolError::forbidden(format!(
                    "Caller is not authorized to access project `{pid}`."
                )));
            }
            let root = project.workspace_root.trim().to_owned();
            if root.is_empty() {
                return Err(McpToolError::invalid(format!(
                    "Project `{pid}` has no configured workspace root."
                )));
            }
            ensure_not_scratch_path(conn, &root)?;
            return Ok(ResolvedRepoTarget {
                project_id: pid,
                thread_id: None,
                root,
            });
        }

        // Default when neither projectId nor threadId is specified.
        if let Some(topic) = caller_topic {
            let selected = if let Some(primary) = topic.projects.iter().find(|b| b.is_primary) {
                primary
            } else if topic.projects.len() == 1 {
                &topic.projects[0]
            } else if topic.projects.is_empty() {
                return Err(McpToolError::invalid(
                    "This Topic has no bound projects. Bind a project or pass `projectId` / `threadId`.",
                ));
            } else {
                return Err(McpToolError::invalid(
                    "This Topic has multiple bound projects and no primary project. Pass `projectId` or a Worker `threadId`.",
                ));
            };
            let project = ProjectionStore::get_project_shell(conn, &selected.project_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!("Project `{}` not found.", selected.project_id))
                })?;
            if project.project_kind == ProjectKind::TopicScratch {
                return Err(McpToolError::forbidden(
                    "Refusing to inspect a private topic scratch workspace.",
                ));
            }
            let root = project.workspace_root.trim().to_owned();
            if root.is_empty() {
                return Err(McpToolError::invalid(format!(
                    "Project `{}` has no configured workspace root.",
                    project.id
                )));
            }
            ensure_not_scratch_path(conn, &root)?;
            return Ok(ResolvedRepoTarget {
                project_id: project.id,
                thread_id: None,
                root,
            });
        }

        let Some(parent_project_id) = parent.project_id.clone() else {
            return Err(McpToolError::invalid(
                "This Topic has no bound projects. Bind a project or pass `projectId` / `threadId`.",
            ));
        };
        let project = ProjectionStore::get_project_shell(conn, &parent_project_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!("Project `{parent_project_id}` not found."))
            })?;
        if project.project_kind == ProjectKind::TopicScratch {
            return Err(McpToolError::forbidden(
                "Refusing to inspect a private topic scratch workspace.",
            ));
        }
        let root = parent
            .workspace
            .as_ref()
            .map(|ws| ws.root_path.trim())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| project.workspace_root.trim())
            .to_owned();
        if root.is_empty() {
            return Err(McpToolError::invalid(format!(
                "Thread `{}` has no configured workspace root.",
                parent.id
            )));
        }
        ensure_not_scratch_path(conn, &root)?;
        Ok(ResolvedRepoTarget {
            project_id: parent_project_id,
            thread_id: Some(parent.id),
            root,
        })
    }

    pub(super) async fn cgear_git_status(&self, args: &Value) -> Result<Value, McpToolError> {
        let target = self.resolve_readonly_repo_target(args)?;
        let max_files = match optional_u64(args, &["maxFiles", "max_files"])? {
            Some(n) => {
                let n = n as usize;
                if n == 0 || n > MAX_READONLY_STATUS_MAX_FILES {
                    return Err(McpToolError::invalid(format!(
                        "Argument `maxFiles` must be between 1 and {MAX_READONLY_STATUS_MAX_FILES}."
                    )));
                }
                n
            }
            None => DEFAULT_READONLY_STATUS_MAX_FILES,
        };
        let root = target.root.clone();
        let status = tokio::task::spawn_blocking(move || {
            cgear_workspace::vcs::readonly_git_status(&root, max_files)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("git_error", e.to_string()))?;

        let mut out = serde_json::to_value(&status)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        out["projectId"] = json!(target.project_id);
        out["threadId"] = json!(target.thread_id);
        Ok(out)
    }

    pub(super) async fn cgear_git_diff(&self, args: &Value) -> Result<Value, McpToolError> {
        let target = self.resolve_readonly_repo_target(args)?;
        let stat_only = optional_bool(args, &["statOnly", "stat_only"])?.unwrap_or(false);
        let staged = optional_bool(args, &["staged"])?.unwrap_or(false);
        let base_ref = optional_str(args, &["baseRef", "base_ref"])?;
        let head_ref = optional_str(args, &["headRef", "head_ref"])?;
        let path = optional_str(args, &["path"])?;
        let max_bytes = match optional_u64(args, &["maxBytes", "max_bytes"])? {
            Some(n) => {
                let n = n as usize;
                if !(MIN_READONLY_DIFF_MAX_BYTES..=MAX_READONLY_DIFF_MAX_BYTES).contains(&n) {
                    return Err(McpToolError::invalid(format!(
                        "Argument `maxBytes` must be between {MIN_READONLY_DIFF_MAX_BYTES} and {MAX_READONLY_DIFF_MAX_BYTES}."
                    )));
                }
                n
            }
            None => DEFAULT_READONLY_DIFF_MAX_BYTES,
        };
        if staged && (base_ref.is_some() || head_ref.is_some()) {
            return Err(McpToolError::invalid(
                "Cannot combine `staged` with `baseRef` or `headRef`.",
            ));
        }
        if let Some(ref b) = base_ref {
            cgear_workspace::vcs::validate_readonly_git_ref(b, "baseRef")
                .map_err(|e| McpToolError::invalid(e.to_string()))?;
        }
        if let Some(ref h) = head_ref {
            cgear_workspace::vcs::validate_readonly_git_ref(h, "headRef")
                .map_err(|e| McpToolError::invalid(e.to_string()))?;
        }
        if let Some(ref p) = path {
            cgear_workspace::vcs::validate_readonly_repo_path(p)
                .map_err(|e| McpToolError::invalid(e.to_string()))?;
        }

        let root = target.root.clone();
        let diff = tokio::task::spawn_blocking(move || {
            cgear_workspace::vcs::readonly_git_diff(
                &root,
                &ReadOnlyGitDiffRequest {
                    stat_only,
                    staged,
                    base_ref: base_ref.as_deref(),
                    head_ref: head_ref.as_deref(),
                    path: path.as_deref(),
                    max_bytes,
                },
            )
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("git_error", e.to_string()))?;

        let mut out = serde_json::to_value(&diff)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        out["projectId"] = json!(target.project_id);
        out["threadId"] = json!(target.thread_id);
        Ok(out)
    }

    pub(super) async fn cgear_git_log(&self, args: &Value) -> Result<Value, McpToolError> {
        let target = self.resolve_readonly_repo_target(args)?;
        let ref_name = optional_str(args, &["ref", "refName", "ref_name"])?;
        let path = optional_str(args, &["path"])?;
        let limit = match optional_u64(args, &["limit"])? {
            Some(n) => {
                let n = n as usize;
                if n == 0 || n > MAX_READONLY_LOG_LIMIT {
                    return Err(McpToolError::invalid(format!(
                        "Argument `limit` must be between 1 and {MAX_READONLY_LOG_LIMIT}."
                    )));
                }
                n
            }
            None => DEFAULT_READONLY_LOG_LIMIT,
        };
        let max_bytes = match optional_u64(args, &["maxBytes", "max_bytes"])? {
            Some(n) => {
                let n = n as usize;
                if !(MIN_READONLY_LOG_MAX_BYTES..=MAX_READONLY_LOG_MAX_BYTES).contains(&n) {
                    return Err(McpToolError::invalid(format!(
                        "Argument `maxBytes` must be between {MIN_READONLY_LOG_MAX_BYTES} and {MAX_READONLY_LOG_MAX_BYTES}."
                    )));
                }
                n
            }
            None => DEFAULT_READONLY_LOG_MAX_BYTES,
        };
        if let Some(ref r) = ref_name {
            cgear_workspace::vcs::validate_readonly_git_ref(r, "ref")
                .map_err(|e| McpToolError::invalid(e.to_string()))?;
        }
        if let Some(ref p) = path {
            cgear_workspace::vcs::validate_readonly_repo_path(p)
                .map_err(|e| McpToolError::invalid(e.to_string()))?;
        }

        let root = target.root.clone();
        let log = tokio::task::spawn_blocking(move || {
            cgear_workspace::vcs::readonly_git_log(
                &root,
                &ReadOnlyGitLogRequest {
                    ref_name: ref_name.as_deref(),
                    path: path.as_deref(),
                    limit,
                    max_bytes,
                },
            )
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("git_error", e.to_string()))?;

        let mut out = serde_json::to_value(&log)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        out["projectId"] = json!(target.project_id);
        out["threadId"] = json!(target.thread_id);
        Ok(out)
    }

    /// Ensures a Topic Lead only reads issues/PRs belonging to the authorized bound project's
    /// Git remote (preventing explicit `repository`/`url` overrides from querying unbound repos).
    /// Non-Lead threads retain existing behavior.
    pub(super) fn ensure_lead_remote_matches_project(
        &self,
        root: &str,
        target_host: &str,
        target_repository: &str,
    ) -> Result<(), McpToolError> {
        let is_lead = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_topic_by_lead_thread_id(
                db.connection(),
                &self.scope.parent_thread_id,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .is_some()
        };
        if !is_lead {
            return Ok(());
        }
        let Some(inferred) = cgear_workspace::forge::detect_forge_remote(std::path::Path::new(root))
        else {
            return Err(McpToolError::invalid(
                "Bound project has no configured Git remote for remote issue or PR reads.",
            ));
        };
        let inferred_repo = format!("{}/{}", inferred.owner, inferred.repo);
        if !inferred.host.eq_ignore_ascii_case(target_host)
            || !inferred_repo.eq_ignore_ascii_case(target_repository)
        {
            return Err(McpToolError::forbidden(format!(
                "Topic Lead may only access issues or pull requests in the bound project repository ({}/{}), not {}/{}.",
                inferred.host, inferred_repo, target_host, target_repository
            )));
        }
        Ok(())
    }
}
