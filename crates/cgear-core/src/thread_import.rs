use super::*;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    pub environment_id: String,
    pub thread_id: String,
    pub handoff_id: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Message {
    pub role: Role,
    pub text: String,
    pub created_at: IsoDateTime,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Transcript {
    pub source: Source,
    pub project_id: ProjectId,
    pub title: String,
    pub model_selection: ModelSelection,
    #[serde(default)]
    pub runtime_mode: RuntimeMode,
    #[serde(default)]
    pub interaction_mode: InteractionMode,
    pub messages: Vec<Message>,
    pub continuation_prompt: Option<String>,
}

impl Orchestrator {
    /// Local MCP imports stay in the caller's project. Never attach an existing
    /// provider session or accept a peer origin supplied in the transcript.
    pub async fn import_transcript(
        &self,
        caller: &ThreadId,
        id: ThreadId,
        input: Transcript,
        ceiling: RuntimeMode,
    ) -> Result<(bool, Option<RunId>)> {
        let _guard = self.command_lock.global().await;
        let mut result = (false, None);
        self.sink.write_internal_with(|tx| {
            let parent = ProjectionStore::get_thread_shell(tx, caller)?.context("caller not found")?;
            anyhow::ensure!(parent.link_origin.is_none() && parent.project_id.as_ref() == Some(&input.project_id),
                "import requires the caller's local project");
            anyhow::ensure!(
                parent.archived_at.is_none() && check_handoff_mutation_lock(&parent).is_none(),
                "caller is archived or locked for handoff"
            );
            anyhow::ensure!(
                !parent.workspace.as_ref().is_some_and(|w| w.mode == WorkspaceMode::Worktree),
                "isolated callers cannot import into the shared checkout"
            );
            let mode = narrow_runtime_mode(
                self.config.host_max_runtime_mode,
                narrow_runtime_mode(parent.runtime_mode, ceiling),
            );
            let project = ProjectionStore::get_project_shell(tx, &input.project_id)?
                .context("missing import project")?;
            let message_id = TurnItemId::new(format!("{id}:continue"));
            let source = input.source;
            if let Some(mut existing) = ProjectionStore::get_thread_shell(tx, &id)? {
                anyhow::ensure!(existing.project_id.as_ref() == Some(&input.project_id) && existing.link_origin.is_none(), "import project or link mismatch");
                let run: Option<String> = tx.query_row(
                    "SELECT continuation_run_id FROM thread_imports WHERE thread_id=?1 AND source_environment=?2 AND source_thread=?3 AND handoff_id=?4",
                    params![id.as_str(), source.environment_id, source.thread_id, source.handoff_id],
                    |row| row.get(0),
                ).optional()?.context("thread is not the original import")?;
                result.1 = run.map(RunId::new);
                let mut write = InternalWrite::default();
                // A later retry may supply the first continuation. Never overwrite
                // local work or start a second turn on behalf of an old import.
                if result.1.is_none() && let Some(prompt) = input.continuation_prompt
                    && project.archived_at.is_none()
                    && existing.archived_at.is_none()
                    && existing.status == ThreadStatus::Idle
                    && existing.active_run_id.is_none()
                    && existing.latest_run_id.is_none()
                    && existing.pending_request_count == 0 && !existing.queue_held
                    && existing.interaction_mode == input.interaction_mode
                    && existing.model_selection == input.model_selection
                    && check_handoff_mutation_lock(&existing).is_none()
                    && checkpoint_recovery(tx, &id)?.is_none()
                    && ProjectionStore::next_run_ordinal(tx, &id)? == 1
                {
                    existing.runtime_mode = narrow_runtime_mode(
                        existing.runtime_mode, narrow_runtime_mode(mode, input.runtime_mode),
                    );
                    let run = append_initial_turn(
                        existing, prompt, message_id, None, IsoDateTime::now(),
                        &mut write.events, &mut write.effects,
                    );
                    tx.execute(
                        "UPDATE thread_imports SET continuation_run_id=?2 WHERE thread_id=?1",
                        params![id.as_str(), run.as_str()],
                    )?;
                    result.1 = Some(run);
                }
                return Ok(write);
            }
            anyhow::ensure!(project.archived_at.is_none(), "import project is archived");
            let create = OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(), thread_id: id.clone(), project_id: Some(input.project_id),
                title: input.title.trim().to_owned(), model_selection: input.model_selection,
                runtime_mode: input.runtime_mode, interaction_mode: input.interaction_mode,
                created_by: Actor::Agent, creation_source: CreationSource::Mcp,
                initial_text: None, worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(), workspace_mode: Some(WorkspaceMode::Shared),
                workspace_backend: None, link_origin: None,
                output_schema: None,
            };
            let mut commit = match build_command(tx, create, mode, None, None, &mut Vec::new(), None, None, None, None, None, &mut None)? {
                CommandDecision::Commit(commit) => commit,
                CommandDecision::Reject {error, ..} => anyhow::bail!("{error}"),
                _ => anyhow::bail!("unexpected create receipt"),
            };
            let Some(PendingEvent {event: OrchestrationEvent::ThreadCreated {thread}, ..}) = commit.events.first() else {
                anyhow::bail!("missing thread creation event")
            };
            let mut shell = thread.clone();
            ProjectionStore::upsert_thread(tx, &shell)?;
            let mut history = Vec::new();
            for msg in input.messages {
                let item = match msg.role {
                    Role::User => TurnItem::UserMessage {
                        id: TurnItemId::generate(), thread_id: id.clone(), run_id: None,
                        created_by: Actor::User, creation_source: CreationSource::Mcp,
                        sender_thread_id: None, notification: None, text: msg.text,
                        attachments: Vec::new(), created_at: msg.created_at,
                    },
                    Role::Assistant => TurnItem::AssistantMessage {
                        id: TurnItemId::generate(), thread_id: id.clone(), run_id: None,
                        text: msg.text, streaming: false, updated_at: msg.created_at.clone(), created_at: msg.created_at,
                    },
                };
                ProjectionStore::insert_import_item(tx, &item)?;
                shell.item_count += 1;
                shell.latest_message_preview = turn_item_preview(&item);
                history.push(thread_event(&id, OrchestrationEvent::TurnItemUpserted {item}));
            }
            commit.events.extend(history);
            if let Some(prompt) = input.continuation_prompt {
                result.1 = Some(append_initial_turn(
                    shell, prompt, message_id, None, IsoDateTime::now(),
                    &mut commit.events, &mut commit.effects,
                ));
            } else {
                commit.events.push(thread_event(&id, OrchestrationEvent::ThreadUpdated {thread: shell}));
            }
            tx.execute("INSERT INTO thread_imports(thread_id,source_environment,source_thread,handoff_id,continuation_run_id) VALUES (?1,?2,?3,?4,?5)",
                params![id.as_str(),source.environment_id,source.thread_id,source.handoff_id,result.1.as_ref().map(RunId::as_str)])?;
            result.0 = true;
            Ok(InternalWrite {events: commit.events, effects: commit.effects, ..Default::default()})
        })?;
        Ok(result)
    }

    /// Import a read-only external CLI session transcript into a C-Gear thread.
    ///
    /// Deduplication uses `thread_imports(source_environment, source_thread, handoff_id)`.
    /// Deleting the imported thread cascades the dedupe row so a later scan can re-import it.
    pub async fn import_external_session(
        &self,
        thread_id: ThreadId,
        input: ExternalSessionImport,
    ) -> Result<ExternalSessionImportOutcome> {
        let _guard = self.command_lock.global().await;
        let mut outcome = ExternalSessionImportOutcome::Skipped {
            reason: "already_imported".to_owned(),
        };
        self.sink.write_internal_with(|tx| {
            let existing_thread_id: Option<String> = tx
                .query_row(
                    "SELECT thread_id FROM thread_imports
                     WHERE source_environment = ?1 AND source_thread = ?2 AND handoff_id = ?3",
                    params![
                        input.source_environment,
                        input.source_thread,
                        input.handoff_id
                    ],
                    |row| row.get(0),
                )
                .optional()?;
            if existing_thread_id.is_some()
                || ProjectionStore::get_thread_shell(tx, &thread_id)?.is_some()
            {
                outcome = ExternalSessionImportOutcome::Skipped {
                    reason: "already_imported".to_owned(),
                };
                return Ok(InternalWrite::default());
            }
            let project = ProjectionStore::get_project_shell(tx, &input.project_id)?
                .context("missing import project")?;
            anyhow::ensure!(project.archived_at.is_none(), "import project is archived");

            let title = input.title.trim().to_owned();
            let create = OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                project_id: Some(input.project_id.clone()),
                title: title.clone(),
                model_selection: input.model_selection,
                runtime_mode: narrow_runtime_mode(
                    self.config.host_max_runtime_mode,
                    input.runtime_mode,
                ),
                interaction_mode: input.interaction_mode,
                created_by: Actor::User,
                creation_source: input.creation_source,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: Some(WorkspaceMode::Shared),
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            };
            let mut commit = match build_command(
                tx,
                create,
                self.config.host_max_runtime_mode,
                None,
                None,
                &mut Vec::new(),
                None,
                None,
                None,
                None,
                None,
                &mut None,
            )? {
                CommandDecision::Commit(commit) => commit,
                CommandDecision::Reject { error, .. } => anyhow::bail!("{error}"),
                _ => anyhow::bail!("unexpected create receipt"),
            };
            let Some(PendingEvent {
                event: OrchestrationEvent::ThreadCreated { thread },
                ..
            }) = commit.events.first()
            else {
                anyhow::bail!("missing thread creation event");
            };
            let mut shell = thread.clone();
            ProjectionStore::upsert_thread(tx, &shell)?;
            let mut history = Vec::with_capacity(input.messages.len());
            for msg in input.messages {
                let item = match msg.role {
                    Role::User => TurnItem::UserMessage {
                        id: TurnItemId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: None,
                        created_by: Actor::User,
                        creation_source: input.creation_source,
                        sender_thread_id: None,
                        notification: None,
                        text: msg.text,
                        attachments: Vec::new(),
                        created_at: msg.created_at,
                    },
                    Role::Assistant => TurnItem::AssistantMessage {
                        id: TurnItemId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: None,
                        text: msg.text,
                        streaming: false,
                        updated_at: msg.created_at.clone(),
                        created_at: msg.created_at,
                    },
                };
                ProjectionStore::insert_import_item(tx, &item)?;
                shell.item_count += 1;
                shell.latest_message_preview = turn_item_preview(&item);
                history.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item },
                ));
            }
            commit.events.extend(history);
            commit.events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread: shell },
            ));
            tx.execute(
                "INSERT INTO thread_imports(thread_id, source_environment, source_thread, handoff_id, continuation_run_id)
                 VALUES (?1, ?2, ?3, ?4, NULL)",
                params![
                    thread_id.as_str(),
                    input.source_environment,
                    input.source_thread,
                    input.handoff_id
                ],
            )?;
            outcome = ExternalSessionImportOutcome::Imported {
                thread_id,
                project_id: input.project_id,
                title,
            };
            Ok(InternalWrite {
                events: commit.events,
                effects: commit.effects,
                ..Default::default()
            })
        })?;
        Ok(outcome)
    }

    /// Returns `(source_environment, source_thread)` pairs for external CLI imports.
    pub fn list_imported_external_sessions(
        &self,
        handoff_id: &str,
    ) -> Result<std::collections::HashSet<(String, String)>> {
        let db = self
            .db()
            .lock()
            .map_err(|_| anyhow::anyhow!("database mutex poisoned"))?;
        let mut stmt = db.connection().prepare(
            "SELECT source_environment, source_thread FROM thread_imports WHERE handoff_id = ?1",
        )?;
        let rows = stmt.query_map([handoff_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut out = std::collections::HashSet::new();
        for row in rows {
            out.insert(row?);
        }
        Ok(out)
    }
}

pub struct ExternalSessionImport {
    pub source_environment: String,
    pub source_thread: String,
    pub handoff_id: String,
    pub project_id: ProjectId,
    pub title: String,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub creation_source: CreationSource,
    pub messages: Vec<Message>,
}

pub enum ExternalSessionImportOutcome {
    Imported {
        thread_id: ThreadId,
        project_id: ProjectId,
        title: String,
    },
    Skipped {
        reason: String,
    },
}
