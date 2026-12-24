use super::*;
use std::path::PathBuf;

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_project_list",
            "description": "List registered projects.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "includeArchived": { "type": "boolean", "description": "Include archived projects (default false)." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List projects",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_project_read",
            "description": "Read one project by ID, including its workspace root and defaults.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Project ID to read." }
                },
                "required": ["projectId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read a project",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_worktree_list",
            "description": "List git branches and active thread worktrees for a project workspace.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Optional project ID (defaults to this thread's project)." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List worktrees and branches",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_worktree_status",
            "description": "Report a thread's worktree attachment, branch, paths, and git working-tree status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Optional thread ID (defaults to this thread)." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Get thread worktree status",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
    ]
}

impl OrchestratorMcpService {
    pub(super) fn cgear_project_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let include_archived = optional_bool(args, &["includeArchived", "include_archived"])?
            .unwrap_or(false);
        let projects = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::list_projects(db.connection(), include_archived)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        Ok(json!({ "projects": projects }))
    }

    pub(super) fn cgear_project_read(&self, args: &Value) -> Result<Value, McpToolError> {
        let project_id = ProjectId::new(required_str(args, &["projectId", "project_id"])?);
        let project = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_project_shell(db.connection(), &project_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        }
        .ok_or_else(|| McpToolError::not_found(format!("Project `{project_id}` not found.")))?;
        serde_json::to_value(&project).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn cgear_worktree_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let parent = self.parent_thread()?;
        let project_id = optional_str(args, &["projectId", "project_id"])?
            .map(ProjectId::new)
            .unwrap_or_else(|| parent.project_id.clone());
        let (project, worktrees) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let project = ProjectionStore::get_project_shell(conn, &project_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!("Project `{project_id}` not found."))
                })?;
            let threads = ProjectionStore::list_threads(conn, false)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let worktrees: Vec<Value> = threads
                .into_iter()
                .filter(|t| t.project_id == project_id)
                .filter_map(|t| {
                    t.workspace.map(|ws| {
                        json!({
                            "threadId": t.id,
                            "title": t.title,
                            "workspaceMode": ws.mode,
                            "rootPath": ws.root_path,
                            "branch": ws.branch,
                            "baseCommit": ws.base_commit,
                        })
                    })
                })
                .collect();
            (project, worktrees)
        };

        let root_path = PathBuf::from(&project.workspace_root);
        let branches_res = tokio::task::spawn_blocking(move || {
            cgear_workspace::vcs::git_list_branches(&root_path)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?;

        match branches_res {
            Ok(snapshot) => Ok(json!({
                "projectId": project.id,
                "workspaceRoot": project.workspace_root,
                "isRepo": snapshot.is_repo,
                "currentBranch": snapshot.current,
                "branches": snapshot.branches,
                "worktrees": worktrees,
            })),
            Err(err) => Ok(json!({
                "projectId": project.id,
                "workspaceRoot": project.workspace_root,
                "isRepo": false,
                "currentBranch": Value::Null,
                "branches": [],
                "worktrees": worktrees,
                "error": err.to_string(),
            })),
        }
    }

    pub(super) async fn cgear_worktree_status(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let thread = self.ensure_thread_in_project(&thread_id)?;
        let project_root = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_project_shell(db.connection(), &thread.project_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .map(|p| p.workspace_root)
        }
        .unwrap_or_default();
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let attached = thread.workspace.is_some();
        let worktree_path = thread.workspace.as_ref().map(|ws| ws.root_path.clone());
        let workspace_mode = thread.workspace.as_ref().map(|ws| ws.mode);
        let root_for_status = root.clone();
        let status = tokio::task::spawn_blocking(move || {
            cgear_workspace::vcs::git_status(root_for_status)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("git_error", e.to_string()))?;

        Ok(json!({
            "threadId": thread.id,
            "projectId": thread.project_id,
            "workspaceMode": workspace_mode,
            "attached": attached,
            "worktreePath": worktree_path,
            "projectRoot": project_root,
            "branch": status.branch,
            "status": status,
        }))
    }
}
