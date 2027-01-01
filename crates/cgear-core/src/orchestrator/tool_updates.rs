use super::*;
use tokio::time::{Duration, Instant};

const UPDATE_INTERVAL: Duration = Duration::from_millis(150);

type Key = (ThreadId, TurnItemId);
pub(super) type ToolWindows = StdMutex<HashMap<Key, Window>>;

pub(super) struct Window {
    deadline: Instant,
    status: ToolCallStatus,
    pending: Option<ToolUpdate>,
}

#[derive(Clone)]
pub(super) struct ToolUpdate {
    pub run_id: RunId,
    pub output: Option<serde_json::Value>,
    pub status: ToolCallStatus,
    pub at: IsoDateTime,
    pub completed: bool,
    pub exit_code: Option<i32>,
}

impl Orchestrator {
    /// Providers send cumulative output snapshots. Keep only the latest supplied
    /// field between writes, including when completion carries no output.
    pub(super) async fn ingest_tool_update(&self, key: Key, mut update: ToolUpdate) -> Result<()> {
        let _guard = self.command_lock.thread(&key.0).await;
        let now = Instant::now();
        let streaming = !update.completed && crate::activity::is_active_tool_status(update.status);
        {
            let mut windows = self.tool_windows.lock().expect("tool windows poisoned");
            if let Some(window) = windows.get_mut(&key) {
                let previous = window.pending.take();
                let timer_running = previous.is_some();
                if update.output.is_none() {
                    update.output = previous.and_then(|u| u.output);
                }
                if streaming && window.status == update.status && now < window.deadline {
                    window.pending = Some(update);
                    if !timer_running {
                        self.schedule_tool_flush(key, window.deadline);
                    }
                    return Ok(());
                }
                windows.remove(&key);
            }
        }

        // First frame, status changes and completion are always synchronous.
        let status = update.status;
        let can_buffer = self.persist_tool_update(&key, update)?;
        if streaming && can_buffer {
            self.tool_windows
                .lock()
                .expect("tool windows poisoned")
                .insert(
                    key,
                    Window {
                        deadline: Instant::now() + UPDATE_INTERVAL,
                        status,
                        pending: None,
                    },
                );
        }
        Ok(())
    }

