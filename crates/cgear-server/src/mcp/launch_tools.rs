use super::*;
use cgear_contracts::{ModelSelection, WorktreeBranch};

const MAX_BATCH_CREATE_THREADS: usize = 20;

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "create_threads",
            "description": "Batch-create up to 20 top-level threads in a project checkout. Not delegation; for a single thread or its own worktree, use `cgear_thread_launch`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Optional project ID (defaults to this thread's project)." },
                    "threads": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 20,
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": { "type": "string" },
                                "prompt": { "type": "string", "maxLength": 120000 },
                                "modelSelection": {
                                    "type": "object",
                                    "properties": {
                                        "instanceId": { "type": "string" },
                                        "model": { "type": "string" },
                                        "options": { "type": "array" }
                                    },
                                    "required": ["instanceId", "model"]
                                },
                                "outputSchema": { "type": "object" }
                            },
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["threads"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Create top-level threads",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "cgear_thread_launch",
            "description": "Launch one top-level thread in the project root or a new git worktree. Supports optional initial prompt and JSON `outputSchema`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Optional project ID (defaults to this thread's project)." },
                    "title": { "type": "string" },
                    "prompt": { "type": "string", "maxLength": 120000 },
                    "workspaceStrategy": { "type": "string", "enum": ["root", "worktree"], "description": "Defaults to `root`." },
                    "baseRef": { "type": "string", "description": "Base git ref for `worktree` strategy." },
                    "branch": { "type": "string", "description": "New branch name for `worktree` strategy." },
                    "modelSelection": {
                        "type": "object",
                        "properties": {
                            "instanceId": { "type": "string" },
                            "model": { "type": "string" },
                            "options": { "type": "array" }
                        },
                        "required": ["instanceId", "model"]
                    },
                    "outputSchema": { "type": "object" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Launch a top-level thread",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "cgear_submit_output",
            "description": "Submit structured JSON `output` for this active run (or specified `threadId` + `runId`), validated against the run's declared `outputSchema`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "output": { "description": "Structured JSON value matching the run's outputSchema." },
                    "threadId": { "type": "string", "description": "Optional thread ID (defaults to this thread)." },
                    "runId": { "type": "string", "description": "Optional run ID (defaults to this active run)." }
                },
                "required": ["output"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Submit structured run output",
                "readOnlyHint": true,
                "destructiveHint": false
            }
        }),
    ]
}

struct ParsedLaunchEntry {
    title: String,
    prompt: Option<String>,
    model_selection: ModelSelection,
    output_schema: Option<Value>,
}

fn parse_model_selection(raw: &Value) -> Result<ModelSelection, McpToolError> {
    serde_json::from_value::<ModelSelection>(raw.clone())
        .map_err(|err| McpToolError::invalid(format!("Invalid `modelSelection`: {err}")))
}

fn derive_launch_title(explicit: Option<String>, prompt: Option<&str>) -> String {
    if let Some(title) = explicit.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
        return title;
    }
    if let Some(text) = prompt.map(str::trim).filter(|s| !s.is_empty()) {
        let first_line = text.lines().next().unwrap_or(text).trim();
        let mut chars = first_line.chars();
        let snippet: String = chars.by_ref().take(60).collect();
        if chars.next().is_some() {
            return format!("{snippet}…");
        }
        if !snippet.is_empty() {
            return snippet;
        }
    }
    "New thread".to_owned()
}

fn normalize_worktree_base_ref(raw: String) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("refs/") {
        trimmed.to_owned()
    } else if trimmed.starts_with("origin/") {
        format!("refs/remotes/{trimmed}")
    } else {
        format!("refs/heads/{trimmed}")
    }
}

fn parse_output_schema(raw: Option<&Value>) -> Result<Option<Value>, McpToolError> {
    let Some(schema) = raw else {
        return Ok(None);
    };
    if schema.is_null() {
        return Ok(None);
    }
    cgear_core::validate_output_schema(schema).map_err(McpToolError::invalid)?;
    Ok(Some(schema.clone()))
}

