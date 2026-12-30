use super::*;
use cgear_contracts::ModelSelection;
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
            "name": "cgear_project_clone",
            "description": "Clone a Git repository into a new or empty destination directory. Supports https://, http://, ssh://, file://, or git@host:path URLs. Register after with `cgear_project_create`, or pass `register: true`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "Git repository URL to clone." },
                    "destinationDir": { "type": "string", "description": "Optional target directory path (must be new or empty)." },
                    "name": { "type": "string", "description": "Optional folder/project name when destinationDir is omitted." },
                    "branch": { "type": "string", "description": "Optional branch or tag to check out." },
                    "register": { "type": "boolean", "description": "If true, immediately register the cloned repository as a project (default false)." }
                },
                "required": ["url"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Clone a git repository",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "cgear_project_create",
            "description": "Register a project folder. Set `createWorkspaceRootIfMissing: true` to create it. Rejects already-registered folders.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Display name for the project." },
                    "workspaceRoot": { "type": "string", "description": "Directory path for the project workspace." },
                    "createWorkspaceRootIfMissing": { "type": "boolean", "description": "Create workspaceRoot directory if missing (default false)." },
                    "defaultModelSelection": {
                        "type": "object",
                        "properties": {
                            "instanceId": { "type": "string" },
                            "model": { "type": "string" },
                            "options": { "type": "array" }
                        },
                        "required": ["instanceId", "model"]
                    }
                },
                "required": ["title", "workspaceRoot"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Create a project",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false
            }
        }),
        json!({
            "name": "cgear_project_update",
            "description": "Update a project's title or default model selection. Omitted fields remain unchanged; pass `defaultModelSelection: null` to clear.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Project ID to update." },
                    "title": { "type": "string", "description": "New project title." },
                    "defaultModelSelection": {
                        "type": ["object", "null"],
                        "properties": {
                            "instanceId": { "type": "string" },
                            "model": { "type": "string" },
                            "options": { "type": "array" }
                        },
                        "required": ["instanceId", "model"]
                    }
                },
                "required": ["projectId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Update a project",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_project_delete",
            "description": "Delete a project from the registry. Non-empty projects require `force: true`. Files on disk remain untouched.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Project ID to delete." },
                    "force": { "type": "boolean", "description": "Delete even if active threads belong to this project (default false)." }
                },
                "required": ["projectId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Delete a project",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false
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
        json!({
            "name": "cgear_worktree_handoff",
            "description": "Hand off an active git worktree from a source thread to a target thread in the same project (or create a new target thread if targetThreadId is omitted). Detaches the source cleanly and reports branch, base commit, and dirty status/diff summary.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sourceThreadId": { "type": "string", "description": "Source thread owning the worktree (defaults to this thread)." },
                    "targetThreadId": { "type": "string", "description": "Existing target thread in the same project to receive the worktree. Omit to create a new thread." },
                    "title": { "type": "string", "description": "Title when creating a new target thread." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Hand off worktree between threads",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false
            }
        }),
    ]
}

