//! Deterministic replays of the scheduling policy: queued human input dispatches
//! before routine wakes, and background results wait instead of being steered
//! into a turn that did not ask for them.
//!
//! `dispatch delay` is the number of Lead turns started between the human message
//! being queued and its own turn. `extra wakes` counts automatic Lead turns.

use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedWakePolicy,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderDriverKind, ProviderEvent, ProviderInstanceId, RequestId, RunId, RunRecord, RunStatus,
    RuntimeMode, RuntimeRequestKind, SessionId, ThreadId, ThreadShell, TopicId,
    TopicProjectLinkInput, TurnItem, WorkspaceMode,
};
use cgear_core::orchestrator::DelegatedResultDeliveryOutcome;
use cgear_core::persistence::Database;
use cgear_core::projection::ProjectionStore;
use cgear_core::{Orchestrator, OrchestratorConfig};

struct Lead {
    orch: Orchestrator,
    thread: ThreadId,
    project: ProjectId,
    session: SessionId,
    /// Whether the Lead's provider accepts active-turn steering.
    steerable: bool,
    dir: std::path::PathBuf,
}

impl Drop for Lead {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[derive(Clone)]
struct Worker {
    task: DelegatedTaskId,
    thread: ThreadId,
    run: RunId,
}

fn model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

fn open(dir: &std::path::Path) -> Orchestrator {
    let orch = Orchestrator::new(
        Database::open(&dir.join("cgear.db")).expect("open db"),
        OrchestratorConfig {
            display_name: "test-host".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    orch.set_topic_scratch_root(dir.join("topic-scratch"));
    orch
}

async fn accept(orch: &Orchestrator, command: OrchestrationCommand) {
    let receipt = orch.dispatch(command).await.expect("dispatch");
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "{:?}",
        receipt.error
    );
}

impl Lead {
    async fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("cgear-human-priority-{}", uuid::Uuid::new_v4()));
        let root = dir.join("proj");
        std::fs::create_dir_all(&root).expect("mkdir project");
        let orch = open(&dir);
        let project = ProjectId::new("proj_priority");
        accept(
            &orch,
            OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project.clone(),
                title: "priority".to_owned(),
                workspace_root: root.to_string_lossy().to_string(),
                default_model_selection: None,
            },
        )
        .await;
        let thread = ThreadId::new("th_lead_priority");
        accept(
            &orch,
            OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id: TopicId::new("topic_priority"),
                slug: "topic_priority".to_owned(),
                title: "Priority".to_owned(),
                brief_md: "Replay".to_owned(),
                lead_thread_id: thread.clone(),
                scratch_project_id: Some(ProjectId::new("proj_scratch_priority")),
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: model(),
                lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
                strict_enforcement: false,
                worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
                max_auto_turns_per_human_turn: Some(15),
                projects: vec![TopicProjectLinkInput {
                    project_id: project.clone(),
                    note: "main".to_owned(),
                    is_primary: true,
                }],
            },
        )
        .await;
        let session = SessionId::generate();
        {
            let now = IsoDateTime::now();
            let mut db = orch.db().lock().expect("db lock");
            db.transaction(|tx| -> anyhow::Result<()> {
                ProjectionStore::upsert_provider_session(
                    tx,
                    &cgear_core::ProviderSessionRecord {
                        session_id: session.clone(),
                        thread_id: thread.clone(),
                        session_epoch: 1,
                        provider_instance_id: ProviderInstanceId::new("pi"),
                        driver: ProviderDriverKind::Pi,
                        native_thread_id: Some("native-lead".to_owned()),
                        status: "running".to_owned(),
                        runtime_mode: RuntimeMode::FullAccess,
                        interaction_mode: InteractionMode::Default,
                        model_selection: Some(model()),
                        cwd: None,
                    lead_gating: None,
                        created_at: now.clone(),
                        updated_at: now,
                        closed_at: None,
                    },
                )
            })
            .expect("seed session");
        }
        Self {
            orch,
            thread,
            project,
            session,
            steerable: true,
            dir,
        }
    }

    async fn send(&self, text: &str, created_by: Actor, creation_source: CreationSource) -> RunId {
        let run_id = RunId::generate();
        accept(
            &self.orch,
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: self.thread.clone(),
                run_id: run_id.clone(),
                text: text.to_owned(),
                created_by,
                creation_source,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
        )
        .await;
        run_id
    }

    async fn human(&self, text: &str) -> RunId {
        self.send(text, Actor::User, CreationSource::Client).await
    }

    async fn scheduled(&self, text: &str) -> RunId {
        self.send(text, Actor::Agent, CreationSource::Server).await
    }

    async fn delegate(&self, parent_run: &RunId, title: &str) -> Worker {
        let worker = Worker {
            task: DelegatedTaskId::generate(),
            thread: ThreadId::generate(),
            run: RunId::generate(),
        };
        accept(
            &self.orch,
            OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: worker.task.clone(),
                parent_thread_id: self.thread.clone(),
                parent_run_id: parent_run.clone(),
                child_thread_id: worker.thread.clone(),
                child_run_id: worker.run.clone(),
                title: title.to_owned(),
                task: format!("Do {title}"),
                role: None,
                model_selection: model(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: Some(WorkspaceMode::Shared),
                wake_policy: DelegatedWakePolicy::OnComplete,
                target_project_id: Some(self.project.clone()),
                target_thread_id: None,
                context_policy: None,
                preset: None,
                acceptance: None,
                reviews_task_id: None,
            },
        )
        .await;
        worker
    }

    async fn settle(&self, thread_id: &ThreadId, run_id: &RunId) {
        self.orch
            .ingest_provider_event(ProviderEvent::TurnSettled {
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                native_turn_id: None,
                summary: Some("done".to_owned()),
                usage: None,
                completed_at: IsoDateTime::now(),
            })
            .await
            .expect("settle");
    }

    /// Finish Workers and run their delivery effects, as the effect worker would.
    async fn complete(&self, workers: &[&Worker]) -> Vec<DelegatedResultDeliveryOutcome> {
        for worker in workers {
            self.settle(&worker.thread, &worker.run).await;
        }
        let mut outcomes = Vec::new();
        for worker in workers {
            outcomes.push(self.deliver(worker).await);
        }
        outcomes
    }

    async fn deliver(&self, worker: &Worker) -> DelegatedResultDeliveryOutcome {
        self.orch
            .deliver_delegated_result(
                &self.thread,
                &worker.task,
                self.steerable.then_some(&self.session),
            )
            .await
            .expect("deliver")
    }

    fn shell(&self) -> ThreadShell {
        let db = self.orch.db().lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &self.thread)
            .unwrap()
            .expect("lead")
    }

    fn run(&self, id: &RunId) -> RunRecord {
        let db = self.orch.db().lock().unwrap();
        ProjectionStore::get_run(db.connection(), id)
            .unwrap()
            .expect("run")
    }

    fn active(&self) -> Option<RunId> {
        self.shell().active_run_id
    }

    /// Settle the active turn and every turn promoted after it, in dispatch order.
    async fn drain(&self) -> Vec<RunId> {
        let mut order = Vec::new();
        let mut current = self.active().expect("an active turn");
        loop {
            self.settle(&self.thread, &current).await;
            match self.active() {
                Some(next) => {
                    assert!(order.len() < 20, "queue does not drain");
                    order.push(next.clone());
                    current = next;
                }
                None => return order,
            }
        }
    }

    /// `(dispatch delay, extra wakes)` for the human run within a dispatch order.
    fn measure(&self, order: &[RunId], human: &RunId) -> (usize, usize) {
        let delay = order
            .iter()
            .position(|id| id == human)
            .expect("human turn ran");
        let wakes = order
            .iter()
            .filter(|id| self.run(id).created_by == Actor::Agent)
            .count();
        (delay, wakes)
    }

    fn count(&self, sql: &str) -> i64 {
        let db = self.orch.db().lock().unwrap();
        db.connection()
            .query_row(sql, [self.thread.as_str()], |row| row.get(0))
            .unwrap()
    }

    fn steers(&self) -> i64 {
        self.count(
            "SELECT COUNT(*) FROM effect_outbox WHERE thread_id = ?1 AND effect_type = 'steerTurn'",
        )
    }

    /// Task ids of every completion message the Lead was given, one entry per message.
    fn delivered(&self) -> Vec<DelegatedTaskId> {
        let db = self.orch.db().lock().unwrap();
        ProjectionStore::list_context_items(db.connection(), &self.thread)
            .unwrap()
            .into_iter()
            .filter_map(|item| match item {
                TurnItem::UserMessage {
                    notification:
                        Some(cgear_contracts::DelegatedNotification::DelegatedTask {
                            task_ids, ..
                        }),
                    ..
                } => Some(task_ids),
                _ => None,
            })
            .flatten()
            .collect()
    }
}

