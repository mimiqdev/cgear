//! Thread fork planning and orchestration helper.
//!
//! Aligned with upstream T3 Code (`apps/server/src/orchestration-v2/ThreadForkService.ts`,
//! commit `739704f1`), adapted to C-Gear's SQLite projection and `EventSink` model.

use std::collections::HashMap;

use anyhow::Result;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, ForkThreadResponse, IsoDateTime,
    LinkOrigin, OrchestrationCommand, RunId, RunRecord, RunStatus, ThreadId, ThreadLineage,
    ThreadRelationship, ThreadShell, ThreadStatus, TurnItem, TurnItemId, WorkspaceBackendKind,
    WorkspaceBinding, WorkspaceMode, narrow_runtime_mode,
};

use crate::orchestrator::Orchestrator;

/// Returns whether a source run status can serve as a fork boundary.
/// In-progress (`queued` / `running`) runs cannot be forked.
pub fn is_forkable_source_run_status(status: RunStatus) -> bool {
    matches!(
        status,
        RunStatus::Completed | RunStatus::Failed | RunStatus::Interrupted | RunStatus::Cancelled
    )
}

pub fn forkable_source_run_status_error(run: &RunRecord) -> String {
    let status = match run.status {
        RunStatus::Queued => "queued",
        RunStatus::Running => "running",
        RunStatus::Completed => "completed",
        RunStatus::Failed => "failed",
        RunStatus::Interrupted => "interrupted",
        RunStatus::Cancelled => "cancelled",
    };
    format!(
        "Fork source run {} is {status}; in-progress runs cannot be forked.",
        run.id
    )
}

#[derive(Debug, Clone)]
pub struct ThreadForkPlanInput<'a> {
    pub source: &'a ThreadShell,
    pub source_runs: &'a [RunRecord],
    pub source_items: &'a [TurnItem],
    pub project_workspace_root: Option<&'a str>,
    pub new_thread_id: ThreadId,
    pub up_to_run_id: Option<&'a RunId>,
    pub title: Option<String>,
    pub workspace_mode: Option<WorkspaceMode>,
    pub prepared_workspace: Option<WorkspaceBinding>,
    pub side_chat: bool,
    pub is_delegated_child: bool,
    pub max_runtime_mode: cgear_contracts::RuntimeMode,
    pub link_origin: Option<LinkOrigin>,
    pub now: IsoDateTime,
}

#[derive(Debug, Clone)]
pub struct ThreadForkPlan {
    pub target_thread: ThreadShell,
    pub cloned_runs: Vec<RunRecord>,
    pub cloned_items: Vec<TurnItem>,
    pub forked_from_run_id: Option<RunId>,
}

fn turn_item_run_id(item: &TurnItem) -> Option<&RunId> {
    match item {
        TurnItem::UserMessage { run_id, .. }
        | TurnItem::AssistantMessage { run_id, .. }
        | TurnItem::Reasoning { run_id, .. }
        | TurnItem::ToolCall { run_id, .. }
        | TurnItem::RuntimeRequest { run_id, .. }
        | TurnItem::Error { run_id, .. }
        | TurnItem::SystemNote { run_id, .. }
        | TurnItem::SecretRequest { run_id, .. } => run_id.as_ref(),
    }
}

fn preview_text(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let snippet: String = chars.by_ref().take(120).collect();
    if chars.next().is_some() {
        format!("{snippet}...")
    } else {
        snippet
    }
}

fn turn_item_preview(item: &TurnItem) -> Option<String> {
    match item {
        TurnItem::UserMessage { text, .. } | TurnItem::AssistantMessage { text, .. } => {
            Some(preview_text(text))
        }
        _ => None,
    }
}

fn clone_run_for_fork(source: &RunRecord, new_thread_id: &ThreadId) -> RunRecord {
    RunRecord {
        id: RunId::generate(),
        thread_id: new_thread_id.clone(),
        ordinal: source.ordinal,
        status: RunStatus::Completed,
        provider_instance_id: source.provider_instance_id.clone(),
        model_selection: source.model_selection.clone(),
        runtime_mode: source.runtime_mode,
        interaction_mode: source.interaction_mode,
        created_by: source.created_by,
        creation_source: source.creation_source,
        parent_run_id: None,
        delegated_task_id: None,
        requested_at: source.requested_at.clone(),
        started_at: source.started_at.clone(),
        completed_at: source.completed_at.clone(),
        error: None,
        attachments: source.attachments.clone(),
        // Clear usage so global usage summaries do not double-count forked history.
        usage: None,
        queue_order: None,
        follows_thread_selection: false,
        fresh_context: source.fresh_context,
        output_schema: source.output_schema.clone(),
        structured_output: source.structured_output.clone(),
        delegation_grant: None,
    }
}