impl OrchestratorMcpService {
    fn ensure_project_write_allowed(&self) -> Result<(), McpToolError> {
        let caller = self.parent_thread()?;
        if caller.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Project mutations are not allowed on fenced peer links.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&caller) {
            return Err(McpToolError::forbidden(reason));
        }
        Ok(())
    }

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

    fn ensure_scratch_project_read_access(
        &self,
        conn: &rusqlite::Connection,
        project: &cgear_contracts::ProjectShell,
    ) -> Result<(), McpToolError> {
        if project.project_kind != cgear_contracts::ProjectKind::TopicScratch {
            return Ok(());
        }
        let allowed = ProjectionStore::get_topic_by_scratch_project_id(conn, &project.id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .map(|topic| {
                ProjectionStore::is_thread_member_of_topic(
                    conn,
                    &self.scope.parent_thread_id,
                    &topic.id,
                )
                    .map_err(|e| McpToolError::internal(e.to_string()))
            })
            .transpose()?
            .unwrap_or(false);
        if !allowed {
            return Err(McpToolError::forbidden(format!(
                "Project `{}` is a private topic scratch workspace.",
                project.id
            )));
        }
        Ok(())
    }

    pub(super) fn cgear_project_read(&self, args: &Value) -> Result<Value, McpToolError> {
        let project_id = ProjectId::new(required_str(args, &["projectId", "project_id"])?);
        let project = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let project = ProjectionStore::get_project_shell(db.connection(), &project_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!("Project `{project_id}` not found."))
                })?;
            self.ensure_scratch_project_read_access(db.connection(), &project)?;
            project
        };
        serde_json::to_value(&project).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn cgear_project_clone(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_project_write_allowed()?;
        let url = required_str(args, &["url"])?;
        let destination_dir = optional_str(args, &["destinationDir", "destination_dir"])?;
        let name = optional_str(args, &["name"])?;
        let branch = optional_str(args, &["branch"])?;
        let register = optional_bool(args, &["register"])?.unwrap_or(false);

        let projects_root = self.projects_root.clone().unwrap_or_else(|| {
            if let Ok(env_root) = std::env::var("CGEAR_PROJECTS_ROOT")
                && !env_root.trim().is_empty()
            {
                return PathBuf::from(env_root.trim());
            }
            std::env::temp_dir().join("cgear-projects")
        });

        let (dest, title) = crate::workspace_api::resolve_clone_destination(
            &projects_root,
            &url,
            destination_dir.as_deref(),
            name.as_deref(),
        )
        .map_err(|err| McpToolError::invalid(err.message()))?;

        let overlaps_scratch = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::has_topic_scratch_project_overlapping_path(
                db.connection(),
                &dest.to_string_lossy(),
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        if overlaps_scratch || self.orchestrator.overlaps_topic_cwd_root(&dest.to_string_lossy()) {
            return Err(McpToolError::forbidden(
                "Cannot clone a repository into a private topic scratch workspace.",
            ));
        }

        let valid_branch = branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(cgear_workspace::clone::validate_branch_name)
            .transpose()
            .map_err(|e| McpToolError::invalid(e.to_string()))?;

        let req = cgear_workspace::clone::CloneRepositoryRequest {
            url,
            destination_dir: dest,
            branch: valid_branch,
            timeout: None,
        };
        let cloned =
            tokio::task::spawn_blocking(move || cgear_workspace::clone::clone_repository(req))
                .await
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .map_err(|e| McpToolError::new("clone_failed", e.to_string()))?;

        let path_str = cloned.path.to_string_lossy().into_owned();
        let mut out = json!({
            "path": path_str,
            "remoteUrl": cloned.remote_url,
            "repository": cloned.repository,
            "branch": cloned.branch,
        });

        if register {
            let project_id = ProjectId::generate();
            let receipt = self
                .orchestrator
                .dispatch_with_ceiling(
                    OrchestrationCommand::ProjectCreate {
                        command_id: CommandId::generate(),
                        project_id: project_id.clone(),
                        title,
                        workspace_root: path_str,
                        default_model_selection: None,
                    },
                    self.scope.effective_runtime_mode,
                )
                .await
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            if receipt.status != CommandReceiptStatus::Accepted {
                return Err(McpToolError::new(
                    "project_create_failed",
                    receipt
                        .error
                        .unwrap_or_else(|| "Failed to register cloned project.".to_owned()),
                ));
            }
            let project = self
                .orchestrator
                .get_project_shell(&project_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            if let Some(proj) = project {
                out["project"] =
                    serde_json::to_value(&proj).map_err(|e| McpToolError::internal(e.to_string()))?;
            }
        }

        Ok(out)
    }

    pub(super) async fn cgear_project_create(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_project_write_allowed()?;
        let title = required_str(args, &["title"])?;
        let raw_root = required_str(args, &["workspaceRoot", "workspace_root"])?;
        let create_if_missing = optional_bool(
            args,
            &["createWorkspaceRootIfMissing", "create_workspace_root_if_missing"],
        )?
        .unwrap_or(false);
        let default_model_selection = match arg_value(
            args,
            &["defaultModelSelection", "default_model_selection"],
        ) {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                serde_json::from_value::<ModelSelection>(v.clone())
                    .map_err(|e| McpToolError::invalid(format!("Invalid `defaultModelSelection`: {e}")))?,
            ),
        };

        let overlaps_scratch = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::has_topic_scratch_project_overlapping_path(db.connection(), &raw_root)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        if overlaps_scratch || self.orchestrator.overlaps_topic_cwd_root(&raw_root) {
            return Err(McpToolError::forbidden(format!(
                "workspaceRoot `{raw_root}` belongs to a private topic scratch workspace."
            )));
        }

        let root_path = PathBuf::from(&raw_root);
        if create_if_missing && !root_path.exists() {
            std::fs::create_dir_all(&root_path).map_err(|e| {
                McpToolError::invalid(format!(
                    "Failed to create workspaceRoot {}: {e}",
                    root_path.display()
                ))
            })?;
        }
        let canonical = std::fs::canonicalize(&root_path).map_err(|e| {
            McpToolError::invalid(format!(
                "workspaceRoot `{}` does not exist or cannot be resolved: {e}",
                root_path.display()
            ))
        })?;
        if !canonical.is_dir() {
            return Err(McpToolError::invalid(format!(
                "workspaceRoot `{}` is not a directory.",
                canonical.display()
            )));
        }
        let canonical_str = canonical.to_string_lossy().into_owned();

        let duplicate = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::list_projects(db.connection(), false)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .into_iter()
                .find(|p| {
                    p.workspace_root == canonical_str
                        || std::fs::canonicalize(&p.workspace_root)
                            .map(|c| c == canonical)
                            .unwrap_or(false)
                })
        };
        if let Some(existing) = duplicate {
            return Err(McpToolError::new(
                "project_exists",
                format!(
                    "Folder `{}` is already registered as project `{}` ({}).",
                    canonical.display(),
                    existing.title,
                    existing.id
                ),
            ));
        }

        let project_id = ProjectId::generate();
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::ProjectCreate {
                    command_id: CommandId::generate(),
                    project_id: project_id.clone(),
                    title,
                    workspace_root: canonical_str,
                    default_model_selection,
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        if receipt.status != CommandReceiptStatus::Accepted {
            return Err(McpToolError::new(
                "project_create_failed",
                receipt
                    .error
                    .unwrap_or_else(|| "Failed to create project.".to_owned()),
            ));
        }

        let project = self
            .orchestrator
            .get_project_shell(&project_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::internal("Created project not found."))?;
        serde_json::to_value(&project).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn cgear_project_update(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_project_write_allowed()?;
        let project_id = ProjectId::new(required_str(args, &["projectId", "project_id"])?);
        if let Some(existing) = self
            .orchestrator
            .get_project_shell(&project_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            && existing.project_kind == cgear_contracts::ProjectKind::TopicScratch
        {
            return Err(McpToolError::forbidden(format!(
                "Project `{project_id}` is a private topic scratch workspace and cannot be updated directly."
            )));
        }
        let title = optional_str(args, &["title"])?;
        let raw_model = args
            .as_object()
            .and_then(|obj| {
                obj.get("defaultModelSelection")
                    .or_else(|| obj.get("default_model_selection"))
            });
        let (default_model_selection, clear_default_model) = match raw_model {
            None => (None, false),
            Some(Value::Null) => (None, true),
            Some(v) => (
                Some(serde_json::from_value::<ModelSelection>(v.clone()).map_err(|e| {
                    McpToolError::invalid(format!("Invalid `defaultModelSelection`: {e}"))
                })?),
                false,
            ),
        };

        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::ProjectUpdate {
                    command_id: CommandId::generate(),
                    project_id: project_id.clone(),
                    title,
                    default_model_selection,
                    clear_default_model,
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        if receipt.status != CommandReceiptStatus::Accepted {
            return Err(McpToolError::new(
                "project_update_failed",
                receipt
                    .error
                    .unwrap_or_else(|| "Failed to update project.".to_owned()),
            ));
        }

        let project = self
            .orchestrator
            .get_project_shell(&project_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Project `{project_id}` not found.")))?;
        serde_json::to_value(&project).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn cgear_project_delete(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_project_write_allowed()?;
        let project_id = ProjectId::new(required_str(args, &["projectId", "project_id"])?);
        let force = optional_bool(args, &["force"])?.unwrap_or(false);

        let (project, thread_count) = {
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
            if project.project_kind == cgear_contracts::ProjectKind::TopicScratch {
                return Err(McpToolError::forbidden(format!(
                    "Project `{project_id}` is a private topic scratch workspace and cannot be deleted directly."
                )));
            }
            let threads = ProjectionStore::list_threads(conn, false)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let count = threads
                .into_iter()
                .filter(|t| t.project_id.as_ref() == Some(&project_id))
                .count();
            (project, count)
        };

        if thread_count > 0 && !force {
            return Err(McpToolError::new(
                "project_not_empty",
                format!(
                    "Project `{project_id}` has {thread_count} active thread(s). Pass `force: true` to delete it (files on disk remain)."
                ),
            ));
        }

        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::ProjectDelete {
                    command_id: CommandId::generate(),
                    project_id: project_id.clone(),
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        if receipt.status != CommandReceiptStatus::Accepted {
            return Err(McpToolError::new(
                "project_delete_failed",
                receipt
                    .error
                    .unwrap_or_else(|| "Failed to delete project.".to_owned()),
            ));
        }

        Ok(json!({
            "deleted": true,
            "projectId": project_id,
            "threadCount": thread_count,
            "project": project,
        }))
    }

    pub(super) async fn cgear_worktree_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let parent = self.parent_thread()?;
        let explicit_project_id = optional_str(args, &["projectId", "project_id"])?.map(ProjectId::new);
        let (project, worktrees) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let caller_topic = ProjectionStore::get_topic_by_lead_thread_id(
                conn,
                &self.scope.parent_thread_id,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?;
            let project_id = match explicit_project_id {
                Some(pid) => pid,
                None => {
                    if let Some(ref topic) = caller_topic {
                        if let Some(primary) = topic.projects.iter().find(|b| b.is_primary) {
                            primary.project_id.clone()
                        } else if topic.projects.len() == 1 {
                            topic.projects[0].project_id.clone()
                        } else if topic.projects.is_empty() {
                            return Err(McpToolError::invalid(
                                "This Topic has no bound projects. Bind a project or pass `projectId`.",
                            ));
                        } else {
                            return Err(McpToolError::invalid(
                                "This Topic has multiple bound projects and no primary project. Pass `projectId`.",
                            ));
                        }
                    } else {
                        parent.project_id.clone().ok_or_else(|| {
                            McpToolError::invalid(
                                "This Topic has no bound projects. Bind a project or pass `projectId`.",
                            )
                        })?
                    }
                }
            };
            let project = ProjectionStore::get_project_shell(conn, &project_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!("Project `{project_id}` not found."))
                })?;
            if project.project_kind == cgear_contracts::ProjectKind::TopicScratch {
                return Err(McpToolError::forbidden(format!(
                    "Project `{project_id}` is a private topic scratch workspace and cannot be inspected."
                )));
            }
            if let Some(ref topic) = caller_topic
                && !topic.projects.iter().any(|b| b.project_id == project_id)
            {
                return Err(McpToolError::forbidden(format!(
                    "Project `{project_id}` is not bound to this Topic."
                )));
            }
            let threads = ProjectionStore::list_threads(conn, false)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let mut worktrees: Vec<Value> = Vec::new();
            for t in threads {
                if t.project_id.as_ref() != Some(&project_id) {
                    continue;
                }
                if !self.is_thread_visible_to_caller(conn, &parent, &t)? {
                    continue;
                }
                if let Some(ws) = t.workspace {
                    worktrees.push(json!({
                        "threadId": t.id,
                        "title": t.title,
                        "workspaceMode": ws.mode,
                        "rootPath": ws.root_path,
                        "branch": ws.branch,
                        "baseCommit": ws.base_commit,
                    }));
                }
            }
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
            ProjectionStore::resolve_effective_project(db.connection(), &thread)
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

    pub(super) async fn cgear_worktree_handoff(&self, args: &Value) -> Result<Value, McpToolError> {
        let caller = self.parent_thread()?;
        if caller.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Worktree handoff is not allowed on fenced peer links.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&caller) {
            return Err(McpToolError::forbidden(reason));
        }

        let source_id = optional_str(args, &["sourceThreadId", "source_thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let source = match self.ensure_topic_lead_child_scope(&source_id)? {
            Some(shell) => shell,
            None => self.ensure_thread_in_project(&source_id)?,
        };
        if source.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Worktree handoff is not allowed on fenced source threads.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&source) {
            return Err(McpToolError::forbidden(reason));
        }

        let source_gate = self
            .workspace_gates
            .exclusive(&source_id)
            .map_err(|err| McpToolError::new("handoff_locked", err.message()))?;

        let target_id = if let Some(raw_target) =
            optional_str(args, &["targetThreadId", "target_thread_id"])?
        {
            let tid = ThreadId::new(raw_target);
            let target = match self.ensure_topic_lead_child_scope(&tid)? {
                Some(shell) => shell,
                None => self.ensure_thread_in_project(&tid)?,
            };
            if target.link_origin.as_ref().is_some_and(|link| link.fenced) {
                return Err(McpToolError::forbidden(
                    "Worktree handoff is not allowed on fenced target threads.",
                ));
            }
            if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&target) {
                return Err(McpToolError::forbidden(reason));
            }
            tid
        } else {
            let is_topic_lead = {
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
            if is_topic_lead {
                return Err(McpToolError::invalid(
                    "Topic Lead must specify an explicit `targetThreadId` belonging to its Topic when calling `cgear_worktree_handoff`.",
                ));
            }
            let new_tid = ThreadId::generate();
            let title = optional_str(args, &["title"])?
                .unwrap_or_else(|| format!("Handoff: {}", source.title));
            let source_project_id = {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                ProjectionStore::resolve_effective_project_id(db.connection(), &source)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .ok_or_else(|| {
                        McpToolError::invalid("Topic has no bound project. Bind a project first.")
                    })?
            };
            let receipt = self
                .orchestrator
                .dispatch_with_ceiling(
                    OrchestrationCommand::ThreadCreate {
                        command_id: CommandId::generate(),
                        thread_id: new_tid.clone(),
                        project_id: source_project_id,
                        title,
                        model_selection: source.model_selection.clone(),
                        runtime_mode: narrow_runtime_mode(
                            source.runtime_mode,
                            self.scope.effective_runtime_mode,
                        ),
                        interaction_mode: source.interaction_mode,
                        created_by: Actor::Agent,
                        creation_source: CreationSource::Mcp,
                        initial_text: None,
                        worktree_base_ref: None,
                        worktree_branch: None,
                        worktree_pull_request: None,
                        worktree_repositories: Vec::new(),
                        workspace_mode: Some(WorkspaceMode::Shared),
                        link_origin: None,
                        output_schema: None,
                    },
                    self.scope.effective_runtime_mode,
                )
                .await
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            if receipt.status != CommandReceiptStatus::Accepted {
                return Err(McpToolError::new(
                    "thread_create_failed",
                    receipt
                        .error
                        .unwrap_or_else(|| "Failed to create target thread for worktree handoff.".to_owned()),
                ));
            }
            new_tid
        };

        let _target_gate = self
            .workspace_gates
            .exclusive(&target_id)
            .map_err(|err| McpToolError::new("handoff_locked", err.message()))?;

        let allowed_source_run = if source_id == self.scope.parent_thread_id {
            Some(&self.scope.parent_run_id)
        } else {
            None
        };
        let binding = self
            .orchestrator
            .handoff_worktree(&source_id, &target_id, allowed_source_run)
            .map_err(|e| McpToolError::new("worktree_handoff_failed", e.to_string()))?;

        drop(source_gate);

        let root_for_git = binding.root_path.clone();
        let (branch, dirty, changed_files, diff_summary) =
            tokio::task::spawn_blocking(move || {
                let status = cgear_workspace::vcs::git_status(&root_for_git).ok();
                let diff = cgear_workspace::vcs::git_diff_scoped(
                    &root_for_git,
                    cgear_contracts::GitDiffScope::Working,
                    None,
                    None,
                    None,
                    false,
                )
                .ok();
                let branch = status.as_ref().and_then(|s| s.branch.clone());
                let changed: Vec<String> = status
                    .as_ref()
                    .map(|s| s.entries.iter().map(|e| e.path.clone()).collect())
                    .unwrap_or_default();
                let dirty = !changed.is_empty();
                let summary = diff
                    .map(|d| {
                        let line_count = d.patch.lines().count();
                        if d.patch.is_empty() {
                            String::new()
                        } else {
                            let preview: String = d.patch.lines().take(40).collect::<Vec<_>>().join("\n");
                            if line_count > 40 {
                                format!("{preview}\n... ({} more lines)", line_count - 40)
                            } else {
                                preview
                            }
                        }
                    })
                    .unwrap_or_default();
                (branch, dirty, changed, summary)
            })
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;

        Ok(json!({
            "sourceThreadId": source_id,
            "targetThreadId": target_id,
            "projectId": source.project_id,
            "worktreePath": binding.root_path,
            "branch": branch.or(binding.branch),
            "baseCommit": binding.base_commit,
            "dirty": dirty,
            "changedFiles": changed_files,
            "diffSummary": diff_summary,
        }))
    }
}