/// A Lead whose automatic turn is running: the wake for an earlier delegation.
async fn lead_in_automatic_turn() -> (Lead, RunId) {
    let lead = Lead::new().await;
    let first = lead.human("Start the groundwork").await;
    let worker = lead.delegate(&first, "Groundwork").await;
    lead.settle(&lead.thread, &first).await;
    lead.complete(&[&worker]).await;
    let wake = lead.active().expect("wake turn");
    assert_eq!(lead.run(&wake).created_by, Actor::Agent);
    (lead, wake)
}

#[tokio::test]
async fn queued_human_correction_dispatches_before_older_simultaneous_completions() {
    for steerable in [true, false] {
        replay_correction_during_completions(steerable).await;
    }
}

/// Both provider capabilities end at `(dispatch delay, extra wakes) == (0, 1)`.
async fn replay_correction_during_completions(steerable: bool) {
    let mut lead = Lead::new().await;
    lead.steerable = steerable;
    let busy = lead.human("Fan out on Y").await;
    let first = lead.delegate(&busy, "Y part one").await;
    let second = lead.delegate(&busy, "Y part two").await;
    lead.settle(&lead.thread, &busy).await;
    let current = lead.human("Explain the plan").await;

    lead.complete(&[&first, &second]).await;
    let correction = lead.human("Check X first; hold further work on Y").await;

    assert_eq!(lead.steers(), 0, "unrelated results stay out of this turn");
    lead.orch
        .ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
            thread_id: lead.thread.clone(),
            run_id: current.clone(),
            request_id: RequestId::new("req_priority"),
            native_request_id: None,
            kind: RuntimeRequestKind::Command,
            prompt: Some("rm -rf build".to_owned()),
            reason: None,
            tool_name: Some("bash".to_owned()),
            input: None,
            questions: Vec::new(),
            created_at: IsoDateTime::now(),
        })
        .await
        .expect("approval");
    assert_eq!(
        lead.shell().pending_request_count,
        1,
        "approval is visible while completions and input are queued"
    );

    let order = lead.drain().await;
    assert_eq!(order.first(), Some(&correction));
    assert_eq!(lead.measure(&order, &correction), (0, 1));
    assert_eq!(
        lead.delivered().len(),
        2,
        "one coalesced wake, no duplicates"
    );
}

