use super::*;
use cgear_contracts::{CandidatePromotionPolicy, WorkspaceSnapshotRef};
use cgear_core::orchestrator::arena::{CandidateSpec, DelegateCandidates, PromotionActor};

pub(super) fn definitions() -> Vec<Value> {
    let model = json!({"type":"object","properties":{
        "instanceId":{"type":"string"},"model":{"type":"string"},
        "options":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"value":{}},"required":["id","value"]}}
    },"required":["instanceId","model"],"additionalProperties":false});
    let candidate = json!({"type":"object","properties":{
        "title":{"type":"string"},"role":{"type":"string"},"task":{"type":"string"},
        "prompt":{"type":"string","description":"Candidate task override."},"modelSelection":model
    },"additionalProperties":false});
    vec![
        json!({
            "name":"delegate_candidates",
            "description":"Run 2–6 isolated Topic Workers on one LayerFS commit. Supply a shared task or a task per candidate. Read results via cgear_topic_get. Default manual policy requires the user to promote in Topic Overview.",
            "inputSchema":{"type":"object","properties":{
                "projectId":{"type":"string"},"task":{"type":"string"},"modelSelection":model,
                "candidates":{"type":"array","minItems":2,"maxItems":6,"items":candidate},
                "promotionPolicy":{"type":"string","enum":["manual","lead"],"default":"manual"},
                "verifyCommand":{"type":"string","description":"Optional full-access shell check in each candidate mount after capture. Use read-only checks."},
                "fromSnapshot":{"type":"object","properties":{"threadId":{"type":"string"},"checkpointId":{"type":"string"},"layerfsCommitId":{"type":"string"}},"required":["threadId"],"additionalProperties":false}
            },"required":["candidates"],"additionalProperties":false}
        }),
        json!({
            "name":"promote_candidate",
            "description":"Promote a single completed Arena winner under lead policy. Configured verification must pass. Eliminated sandboxes are removed.",
            "inputSchema":{"type":"object","properties":{"groupId":{"type":"string"},"winnerTaskId":{"type":"string"}},"required":["groupId","winnerTaskId"],"additionalProperties":false}
        }),
    ]
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArenaRequest {
    project_id: Option<ProjectId>,
    task: Option<String>,
    model_selection: Option<ModelSelection>,
    candidates: Vec<Override>,
    from_snapshot: Option<WorkspaceSnapshotRef>,
    #[serde(default)]
    promotion_policy: CandidatePromotionPolicy,
    verify_command: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Override {
    title: Option<String>,
    role: Option<String>,
    #[serde(alias = "prompt")]
    task: Option<String>,
    model_selection: Option<ModelSelection>,
}

impl OrchestratorMcpService {
    pub(super) async fn delegate_candidates(&self, args: &Value) -> Result<Value, McpToolError> {
        let request: ArenaRequest = serde_json::from_value(args.clone())
            .map_err(|e| McpToolError::invalid(e.to_string()))?;
        if !(2..=6).contains(&request.candidates.len()) {
            return Err(McpToolError::invalid("Expected 2–6 candidates."));
        }
        let mut candidates = Vec::new();
        for entry in request.candidates {
            let task = entry.task.or_else(|| request.task.clone()).ok_or_else(|| {
                McpToolError::invalid("Provide a shared task or a task for each candidate.")
            })?;
            let model_selection = if let Some(selection) = entry
                .model_selection
                .or_else(|| request.model_selection.clone())
            {
                self.resolve_model_selection(
                    &json!({"providerInstanceId":selection.instance_id,"model":selection.model}),
                )
                .await?;
                selection
            } else {
                self.resolve_model_selection(&json!({})).await?
            };
            candidates.push(CandidateSpec {
                title: entry.title.unwrap_or_else(|| derive_title(&task)),
                role: entry.role,
                task,
                model_selection,
            });
        }
        let group = self
            .orchestrator
            .delegate_candidates(
                &self.scope.parent_thread_id,
                &self.scope.parent_run_id,
                DelegateCandidates {
                    project_id: request.project_id,
                    from_snapshot: request.from_snapshot,
                    promotion_policy: request.promotion_policy,
                    verify_command: request.verify_command.filter(|s| !s.trim().is_empty()),
                    candidates,
                },
            )
            .await
            .map_err(|e| McpToolError::invalid(e.to_string()))?;
        Ok(json!(group))
    }

    pub(super) async fn promote_candidate(&self, args: &Value) -> Result<Value, McpToolError> {
        let group = required_str(args, &["groupId"])?;
        let winner = DelegatedTaskId::new(required_str(args, &["winnerTaskId"])?);
        let result = self
            .orchestrator
            .promote_candidate(
                &group,
                &winner,
                PromotionActor::Lead(&self.scope.parent_thread_id),
            )
            .await
            .map_err(|e| McpToolError::invalid(e.to_string()))?;
        Ok(json!(result))
    }
}