fn clone_turn_item_for_fork(
    item: &TurnItem,
    new_thread_id: &ThreadId,
    run_id_map: &HashMap<RunId, RunId>,
) -> TurnItem {
    let mut cloned = item.clone();
    match &mut cloned {
        TurnItem::UserMessage {
            id,
            thread_id,
            run_id,
            ..
        }
        | TurnItem::AssistantMessage {
            id,
            thread_id,
            run_id,
            ..
        }
        | TurnItem::Reasoning {
            id,
            thread_id,
            run_id,
            ..
        }
        | TurnItem::ToolCall {
            id,
            thread_id,
            run_id,
            ..
        }
        | TurnItem::RuntimeRequest {
            id,
            thread_id,
            run_id,
            ..
        }
        | TurnItem::Error {
            id,
            thread_id,
            run_id,
            ..
        }
        | TurnItem::SystemNote {
            id,
            thread_id,
            run_id,
            ..
        }
        | TurnItem::SecretRequest {
            id,
            thread_id,
            run_id,
            ..
        } => {
            *id = TurnItemId::generate();
            *thread_id = new_thread_id.clone();
            *run_id = run_id.as_ref().and_then(|rid| run_id_map.get(rid).cloned());
        }
    }
    cloned
}

/// Validates and builds the target thread shell, cloned completed runs, and cloned turn items
/// for a fork command.
pub fn plan_thread_fork(input: ThreadForkPlanInput<'_>) -> Result<ThreadForkPlan, String> {
    let source = input.source;
    if input.side_chat {
        if source.side_chat {
            return Err("A side chat cannot start another side chat.".to_owned());
        }
        if input.is_delegated_child {
            return Err("A subagent cannot start a side chat.".to_owned());
        }
    }

    let target_run: Option<&RunRecord> = if let Some(run_id) = input.up_to_run_id {
        let Some(found) = input.source_runs.iter().find(|run| &run.id == run_id) else {
            return Err(format!("run {run_id} not found in thread {}", source.id));
        };
        if !is_forkable_source_run_status(found.status) {
            return Err(forkable_source_run_status_error(found));
        }
        Some(found)
    } else {
        input
            .source_runs
            .iter()
            .rev()
            .find(|run| run.status == RunStatus::Completed)
    };

    let forked_from_run_id = target_run.map(|run| run.id.clone());

    let (cloned_runs, cloned_items) = if input.side_chat {
        (Vec::new(), Vec::new())
    } else {
        let cutoff = target_run.map(|run| run.ordinal);
        let run_ordinals: HashMap<&RunId, u64> = input
            .source_runs
            .iter()
            .map(|run| (&run.id, run.ordinal))
            .collect();

        let mut runs_to_clone: Vec<&RunRecord> = input
            .source_runs
            .iter()
            .filter(|run| run.status == RunStatus::Completed)
            .filter(|run| cutoff.is_none_or(|max_ord| run.ordinal <= max_ord))
            .collect();
        runs_to_clone.sort_by_key(|run| run.ordinal);

        let mut run_id_map: HashMap<RunId, RunId> = HashMap::with_capacity(runs_to_clone.len());
        let mut cloned_runs = Vec::with_capacity(runs_to_clone.len());
        for run in runs_to_clone {
            let cloned = clone_run_for_fork(run, &input.new_thread_id);
            run_id_map.insert(run.id.clone(), cloned.id.clone());
            cloned_runs.push(cloned);
        }

        let items_slice: &[TurnItem] = if let Some(max_ord) = cutoff {
            let last_index = input
                .source_items
                .iter()
                .enumerate()
                .filter_map(|(index, item)| {
                    turn_item_run_id(item)
                        .and_then(|rid| run_ordinals.get(rid).copied())
                        .filter(|ordinal| *ordinal <= max_ord)
                        .map(|_| index)
                })
                .max();
            match last_index {
                Some(index) => &input.source_items[..=index],
                None => &[],
            }
        } else {
            input.source_items
        };

        let cloned_items: Vec<TurnItem> = if let Some(max_ord) = cutoff {
            items_slice
                .iter()
                .filter(|item| {
                    turn_item_run_id(item)
                        .and_then(|rid| run_ordinals.get(rid).copied())
                        .is_none_or(|ordinal| ordinal <= max_ord)
                })
                .map(|item| clone_turn_item_for_fork(item, &input.new_thread_id, &run_id_map))
                .collect()
        } else {
            items_slice
                .iter()
                .map(|item| clone_turn_item_for_fork(item, &input.new_thread_id, &run_id_map))
                .collect()
        };

        (cloned_runs, cloned_items)
    };

    let effective_mode = narrow_runtime_mode(input.max_runtime_mode, source.runtime_mode);
    let workspace = if input.side_chat {
        source.workspace.clone()
    } else if let Some(binding) = input.prepared_workspace {
        Some(binding)
    } else if let Some(mode) = input.workspace_mode {
        input.project_workspace_root.map(|root| WorkspaceBinding {
            mode,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: root.to_owned(),
            branch: None,
            base_commit: None,
            repositories: Vec::new(),
            layerfs: None,
        })
    } else {
        source.workspace.clone()
    };

    let fork_title = input.title.unwrap_or_else(|| {
        if input.side_chat {
            "Side chat".to_owned()
        } else {
            format!("{} (fork)", source.title)
        }
    });
    let item_count = cloned_items.len() as u32;
    let latest_message_preview = cloned_items.iter().rev().find_map(turn_item_preview);
    let latest_run_id = cloned_runs.last().map(|run| run.id.clone());
    let side_chat_context_thread_id = if input.side_chat {
        None
    } else {
        source
            .lineage
            .side_chat_context_thread_id(source.side_chat)
            .cloned()
    };

    let target_thread = ThreadShell {
        id: input.new_thread_id,
        project_id: source.project_id.clone(),
        title: fork_title,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        provider_instance_id: source.provider_instance_id.clone(),
        model_selection: source.model_selection.clone(),
        runtime_mode: effective_mode,
        interaction_mode: source.interaction_mode,
        lineage: ThreadLineage {
            parent_thread_id: Some(source.id.clone()),
            relationship_to_parent: Some(ThreadRelationship::Fork),
            root_thread_id: source.lineage.root_thread_id.clone(),
            side_chat_context_thread_id,
        },
        forked_from_thread_id: Some(source.id.clone()),
        forked_from_run_id: forked_from_run_id.clone(),
        status: ThreadStatus::Idle,
        active_activity: None,
        active_run_id: None,
        latest_run_id,
        // Fork always starts with a clean provider session.
        active_provider_thread_id: None,
        pending_request_count: 0,
        item_count,
        last_error: None,
        latest_message_preview,
        created_at: input.now.clone(),
        updated_at: input.now,
        archived_at: None,
        pinned_at: None,
        settled_override: None,
        settled_at: None,
        unsettled_at: None,
        snoozed_until: None,
        last_visited_at: None,
        last_activity_at: None,
        unread_override: false,
        tags: Vec::new(),
        group: if input.side_chat {
            None
        } else {
            source.group.clone()
        },
        workspace,
        link_origin: input.link_origin,
        handoff: None,
        goal: None,
        side_chat: input.side_chat,
        queue_held: false,
        limit_recovery: None,
        issues: Vec::new(),
        pull_requests: Vec::new(),
        session_epoch: 1,
        attached_topic_id: None,
        context_policy: cgear_contracts::ThreadContextPolicy::Normal,
    };

    Ok(ThreadForkPlan {
        target_thread,
        cloned_runs,
        cloned_items,
        forked_from_run_id,
    })
}