#[tokio::test]
async fn human_turn_takes_only_the_results_it_delegated() {
    let lead = Lead::new().await;
    let earlier = lead.human("Start the long job").await;
    let unrelated = lead.delegate(&earlier, "Long job").await;
    lead.settle(&lead.thread, &earlier).await;
    let current = lead.human("Run a quick check and use its answer").await;
    let awaited = lead.delegate(&current, "Quick check").await;

    lead.complete(&[&unrelated]).await;
    assert_eq!(lead.steers(), 0);
    lead.complete(&[&awaited]).await;
    assert_eq!(lead.steers(), 1, "the awaited result advances the turn");
    assert_eq!(lead.active(), Some(current));

    let order = lead.drain().await;
    assert_eq!(order.len(), 1, "one extra wake, for the unrelated result");
    assert_eq!(lead.run(&order[0]).created_by, Actor::Agent);
    assert_eq!(lead.delivered().len(), 2);
}

#[tokio::test]
async fn steering_a_message_into_an_automatic_turn_makes_it_a_human_turn() {
    let lead = Lead::new().await;
    let first = lead.human("Fan out").await;
    let done = lead.delegate(&first, "Quick").await;
    let slow = lead.delegate(&first, "Slow").await;
    lead.settle(&lead.thread, &first).await;
    lead.complete(&[&done]).await;
    let wake = lead.active().expect("wake turn");
    lead.orch
        .ingest_provider_event(ProviderEvent::TurnStarted {
            thread_id: lead.thread.clone(),
            run_id: wake.clone(),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        })
        .await
        .expect("start wake");
    accept(
        &lead.orch,
        OrchestrationCommand::RunSteer {
            command_id: CommandId::generate(),
            thread_id: lead.thread.clone(),
            target_run_id: wake,
            text: "Only look at X".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
        },
    )
    .await;
    let steers = lead.steers();

    lead.complete(&[&slow]).await;
    assert_eq!(lead.steers(), steers);
    assert_eq!(lead.drain().await.len(), 1);
}

#[tokio::test]
async fn background_events_neither_extend_nor_overtake_pending_human_input() {
    let (lead, wake) = lead_in_automatic_turn().await;
    let workers = [
        lead.delegate(&wake, "Alpha").await,
        lead.delegate(&wake, "Beta").await,
    ];
    let older = lead.human("Unrelated earlier request").await;
    lead.settle(&lead.thread, &wake).await;
    assert_eq!(lead.active(), Some(older.clone()));
    let extra = lead.delegate(&older, "Gamma").await;
    let automatic = lead.scheduled("Nightly report").await;
    let first = lead.human("First correction").await;
    lead.complete(&[&workers[0]]).await;
    let second = lead.human("Second correction").await;
    lead.complete(&[&workers[1]]).await;
    lead.scheduled("Another report").await;
    accept(
        &lead.orch,
        OrchestrationCommand::RunReorderQueued {
            command_id: CommandId::generate(),
            thread_id: lead.thread.clone(),
            run_ids: {
                let db = lead.orch.db().lock().unwrap();
                let mut queued: Vec<RunRecord> =
                    ProjectionStore::list_runs(db.connection(), &lead.thread)
                        .unwrap()
                        .into_iter()
                        .filter(|run| run.status == RunStatus::Queued && run.id != older)
                        .collect();
                queued.sort_by_key(|run| run.ordinal);
                let mut ids: Vec<RunId> = queued.into_iter().map(|run| run.id).collect();
                // Swap the two corrections; automatic deliveries keep their slots.
                let a = ids.iter().position(|id| id == &first).unwrap();
                let b = ids.iter().position(|id| id == &second).unwrap();
                ids.swap(a, b);
                ids
            },
        },
    )
    .await;

    // Gamma was delegated by the running human turn, so it may be steered.
    lead.complete(&[&extra]).await;
    assert_eq!(lead.steers(), 1);

    let order = lead.drain().await;
    assert_eq!(&order[..2], &[second, first], "manual order is kept");
    assert_eq!(
        order[2], automatic,
        "background work then runs by request time"
    );
    assert_eq!(order.len(), 5, "two reports and one coalesced wake");
    assert_eq!(lead.delivered().len(), 4);
}