impl OrchestratorMcpService {
    fn resolve_launch_project(
        &self,
        args: &Value,
    ) -> Result<(ThreadShell, cgear_contracts::ProjectShell), McpToolError> {
        let parent = self.parent_thread()?;
        let project_id = match optional_str(args, &["projectId", "project_id"])? {
            Some(pid) => ProjectId::new(pid),
            None => {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                ProjectionStore::resolve_effective_project_id(db.connection(), &parent)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .ok_or_else(|| {
                        McpToolError::invalid("Topic has no bound project. Bind a project first.")
                    })?
            }
        };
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
        if project.project_kind == cgear_contracts::ProjectKind::TopicScratch {
            return Err(McpToolError::forbidden(format!(
                "Project `{project_id}` is a private topic scratch workspace and cannot be used to launch threads."
            )));
        }
        Ok((parent, project))
    }

    pub(super) async fn create_threads(&self, args: &Value) -> Result<Value, McpToolError> {
        let (parent, project) = self.resolve_launch_project(args)?;
        let raw_entries = args
            .get("threads")
            .and_then(Value::as_array)
            .ok_or_else(|| McpToolError::invalid("`threads` must be a non-empty array."))?;
        if raw_entries.is_empty() {
            return Err(McpToolError::invalid(
                "`threads` must contain at least 1 entry.",
            ));
        }
        if raw_entries.len() > MAX_BATCH_CREATE_THREADS {
            return Err(McpToolError::invalid(format!(
                "`threads` accepts at most {MAX_BATCH_CREATE_THREADS} entries (got {}).",
                raw_entries.len()
            )));
        }

        let default_model = project
            .default_model_selection
            .clone()
            .unwrap_or_else(|| parent.model_selection.clone());
        let mut parsed = Vec::with_capacity(raw_entries.len());
        for (idx, item) in raw_entries.iter().enumerate() {
            let Some(obj) = item.as_object() else {
                return Err(McpToolError::invalid(format!(
                    "threads[{idx}] must be an object."
                )));
            };
            let title_raw = optional_str(item, &["title"])?;
            let prompt = optional_str(item, &["prompt"])?.filter(|s| !s.trim().is_empty());
            let model_selection = match obj.get("modelSelection") {
                Some(raw) if !raw.is_null() => parse_model_selection(raw)?,
                _ => default_model.clone(),
            };
            let output_schema = parse_output_schema(obj.get("outputSchema"))?;
            let title = derive_launch_title(title_raw, prompt.as_deref());
            parsed.push(ParsedLaunchEntry {
                title,
                prompt,
                model_selection,
                output_schema,
            });
        }

        let effective_mode =
            narrow_runtime_mode(self.scope.effective_runtime_mode, parent.runtime_mode);
        let mut created = Vec::with_capacity(parsed.len());
        for entry in parsed {
            let thread_id = ThreadId::generate();
            let receipt = self
                .orchestrator
                .dispatch_with_ceiling(
                    OrchestrationCommand::ThreadCreate {
                        command_id: cgear_contracts::CommandId::generate(),
                        thread_id: thread_id.clone(),
                        project_id: project.id.clone(),
                        title: entry.title.clone(),
                        model_selection: entry.model_selection,
                        runtime_mode: effective_mode,
                        interaction_mode: parent.interaction_mode,
                        created_by: Actor::Agent,
                        creation_source: CreationSource::Mcp,
                        initial_text: entry.prompt,
                        worktree_base_ref: None,
                        worktree_branch: None,
                        worktree_pull_request: None,
                        worktree_repositories: Vec::new(),
                        workspace_mode: Some(WorkspaceMode::Shared),
                        link_origin: None,
                        output_schema: entry.output_schema,
                    },
                    self.scope.effective_runtime_mode,
                )
                .await
                .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
            if receipt.status == CommandReceiptStatus::Rejected {
                return Err(McpToolError::new(
                    "orchestration_error",
                    receipt
                        .error
                        .unwrap_or_else(|| "threadCreate rejected".to_owned()),
                ));
            }
            let shell = self
                .orchestrator
                .get_thread_shell(&thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let title = shell
                .as_ref()
                .map(|s| s.title.clone())
                .unwrap_or(entry.title);
            let run_id = shell.and_then(|s| s.latest_run_id);
            let mut row = json!({
                "threadId": thread_id,
                "title": title,
            });
            if let Some(rid) = run_id {
                row["runId"] = Value::String(rid.to_string());
            }
            created.push(row);
        }

        Ok(json!({ "threads": created }))
    }

    pub(super) async fn cgear_thread_launch(&self, args: &Value) -> Result<Value, McpToolError> {
        let (parent, project) = self.resolve_launch_project(args)?;
        let strategy = optional_str(args, &["workspaceStrategy", "workspace_strategy"])?
            .unwrap_or_else(|| "root".to_owned());
        let base_ref_raw = optional_str(args, &["baseRef", "base_ref"])?;
        let branch_raw = optional_str(args, &["branch"])?;
        let (workspace_mode, worktree_base_ref, worktree_branch) = match strategy.as_str() {
            "root" => {
                if base_ref_raw.is_some() || branch_raw.is_some() {
                    return Err(McpToolError::invalid(
                        "`baseRef` and `branch` require `workspaceStrategy: \"worktree\"`.",
                    ));
                }
                (WorkspaceMode::Shared, None, None)
            }
            "worktree" => (
                WorkspaceMode::Worktree,
                base_ref_raw.map(normalize_worktree_base_ref),
                branch_raw.map(|name| WorktreeBranch::New { name }),
            ),
            other => {
                return Err(McpToolError::invalid(format!(
                    "Invalid `workspaceStrategy`: `{other}` (expected `root` or `worktree`)."
                )));
            }
        };

        let prompt = optional_str(args, &["prompt"])?.filter(|s| !s.trim().is_empty());
        let title_raw = optional_str(args, &["title"])?;
        let title = derive_launch_title(title_raw, prompt.as_deref());
        let model_selection = match args.get("modelSelection") {
            Some(raw) if !raw.is_null() => parse_model_selection(raw)?,
            _ => project
                .default_model_selection
                .clone()
                .unwrap_or_else(|| parent.model_selection.clone()),
        };
        let output_schema = parse_output_schema(args.get("outputSchema"))?;
        let effective_mode =
            narrow_runtime_mode(self.scope.effective_runtime_mode, parent.runtime_mode);

        let thread_id = ThreadId::generate();
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::ThreadCreate {
                    command_id: cgear_contracts::CommandId::generate(),
                    thread_id: thread_id.clone(),
                    project_id: project.id,
                    title: title.clone(),
                    model_selection,
                    runtime_mode: effective_mode,
                    interaction_mode: parent.interaction_mode,
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Mcp,
                    initial_text: prompt,
                    worktree_base_ref,
                    worktree_branch,
                    worktree_pull_request: None,
                    worktree_repositories: Vec::new(),
                    workspace_mode: Some(workspace_mode),
                    link_origin: None,
                    output_schema,
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "threadCreate rejected".to_owned()),
            ));
        }

        let shell = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        let resolved_title = shell.as_ref().map(|s| s.title.clone()).unwrap_or(title);
        let run_id = shell.and_then(|s| s.latest_run_id);
        let mut out = json!({
            "threadId": thread_id,
            "title": resolved_title,
            "workspaceMode": workspace_mode,
        });
        if let Some(rid) = run_id {
            out["runId"] = Value::String(rid.to_string());
        }
        Ok(out)
    }

    pub(super) async fn cgear_submit_output(&self, args: &Value) -> Result<Value, McpToolError> {
        let Some(output) = args.get("output").cloned() else {
            return Err(McpToolError::invalid("Missing required field `output`."));
        };
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let run_id = optional_str(args, &["runId", "run_id"])?
            .map(RunId::new)
            .unwrap_or_else(|| self.scope.parent_run_id.clone());
        let access = self.resolve_tool_access()?;
        if matches!(access.role, ThreadToolRole::BlindWorker)
            && (thread_id != self.scope.parent_thread_id || run_id != self.scope.parent_run_id)
        {
            return Err(McpToolError::forbidden(
                "Blind context-policy sessions may only submit output for their own active thread and run.",
            ));
        }
        if thread_id != self.scope.parent_thread_id {
            self.ensure_thread_accessible(&thread_id)?;
        }

        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::RunSubmitOutput {
                    command_id: cgear_contracts::CommandId::generate(),
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                    output,
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::invalid(
                receipt
                    .error
                    .unwrap_or_else(|| "structured output rejected".to_owned()),
            ));
        }

        Ok(json!({
            "threadId": thread_id,
            "runId": run_id,
            "accepted": true,
        }))
    }
}