impl Orchestrator {
    /// Forks `source_thread_id` into a new thread in the same project, cloning completed runs
    /// and turn items up to `up_to_run_id` (defaulting to the latest completed run).
    pub async fn fork_thread(
        &self,
        source_thread_id: ThreadId,
        up_to_run_id: Option<RunId>,
        title: Option<String>,
        workspace_mode: Option<WorkspaceMode>,
    ) -> Result<ForkThreadResponse> {
        let new_thread_id = ThreadId::generate();
        let receipt = self
            .dispatch(OrchestrationCommand::ThreadFork {
                command_id: CommandId::generate(),
                source_thread_id,
                new_thread_id: new_thread_id.clone(),
                up_to_run_id,
                title,
                workspace_mode,
                workspace_backend: None,
                side_chat: false,
            })
            .await?;
        if receipt.status != CommandReceiptStatus::Accepted {
            anyhow::bail!(
                "{}",
                receipt
                    .error
                    .unwrap_or_else(|| "threadFork rejected".to_owned())
            );
        }
        let thread = self
            .get_thread_shell(&new_thread_id)?
            .ok_or_else(|| anyhow::anyhow!("forked thread {new_thread_id} not found after commit"))?;
        Ok(ForkThreadResponse {
            thread_id: new_thread_id,
            thread,
        })
    }
}
