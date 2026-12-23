use super::*;
use cgear_core::orchestrator::thread_import::Transcript;

pub(super) fn definition() -> Value {
    json!({
        "name": "cgear_thread_import",
        "description": "Import user and assistant history into a new shared thread in your local project. The source triple identifies an immutable import. A continuation may start once, before any local run.",
        "inputSchema": {
            "type":"object","additionalProperties":false,
            "required":["source","projectId","title","modelSelection","messages"],
            "properties":{
                "source":{"type":"object","additionalProperties":false,"required":["environmentId","threadId","handoffId"],
                    "properties":{"environmentId":{"type":"string","maxLength":256},"threadId":{"type":"string","maxLength":256},"handoffId":{"type":"string","maxLength":128}}},
                "projectId":{"type":"string"},"title":{"type":"string","maxLength":512},
                "modelSelection":{"type":"object","required":["instanceId","model"],"properties":{"instanceId":{"type":"string"},"model":{"type":"string"},"options":{"type":"array"}}},
                "runtimeMode":{"enum":["approval-required","auto-accept-edits","auto","full-access"]},
                "interactionMode":{"enum":["default","plan"]},
                "messages":{"type":"array","maxItems":2000,"items":{"type":"object","additionalProperties":false,"required":["role","text","createdAt"],"properties":{
                    "role":{"enum":["user","assistant"]},"text":{"type":"string","maxLength":200000},"createdAt":{"type":"string","format":"date-time"}
                }}},
                "continuationPrompt":{"type":"string","maxLength":120000}
            }
        },
        "annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true}
    })
}

impl OrchestratorMcpService {
    pub(super) async fn thread_import(&self, args: &Value) -> Result<Value, McpToolError> {
        let input: Transcript = serde_json::from_value(args.clone())
            .map_err(|_| McpToolError::invalid("Invalid thread import fields or message roles"))?;
        let source = &input.source;
        for (value, limit) in [
            (&source.environment_id, 256),
            (&source.thread_id, 256),
            (&source.handoff_id, 128),
        ] {
            if value.trim().is_empty()
                || value.trim() != value
                || value.chars().any(char::is_control)
                || value.chars().count() > limit
            {
                return Err(McpToolError::invalid("Invalid import source identifier"));
            }
        }
        if input.title.trim().is_empty()
            || input.title.chars().count() > 512
            || input.title.chars().any(char::is_control)
            || input.messages.len() > 2000
            || input.messages.iter().any(|m| {
                m.text.chars().count() > 200000
                    || chrono::DateTime::parse_from_rfc3339(&m.created_at.0).is_err()
            })
            || input
                .continuation_prompt
                .as_ref()
                .is_some_and(|s| s.trim().is_empty() || s.chars().count() > 120000)
            || input.model_selection.model.trim().is_empty()
        {
            return Err(McpToolError::invalid(
                "Invalid title, model, transcript length, timestamp or continuation",
            ));
        }
        if !self
            .registry
            .list_descriptors()
            .await
            .iter()
            .any(|d| d.enabled && d.instance_id == input.model_selection.instance_id)
        {
            return Err(McpToolError::invalid("Provider instance unavailable"));
        }
        let digest = sha256_hex(&format!(
            "{}\n{}\n{}",
            source.environment_id, source.thread_id, source.handoff_id
        ));
        let id = ThreadId::new(format!("thread:import:{}", &digest[..32]));
        let project = input.project_id.clone();
        let (created, run) = self
            .orchestrator
            .import_transcript(
                &self.scope.parent_thread_id,
                id.clone(),
                input,
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|err| McpToolError::new("import_failed", err.to_string()))?;
        Ok(json!({"created":created,"threadId":id,"projectId":project,"runId":run}))
    }
}