    fn schedule_tool_flush(&self, key: Key, deadline: Instant) {
        let orch = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep_until(deadline).await;
            let _guard = orch.command_lock.thread(&key.0).await;
            let pending = {
                let mut windows = orch.tool_windows.lock().expect("tool windows poisoned");
                // A completion removes the window. A synchronous write after the
                // deadline starts a new one and owns its own timer.
                let Some(window) = windows.get_mut(&key).filter(|w| w.deadline == deadline) else {
                    return;
                };
                window.deadline = Instant::now() + UPDATE_INTERVAL;
                window.pending.take()
            };
            if let Some(update) = pending
                && let Err(error) = orch.persist_tool_update(&key, update.clone())
            {
                tracing::warn!(%error, "failed to flush streaming tool output");
                // The thread lock keeps completion and newer snapshots out until
                // the pending update and its retry timer are back in sync.
                let mut windows = orch.tool_windows.lock().expect("tool windows poisoned");
                let window = windows.get_mut(&key).expect("locked tool window");
                window.pending = Some(update);
                if !orch.is_shutting_down() {
                    window.deadline = Instant::now() + UPDATE_INTERVAL;
                    orch.schedule_tool_flush(key, window.deadline);
                }
            }
        });
    }

    /// Called under the thread lock (or exclusive gate at shutdown).
    pub(super) fn flush_tool_updates(&self, thread: Option<&ThreadId>) -> Result<()> {
        let mut pending: Vec<_> = self
            .tool_windows
            .lock()
            .expect("tool windows poisoned")
            .extract_if(|key, _| thread.is_none_or(|thread| thread == &key.0))
            .collect();
        // Keep the original windows (including their timer deadlines) until commit.
        while let Some((key, window)) = pending.last() {
            if let Some(update) = &window.pending
                && let Err(error) = self.persist_tool_update(key, update.clone())
            {
                self.tool_windows
                    .lock()
                    .expect("tool windows poisoned")
                    .extend(pending);
                return Err(error);
            }
            pending.pop();
        }
        Ok(())
    }

    // Provider transitions are delivered once. Pending output can retry on its timer.
    pub(super) fn flush_tools_before_transition(&self, thread_id: &ThreadId) {
        if let Err(error) = self.flush_tool_updates(Some(thread_id)) {
            tracing::warn!(%thread_id, %error, "failed to flush tool output before provider transition");
        }
    }

    pub(crate) async fn flush_tools_on_shutdown(&self) {
        let _guard = self.command_lock.global().await;
        if let Err(error) = self.flush_tool_updates(None) {
            tracing::warn!(%error, "failed to flush tool output during shutdown");
        }
    }

    fn persist_tool_update(&self, (thread_id, item_id): &Key, update: ToolUpdate) -> Result<bool> {
        let mut can_buffer = false;
        self.sink.write_internal_with(|tx| {
            let Some((running, active_run)) = tx
                .prepare_cached(
                    "SELECT status = 'running', active_run_id FROM threads WHERE id = ?1",
                )?
                .query_row([thread_id.as_str()], |r| {
                    Ok((
                        r.get::<_, bool>(0)?,
                        r.get::<_, Option<String>>(1)?.map(RunId::new),
                    ))
                })
                .optional()?
            else {
                return Ok(InternalWrite::default());
            };

            let ToolUpdate {
                run_id,
                output,
                status,
                at,
                completed,
                exit_code,
            } = update;
            let existing = ProjectionStore::get_turn_item(tx, item_id)?;
            let mut item = match existing {
                Some(item @ TurnItem::ToolCall { .. }) => item,
                _ => TurnItem::ToolCall {
                    id: item_id.clone(),
                    thread_id: thread_id.clone(),
                    run_id: None,
                    native_item_id: None,
                    tool_name: "tool".to_owned(),
                    input: json!({}),
                    output: None,
                    status,
                    exit_code: None,
                    details_truncated: false,
                    started_at: Some(at.clone()),
                    completed_at: None,
                    updated_at: at.clone(),
                },
            };
            let TurnItem::ToolCall {
                run_id: item_run,
                tool_name,
                input,
                output: previous,
                status: item_status,
                exit_code: code,
                details_truncated,
                completed_at,
                updated_at,
                ..
            } = &mut item
            else {
                unreachable!()
            };
            item_run.get_or_insert(run_id);
            // Never retain unredacted secret payloads in a throttle window.
            can_buffer = !is_secret_tool_call(tool_name, input);
            *previous =
                redact_secret_tool_output(tool_name, input, output.or_else(|| previous.take()));
            *item_status = status;
            *details_truncated = false;
            *updated_at = at.clone();
            if completed {
                *code = exit_code;
                *completed_at = Some(at.clone());
            }

            // The shell's activity is derived from the active tool set. Hydrate
            // issues, pull requests and other shell fields only for a transition.
            let changed = if running {
                let activity = |exclude| {
                    crate::activity::derive_thread_active_activity(
                        tx,
                        thread_id,
                        ThreadStatus::Running,
                        active_run.as_ref(),
                        exclude,
                    )
                };
                let next = if crate::activity::is_active_tool_status(status) {
                    Some(crate::activity::classify_tool_call_activity(
                        tool_name, input,
                    ))
                } else {
                    activity(Some(item_id.as_str()))?
                };
                (next != activity(None)?).then_some(next)
            } else {
                None
            };
            let mut events = vec![thread_event(
                thread_id,
                OrchestrationEvent::TurnItemUpserted { item },
            )];
            if let Some(next) = changed {
                let mut thread =
                    ProjectionStore::get_thread_shell(tx, thread_id)?.expect("loaded thread");
                thread.active_activity = next;
                thread.updated_at = thread.updated_at.max(at);
                events.push(thread_event(
                    thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }
            Ok(InternalWrite {
                events,
                ..Default::default()
            })
        })?;
        Ok(can_buffer)
    }
}
