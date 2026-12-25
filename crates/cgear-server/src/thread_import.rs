use super::*;
use cgear_contracts::{ExternalAgentProvider, ImportAgentSessionTarget};
use cgear_core::orchestrator::thread_import::Transcript;

pub(super) fn definition() -> Value {
    json!({
        "name": "cgear_thread_import",
        "description": "Import user and assistant history into a new shared thread in your local project. Accepts either an explicit transcript (`source`, `projectId`, `title`, `modelSelection`, `messages`) or an external CLI session reference (`provider`, `sessionId`, or `sourcePath`). The source triple or external session ID deduplicates repeat imports.",
        "inputSchema": {
            "type":"object","additionalProperties":false,
            "properties":{
                "provider":{"enum":["codex","claude","antigravity"]},
                "sessionId":{"type":"string","maxLength":256},
                "sourcePath":{"type":"string","maxLength":4096},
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
        let is_external_ref = args.get("source").is_none()
            && (args.get("provider").is_some()
                || args.get("sessionId").is_some()
                || args.get("sourcePath").is_some());
        if is_external_ref {
            let provider = match args.get("provider") {
                Some(v) => Some(serde_json::from_value::<ExternalAgentProvider>(v.clone()).map_err(
                    |_| McpToolError::invalid("Invalid `provider`; expected codex, claude, or antigravity"),
                )?),
                None => None,
            };
            let session_id = optional_str(args, &["sessionId"])?;
            let source_path = optional_str(args, &["sourcePath"])?;
            if session_id.is_none() && source_path.is_none() {
                return Err(McpToolError::invalid(
                    "External session import requires `sessionId` or `sourcePath`.",
                ));
            }
            let project_id = optional_str(args, &["projectId"])?.map(ProjectId::new);
            let title = optional_str(args, &["title"])?;
            return crate::agent_sessions::import_single_external_for_mcp(
                &self.orchestrator,
                &self.registry,
                &self.scope.parent_thread_id,
                ImportAgentSessionTarget {
                    provider,
                    session_id,
                    source_path,
                    project_id,
                },
                title,
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|err| McpToolError::new("import_failed", err));
        }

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
