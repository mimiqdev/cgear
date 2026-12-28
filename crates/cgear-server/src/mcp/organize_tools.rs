use super::*;
use cgear_contracts::{INDEFINITE_SNOOZE_UNTIL, ThreadGroup};

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_thread_organize",
            "description": "Pin, snooze, settle, archive, or mark a thread unread. Omit `threadId` for this thread, `until` (or `snoozedUntil`) to snooze indefinitely.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Optional target thread ID (defaults to this thread)." },
                    "action": {
                        "type": "string",
                        "enum": ["pin", "unpin", "snooze", "unsnooze", "settle", "unsettle", "archive", "unarchive", "mark_unread"]
                    },
                    "until": { "type": "string", "description": "ISO-8601 wake timestamp for action=snooze. Omit to snooze indefinitely." },
                    "snoozedUntil": { "type": "string", "description": "Alias for until." }
                },
                "required": ["action"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Organize a thread",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_thread_group",
            "description": "Put a thread in a group, or take it out. Omit `threadId` for this thread. `action=group` requires `group` {id, name, icon?, color?}. A thread in another group needs `ungroup` first unless `expectedGroupId` is explicitly supplied.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Optional target thread ID (defaults to this thread)." },
                    "action": { "type": "string", "enum": ["group", "ungroup"] },
                    "group": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string" },
                            "name": { "type": "string" },
                            "icon": { "type": "string" },
                            "color": { "type": "string" }
                        },
                        "required": ["id", "name"],
                        "additionalProperties": false
                    },
                    "expectedGroupId": { "type": "string", "description": "Optional optimistic concurrency guard requiring the thread's current group id to match." }
                },
                "required": ["action"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Group a thread",
                "destructiveHint": true
            }
        }),
    ]
}

fn parse_group_arg(args: &Value) -> Result<ThreadGroup, McpToolError> {
    let raw = arg_value(args, &["group"]).ok_or_else(|| {
        McpToolError::invalid("action `group` requires `group` with an id and name.")
    })?;
    let Some(obj) = raw.as_object() else {
        return Err(McpToolError::invalid("Argument `group` must be a JSON object."));
    };
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| McpToolError::invalid("`group.id` must be a non-empty string."))?
        .to_owned();
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| McpToolError::invalid("`group.name` must be a non-empty string."))?
        .to_owned();
    let icon = match obj.get("icon") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { None } else { Some(t.to_owned()) }
        }
        Some(_) => return Err(McpToolError::invalid("`group.icon` must be a string.")),
    };
    let color = match obj.get("color") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { None } else { Some(t.to_owned()) }
        }
        Some(_) => return Err(McpToolError::invalid("`group.color` must be a string.")),
    };
    Ok(ThreadGroup {
        id,
        name,
        icon,
        color,
    })
}

impl OrchestratorMcpService {
    pub(super) async fn cgear_thread_organize(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let action = required_str(args, &["action"])?;
        if self.ensure_topic_lead_child_scope(&thread_id)?.is_none() {
            self.ensure_thread_accessible(&thread_id)?;
        }

        let command_id = CommandId::generate();
        let command = match action.as_str() {
            "pin" => OrchestrationCommand::ThreadUpdate {
                command_id,
                thread_id: thread_id.clone(),
                title: None,
                pinned: Some(true),
                model_selection: None,
                runtime_mode: None,
                interaction_mode: None,
            },
            "unpin" => OrchestrationCommand::ThreadUpdate {
                command_id,
                thread_id: thread_id.clone(),
                title: None,
                pinned: Some(false),
                model_selection: None,
                runtime_mode: None,
                interaction_mode: None,
            },
            "snooze" => {
                let until = optional_str(args, &["until", "snoozedUntil", "snoozed_until"])?
                    .unwrap_or_else(|| INDEFINITE_SNOOZE_UNTIL.to_owned());
                OrchestrationCommand::ThreadSnooze {
                    command_id,
                    thread_id: thread_id.clone(),
                    until: IsoDateTime::new(until),
                }
            }
            "unsnooze" => OrchestrationCommand::ThreadUnsnooze {
                command_id,
                thread_id: thread_id.clone(),
            },
            "settle" => OrchestrationCommand::ThreadSettle {
                command_id,
                thread_id: thread_id.clone(),
            },
            "unsettle" => OrchestrationCommand::ThreadUnsettle {
                command_id,
                thread_id: thread_id.clone(),
            },
            "archive" => OrchestrationCommand::ThreadArchive {
                command_id,
                thread_id: thread_id.clone(),
            },
            "unarchive" => OrchestrationCommand::ThreadUnarchive {
                command_id,
                thread_id: thread_id.clone(),
            },
            "mark_unread" => OrchestrationCommand::ThreadMarkUnread {
                command_id,
                thread_id: thread_id.clone(),
            },
            other => {
                return Err(McpToolError::invalid(format!(
                    "Unknown organize action `{other}`."
                )));
            }
        };

        let receipt = self
            .orchestrator
            .dispatch(command)
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        if receipt.status != CommandReceiptStatus::Accepted {
            return Err(McpToolError::new(
                "thread_organize_rejected",
                receipt
                    .error
                    .unwrap_or_else(|| format!("thread organize `{action}` rejected")),
            ));
        }

        let thread = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        Ok(json!({
            "threadId": thread_id,
            "action": action,
            "commandId": receipt.command_id,
            "sequence": receipt.result_sequence,
            "status": receipt.status,
            "thread": thread,
        }))
    }

    pub(super) async fn cgear_thread_group(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        let action = required_str(args, &["action"])?;
        let expected_group_id = optional_str(args, &["expectedGroupId", "expected_group_id"])?;
        self.ensure_thread_accessible(&thread_id)?;

        let current_group = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?
            .group;

        let command = match action.as_str() {
            "group" => {
                let mut group = parse_group_arg(args)?;
                // Repeating a call or renaming the thread's own group is safe; moving requires ungroup or expectedGroupId.
                if expected_group_id.is_none()
                    && let Some(ref current) = current_group
                    && current.id != group.id
                {
                    return Err(McpToolError::invalid(format!(
                        "Thread is already in the group \"{}\" ({}). Use ungroup first to move it.",
                        current.name, current.id
                    )));
                }
                if let Some(ref current) = current_group
                    && current.id == group.id
                {
                    if group.icon.is_none() {
                        group.icon = current.icon.clone();
                    }
                    if group.color.is_none() {
                        group.color = current.color.clone();
                    }
                }
                OrchestrationCommand::ThreadGroupSet {
                    command_id: CommandId::generate(),
                    thread_id: thread_id.clone(),
                    group: Some(group),
                    expected_group_id,
                }
            }
            "ungroup" => OrchestrationCommand::ThreadGroupSet {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                group: None,
                expected_group_id,
            },
            other => {
                return Err(McpToolError::invalid(format!(
                    "Unknown group action `{other}`."
                )));
            }
        };

        let receipt = self
            .orchestrator
            .dispatch(command)
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        if receipt.status != CommandReceiptStatus::Accepted {
            let msg = receipt
                .error
                .unwrap_or_else(|| format!("thread group `{action}` rejected"));
            let code = if msg.to_ascii_lowercase().contains("conflict") {
                "conflict"
            } else {
                "thread_group_rejected"
            };
            return Err(McpToolError::new(code, msg));
        }

        let thread = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        Ok(json!({
            "threadId": thread_id,
            "action": action,
            "commandId": receipt.command_id,
            "sequence": receipt.result_sequence,
            "status": receipt.status,
            "thread": thread,
        }))
    }
}