#[tokio::test]
async fn automatic_turn_stops_absorbing_results_once_human_input_is_queued() {
    let (lead, wake) = lead_in_automatic_turn().await;
    let early = lead.delegate(&wake, "Early").await;
    let late = lead.delegate(&wake, "Late").await;
    lead.complete(&[&early]).await;
    assert_eq!(lead.steers(), 1, "no human waiting: steering is unchanged");

    let correction = lead.human("Stop after this step").await;
    lead.complete(&[&late]).await;
    assert_eq!(lead.steers(), 1);

    let order = lead.drain().await;
    assert_eq!(lead.measure(&order, &correction), (0, 1));
}

#[tokio::test]
async fn explicitly_reordered_agent_message_stays_ahead_of_human_input() {
    let lead = Lead::new().await;
    lead.human("Busy").await;
    let peer = lead
        .send("From another thread", Actor::Agent, CreationSource::Mcp)
        .await;
    let mine = lead.human("Mine").await;
    accept(
        &lead.orch,
        OrchestrationCommand::RunReorderQueued {
            command_id: CommandId::generate(),
            thread_id: lead.thread.clone(),
            run_ids: vec![peer.clone(), mine.clone()],
        },
    )
    .await;
    assert_eq!(lead.drain().await, vec![peer, mine]);
}

#[tokio::test]
async fn deferred_completion_survives_restart_and_is_consumed_once() {
    let mut lead = Lead::new().await;
    let busy = lead.human("Fan out").await;
    let worker = lead.delegate(&busy, "Result").await;
    lead.settle(&lead.thread, &busy).await;
    let current = lead.human("Other work").await;
    lead.complete(&[&worker]).await;
    let correction = lead.human("Correction").await;

    lead.orch = open(&lead.dir);
    assert_eq!(lead.active(), Some(current));
    assert_eq!(
        lead.deliver(&worker).await,
        DelegatedResultDeliveryOutcome::Skipped
    );

    let order = lead.drain().await;
    assert_eq!(lead.measure(&order, &correction), (0, 1));
    assert_eq!(
        lead.deliver(&worker).await,
        DelegatedResultDeliveryOutcome::Skipped
    );
    assert_eq!(lead.delivered(), vec![worker.task.clone()]);
    assert_eq!(
        lead.count(
            "SELECT COUNT(*) FROM delegated_result_reports r
             JOIN delegated_tasks t ON t.task_id = r.task_id
             WHERE t.parent_thread_id = ?1 AND r.reported_at IS NOT NULL"
        ),
        1
    );
}

#[tokio::test]
async fn background_input_after_a_failed_turn_starts_the_queued_human_message() {
    for scheduled in [false, true] {
        let lead = Lead::new().await;
        let busy = lead.human("Fan out").await;
        let worker = lead.delegate(&busy, "Result").await;
        let correction = lead.human("Correction").await;
        lead.orch
            .ingest_provider_event(ProviderEvent::TurnFailed {
                thread_id: lead.thread.clone(),
                run_id: busy,
                native_turn_id: None,
                message: "provider failed".to_owned(),
                code: None,
                retryable: false,
                failed_at: IsoDateTime::now(),
            })
            .await
            .expect("fail turn");
        assert_eq!(lead.active(), None);

        let background = if scheduled {
            Some(lead.scheduled("Nightly report").await)
        } else {
            lead.complete(&[&worker]).await;
            None
        };

        assert_eq!(lead.active(), Some(correction.clone()));
        assert_eq!(lead.shell().latest_run_id, Some(correction));
        let order = lead.drain().await;
        assert_eq!(order.len(), 1, "the background turn follows");
        if let Some(id) = background {
            assert_eq!(order[0], id);
        }
    }
}
