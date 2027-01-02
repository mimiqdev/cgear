//! Recovery of Worker results whose Lead summary ended abnormally.

use cgear_contracts::{
    Actor, AttentionRequestKind, CommandId, CommandReceipt, CommandReceiptStatus, CreationSource,
    DelegatedResultRef, DelegatedTaskId, DelegatedWakePolicy, InteractionMode, IsoDateTime,
    LimitRecoveryState, ModelSelection, OrchestrationCommand, PendingAttentionItem, ProjectId,
    ProviderDriverKind, ProviderEvent, ProviderInstanceId, RunId, RunRecord, RunStatus,
    RuntimeMode, SessionId, ThreadGoalAction, ThreadGoalStatus, ThreadId, TopicId,
    TopicProjectLinkInput, TurnItem, WorkspaceMode,
};
use cgear_core::orchestrator::DelegatedResultDeliveryOutcome;
use cgear_core::persistence::Database;
use cgear_core::projection::ProjectionStore;
use cgear_core::{
    EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry,
    ProviderRuntimeRecoveryService, ProviderSessionRecord,
};

fn model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

struct Fixture {
    orch: Orchestrator,
    dir: std::path::PathBuf,
    project: ProjectId,
    topic: TopicId,
    lead: ThreadId,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn open(dir: &std::path::Path) -> Orchestrator {
    let db = Database::open(&dir.join("cgear.db")).expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "test-host".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    orch.set_topic_cwd_root(dir.join("topic-scratch"));
    orch
}

fn accepted(receipt: &CommandReceipt) {
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "{:?}",
        receipt.error
    );
}

struct Worker {
    task: DelegatedTaskId,
    thread: ThreadId,
    run: RunId,
}

impl Worker {
    fn result(&self) -> DelegatedResultRef {
        DelegatedResultRef {
            task_id: self.task.clone(),
            child_run_id: self.run.clone(),
        }
    }
}

impl Fixture {
    async fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("cgear-recovery-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("repo")).expect("mkdir");
        let orch = open(&dir);
        let project = ProjectId::new("proj");
        let receipt = orch
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project.clone(),
                title: "proj".to_owned(),
                workspace_root: dir.join("repo").to_string_lossy().to_string(),
                default_model_selection: None,
            })
            .await
            .expect("project");
        accepted(&receipt);
        let topic = TopicId::new("topic");
        let lead = ThreadId::new("lead");
        let receipt = orch
            .dispatch(OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id: topic.clone(),
                slug: "topic".to_owned(),
                title: "Topic".to_owned(),
                brief_md: String::new(),
                lead_thread_id: lead.clone(),
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: model(),
                lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
                strict_enforcement: false,
                worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
                max_auto_turns_per_human_turn: Some(15),
                projects: vec![TopicProjectLinkInput {
                    project_id: project.clone(),
                    is_primary: true,
                    note: String::new(),
                }],
            })
            .await
            .expect("topic");
        accepted(&receipt);
        Self {
            orch,
            dir,
            project,
            topic,
            lead,
        }
    }

    async fn send(&self, run: &RunId, text: &str) {
        let receipt = self
            .orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: self.lead.clone(),
                run_id: run.clone(),
                text: text.to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            })
            .await
            .expect("send");
        accepted(&receipt);
    }

    async fn lead_turn(&self, text: &str) -> RunId {
        let run = RunId::generate();
        self.send(&run, text).await;
        run
    }

    /// Same fixture, but the parent is an ordinary thread rather than a Topic Lead.
    async fn plain_parent() -> Self {
        let mut fx = Self::new().await;
        let thread_id = ThreadId::new("parent");
        let receipt = fx
            .orch
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                project_id: Some(fx.project.clone()),
                title: "Parent".to_owned(),
                model_selection: model(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            })
            .await
            .expect("thread");
        accepted(&receipt);
        fx.lead = thread_id;
        fx
    }

    async fn either(plain: bool) -> Self {
        if plain {
            Self::plain_parent().await
        } else {
            Self::new().await
        }
    }

    async fn started(&self, run: &RunId) {
        self.orch
            .ingest_provider_event(ProviderEvent::TurnStarted {
                thread_id: self.lead.clone(),
                run_id: run.clone(),
                native_turn_id: None,
                started_at: IsoDateTime::now(),
            })
            .await
            .expect("turn started");
    }

    fn set_limit_recovery(&self, failed_run: &RunId) {
        let mut db = self.orch.db().lock().expect("db");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut thread = ProjectionStore::get_thread_shell(tx, &self.lead)?.expect("parent");
            thread.limit_recovery = Some(LimitRecoveryState {
                failed_run_id: failed_run.clone(),
                resume_at: IsoDateTime::now(),
                retry_count: 1,
                reason: "HTTP 429".to_owned(),
            });
            ProjectionStore::upsert_thread(tx, &thread)
        })
        .expect("limit recovery");
    }

    fn pending_limit_recovery(&self) -> bool {
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::get_thread_shell(db.connection(), &self.lead)
            .expect("thread query")
            .expect("parent")
            .limit_recovery
            .is_some()
    }

    fn delegate(&self, parent_run: &RunId, worker: &Worker, title: &str) -> OrchestrationCommand {
        OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: worker.task.clone(),
            parent_thread_id: self.lead.clone(),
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
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(self.project.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        }
    }

    async fn spawn(&self, parent_run: &RunId, title: &str) -> Worker {
        let worker = Worker {
            task: DelegatedTaskId::generate(),
            thread: ThreadId::generate(),
            run: RunId::generate(),
        };
        let receipt = self
            .orch
            .dispatch(self.delegate(parent_run, &worker, title))
            .await
            .expect("delegate");
        accepted(&receipt);
        worker
    }

    async fn settle(&self, thread: &ThreadId, run: &RunId, summary: &str) {
        self.orch
            .ingest_provider_event(ProviderEvent::TurnSettled {
                thread_id: thread.clone(),
                run_id: run.clone(),
                native_turn_id: None,
                summary: Some(summary.to_owned()),
                usage: None,
                completed_at: IsoDateTime::now(),
            })
            .await
            .expect("settle");
    }

    async fn fail(&self, run: &RunId) {
        self.orch
            .ingest_provider_event(ProviderEvent::TurnFailed {
                thread_id: self.lead.clone(),
                run_id: run.clone(),
                native_turn_id: None,
                message: "provider disconnected".to_owned(),
                code: None,
                retryable: true,
                failed_at: IsoDateTime::now(),
            })
            .await
            .expect("fail");
    }

    async fn read_result(&self, worker: &Worker, observer: &RunId) {
        self.orch
            .mark_delegated_task_delivered_by(&worker.task, Some(observer))
            .await
            .expect("read result");
    }

    /// Lead delegates, reads every result, then its summary turn fails.
    async fn interrupted(&self, titles: &[&str]) -> Vec<Worker> {
        let lead_run = self.lead_turn("Delegate").await;
        let mut workers = Vec::new();
        for title in titles {
            workers.push(self.spawn(&lead_run, title).await);
        }
        for (worker, title) in workers.iter().zip(titles) {
            self.settle(&worker.thread, &worker.run, &format!("{title} is done"))
                .await;
            self.read_result(worker, &lead_run).await;
        }
        self.fail(&lead_run).await;
        workers
    }

    fn resummarize(&self, run: &RunId, workers: &[&Worker]) -> OrchestrationCommand {
        OrchestrationCommand::LeadResummarize {
            command_id: CommandId::generate(),
            thread_id: self.lead.clone(),
            run_id: run.clone(),
            results: workers.iter().map(|w| w.result()).collect(),
        }
    }

    async fn recover(&self, workers: &[&Worker]) -> RunId {
        let run = RunId::generate();
        let receipt = self
            .orch
            .dispatch(self.resummarize(&run, workers))
            .await
            .expect("resummarize");
        accepted(&receipt);
        run
    }

    fn items(&self) -> Vec<PendingAttentionItem> {
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::list_pending_attention(db.connection())
            .expect("attention")
            .into_iter()
            .filter(|i| i.request_kind == AttentionRequestKind::SummaryInterrupted)
            .collect()
    }

    fn item(&self, worker: &Worker) -> Option<PendingAttentionItem> {
        self.items()
            .into_iter()
            .find(|i| i.request_id == worker.task.as_str())
    }

    fn recovery_run_of(&self, worker: &Worker) -> Option<RunId> {
        self.item(worker)
            .expect("item")
            .interrupted_summary
            .expect("summary state")
            .recovery_run_id
    }

    fn runs(&self, thread: &ThreadId) -> Vec<RunRecord> {
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::list_runs(db.connection(), thread).expect("runs")
    }

    fn active_run(&self) -> Option<RunId> {
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::get_thread_shell(db.connection(), &self.lead)
            .expect("thread query")
            .expect("lead")
            .active_run_id
    }

    /// Reopens the database and runs startup recovery, as a new process would.
    async fn restart(&mut self) {
        self.orch = open(&self.dir);
        ProviderRuntimeRecoveryService::recover_on_startup(&self.orch)
            .await
            .expect("restart recovery");
    }

    fn run(&self, run: &RunId) -> RunRecord {
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::get_run(db.connection(), run)
            .expect("run query")
            .expect("run")
    }

    fn prompt(&self, run: &RunId) -> String {
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::list_turn_items(db.connection(), &self.lead)
            .expect("items")
            .into_iter()
            .find_map(|item| match item {
                TurnItem::UserMessage {
                    run_id: Some(id),
                    text,
                    ..
                } if &id == run => Some(text),
                _ => None,
            })
            .expect("run prompt")
    }

    fn goal_status(&self) -> ThreadGoalStatus {
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::get_thread_shell(db.connection(), &self.lead)
            .expect("thread query")
            .expect("lead")
            .goal
            .expect("goal")
            .status
    }

    /// Lead turn with an in-flight completion steer covering these Workers.
    async fn steered(&self, titles: &[&str]) -> (RunId, Vec<Worker>) {
        let lead_run = self.lead_turn("Delegate").await;
        let mut workers = Vec::new();
        for title in titles {
            workers.push(self.spawn(&lead_run, title).await);
        }
        for (worker, title) in workers.iter().zip(titles) {
            self.settle(&worker.thread, &worker.run, &format!("{title} is done"))
                .await;
        }
        let session = SessionId::generate();
        let now = IsoDateTime::now();
        {
            let mut db = self.orch.db().lock().expect("db");
            db.transaction(|tx| -> anyhow::Result<()> {
                ProjectionStore::upsert_provider_session(
                    tx,
                    &ProviderSessionRecord {
                        session_id: session.clone(),
                        thread_id: self.lead.clone(),
                        session_epoch: 1,
                        provider_instance_id: ProviderInstanceId::new("pi"),
                        driver: ProviderDriverKind::Pi,
                        native_thread_id: None,
                        status: "running".to_owned(),
                        runtime_mode: RuntimeMode::FullAccess,
                        interaction_mode: InteractionMode::Default,
                        model_selection: Some(model()),
                        cwd: None,
                    lead_gating: None,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                        closed_at: None,
                    },
                )
            })
            .expect("session");
        }
        assert_eq!(self.deliver(&workers[0], Some(&session)).await, lead_run);
        (lead_run, workers)
    }

    /// Runs only the pending steer, with no provider, so it takes the fallback path.
    async fn fail_steer(&mut self) {
        let execute = |sql: &str| {
            let db = self.orch.db().lock().expect("db");
            db.connection().execute(sql, []).expect("outbox");
        };
        execute(
            "UPDATE effect_outbox SET available_at = '2099-01-01T00:00:00Z'
             WHERE effect_type != 'steerTurn'",
        );
        let worker = EffectWorker::start(self.orch.clone(), ProviderRegistry::new());
        let unsettled = || -> i64 {
            let db = self.orch.db().lock().expect("db");
            db.connection()
                .query_row(
                    "SELECT COUNT(*) FROM effect_outbox
                     WHERE effect_type = 'steerTurn' AND status IN ('pending', 'running')",
                    [],
                    |row| row.get(0),
                )
                .expect("outbox")
        };
        for _ in 0..500 {
            if unsettled() == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(unsettled(), 0, "steer did not settle");
        worker.shutdown().await;
        // A shut-down orchestrator ignores turn events; continue on the same database.
        self.orch = open(&self.dir);
    }

    /// Delivers the pending completion wake and returns the Lead run that claimed it.
    async fn deliver(&self, worker: &Worker, session: Option<&SessionId>) -> RunId {
        let outcome = self
            .orch
            .deliver_delegated_result(&self.lead, &worker.task, session)
            .await
            .expect("deliver");
        assert_eq!(outcome, DelegatedResultDeliveryOutcome::Delivered);
        let db = self.orch.db().lock().expect("db");
        ProjectionStore::get_delegated_task(db.connection(), &worker.task)
            .expect("task query")
            .expect("task")
            .observed_by_parent_run_id
            .expect("claiming run")
    }
}

#[tokio::test]
async fn unrelated_success_keeps_the_result_until_an_explicit_resummarize() {
    let fx = Fixture::new().await;
    let workers = fx.interrupted(&["Worker A"]).await;
    let a = &workers[0];
    assert!(fx.item(a).is_some());

    let unrelated = fx.lead_turn("What is the weather?").await;
    fx.read_result(a, &unrelated).await;
    fx.settle(&fx.lead, &unrelated, "Sunny").await;
    let item = fx
        .item(a)
        .expect("unrelated success must not clear the result");
    assert_eq!(item.topic_id.as_ref(), Some(&fx.topic));
    assert_eq!(
        item.interrupted_summary.map(|s| s.child_run_id),
        Some(a.run.clone())
    );

    let recovery = fx.recover(&[a]).await;
    assert_eq!(fx.recovery_run_of(a), Some(recovery.clone()));
    let prompt = fx.prompt(&recovery);
    assert!(prompt.contains("Worker A is done"), "{prompt}");
    fx.settle(&fx.lead, &recovery, "A is done").await;

    assert!(fx.items().is_empty());
    assert_eq!(fx.runs(&a.thread).len(), 1, "the Worker must not run again");
    let db = fx.orch.db().lock().expect("db");
    let tasks = ProjectionStore::list_delegated_tasks(db.connection(), &fx.lead).expect("tasks");
    assert_eq!(tasks.len(), 1);
}

#[tokio::test]
async fn successful_first_summary_never_needs_recovery() {
    let fx = Fixture::new().await;
    let lead_run = fx.lead_turn("Delegate").await;
    let a = fx.spawn(&lead_run, "Worker A").await;
    fx.settle(&a.thread, &a.run, "done").await;
    fx.read_result(&a, &lead_run).await;
    assert!(
        fx.items().is_empty(),
        "a running summary is not interrupted"
    );
    fx.settle(&fx.lead, &lead_run, "Summary").await;
    assert!(fx.items().is_empty());

    let receipt = fx
        .orch
        .dispatch(fx.resummarize(&RunId::generate(), &[&a]))
        .await
        .expect("dispatch");
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(receipt.error.unwrap_or_default().contains("stale result"));
}

#[tokio::test]
async fn recovering_a_subset_clears_only_that_subset() {
    let fx = Fixture::new().await;
    let workers = fx.interrupted(&["Worker A", "Worker B"]).await;
    let (a, b) = (&workers[0], &workers[1]);
    assert_eq!(fx.items().len(), 2);

    let recovery = fx.recover(&[a]).await;
    assert!(!fx.prompt(&recovery).contains("Worker B is done"));
    assert_eq!(fx.recovery_run_of(b), None);
    fx.settle(&fx.lead, &recovery, "A reported").await;

    assert!(fx.item(a).is_none());
    assert!(fx.item(b).is_some());
}

#[tokio::test]
async fn failed_or_cancelled_recovery_leaves_the_result_recoverable() {
    let fx = Fixture::new().await;
    let workers = fx.interrupted(&["Worker A"]).await;
    let a = &workers[0];

    let failed = fx.recover(&[a]).await;
    fx.fail(&failed).await;
    assert_eq!(fx.recovery_run_of(a), None);

    // Queued behind another turn, then cancelled by hand.
    let busy = fx.lead_turn("Something else").await;
    let queued = fx.recover(&[a]).await;
    assert_eq!(fx.active_run(), Some(busy.clone()));
    assert_eq!(fx.run(&queued).status, RunStatus::Queued);
    assert_eq!(fx.recovery_run_of(a), Some(queued.clone()));
    let cancel = fx
        .orch
        .dispatch(OrchestrationCommand::RunCancelQueued {
            command_id: CommandId::generate(),
            thread_id: fx.lead.clone(),
            run_id: queued,
        })
        .await
        .expect("cancel queued");
    accepted(&cancel);
    assert_eq!(fx.recovery_run_of(a), None);
    fx.settle(&fx.lead, &busy, "ok").await;

    let second = fx.recover(&[a]).await;
    fx.settle(&fx.lead, &second, "reported").await;
    assert!(fx.items().is_empty());
}

#[tokio::test]
async fn unresolved_results_survive_a_process_restart() {
    let mut fx = Fixture::new().await;
    let workers = fx.interrupted(&["Worker A"]).await;
    let a = &workers[0];

    // Restart before the provider claimed the turn: held in the queue.
    let unclaimed = fx.recover(&[a]).await;
    fx.restart().await;
    assert_eq!(fx.run(&unclaimed).status, RunStatus::Queued);
    assert_eq!(fx.active_run(), None);
    assert_eq!(fx.recovery_run_of(a), Some(unclaimed.clone()));
    let start = fx
        .orch
        .dispatch(OrchestrationCommand::RunStartQueued {
            command_id: CommandId::generate(),
            thread_id: fx.lead.clone(),
            run_id: unclaimed.clone(),
        })
        .await
        .expect("start held recovery");
    accepted(&start);

    // Restart while the turn is running: interrupted and offered again.
    fx.orch
        .ingest_provider_event(ProviderEvent::TurnStarted {
            thread_id: fx.lead.clone(),
            run_id: unclaimed.clone(),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        })
        .await
        .expect("turn started");
    fx.restart().await;
    assert_eq!(fx.run(&unclaimed).status, RunStatus::Interrupted);
    assert_eq!(fx.recovery_run_of(a), None);
    assert_eq!(fx.runs(&a.thread).len(), 1);
}

#[tokio::test]
async fn repeated_clicks_and_concurrent_clients_schedule_one_recovery() {
    let fx = Fixture::new().await;
    let workers = fx.interrupted(&["Worker A"]).await;
    let a = &workers[0];
    let before = fx.runs(&fx.lead).len();

    let first = fx.resummarize(&RunId::generate(), &[a]);
    let second = fx.resummarize(&RunId::generate(), &[a]);
    let (left, right) = tokio::join!(fx.orch.dispatch(first.clone()), fx.orch.dispatch(second));
    accepted(&left.expect("first client"));
    accepted(&right.expect("second client"));
    accepted(&fx.orch.dispatch(first).await.expect("repeated click"));
    assert_eq!(fx.runs(&fx.lead).len(), before + 1);

    let recovery = fx.recovery_run_of(a).expect("pending recovery");
    let wrong_version = fx
        .orch
        .dispatch(OrchestrationCommand::LeadResummarize {
            command_id: CommandId::generate(),
            thread_id: fx.lead.clone(),
            run_id: RunId::generate(),
            results: vec![DelegatedResultRef {
                task_id: a.task.clone(),
                child_run_id: RunId::new("run_stale"),
            }],
        })
        .await
        .expect("dispatch");
    assert_eq!(wrong_version.status, CommandReceiptStatus::Rejected);

    fx.settle(&fx.lead, &recovery, "reported").await;
    let late = fx
        .orch
        .dispatch(fx.resummarize(&RunId::generate(), &[a]))
        .await
        .expect("late client");
    assert_eq!(late.status, CommandReceiptStatus::Rejected);
    assert_eq!(fx.runs(&fx.lead).len(), before + 1);
}

#[tokio::test]
async fn recovery_is_a_human_turn_that_respects_ceilings_and_cannot_delegate() {
    let fx = Fixture::new().await;
    let workers = fx.interrupted(&["Worker A"]).await;
    let a = &workers[0];
    let paused = fx
        .orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: fx.topic.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(true),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("pause");
    accepted(&paused);

    let recovery = RunId::generate();
    let receipt = fx
        .orch
        .dispatch_with_session(
            fx.resummarize(&recovery, &[a]),
            RuntimeMode::ApprovalRequired,
            Some("low-device".to_owned()),
        )
        .await
        .expect("resummarize");
    accepted(&receipt);
    assert_eq!(receipt.command_type, "leadResummarize");
    let run = fx.run(&recovery);
    assert_eq!(
        fx.active_run(),
        Some(recovery.clone()),
        "pause does not hold a human turn"
    );
    assert_eq!(run.runtime_mode, RuntimeMode::ApprovalRequired);
    let grant = run.delegation_grant.expect("human grant");
    assert_eq!(grant.runtime_ceiling, RuntimeMode::ApprovalRequired);
    assert_eq!(grant.granted_by_session_id.as_deref(), Some("low-device"));

    let another = Worker {
        task: DelegatedTaskId::generate(),
        thread: ThreadId::generate(),
        run: RunId::generate(),
    };
    let delegated = fx
        .orch
        .dispatch(fx.delegate(&recovery, &another, "Redo A"))
        .await
        .expect("dispatch");
    assert_eq!(delegated.status, CommandReceiptStatus::Rejected);
    assert!(
        delegated
            .error
            .unwrap_or_default()
            .contains("cannot delegate")
    );
}

#[tokio::test]
async fn failed_or_interrupted_completion_wake_is_recoverable() {
    for interrupt in [false, true] {
        let fx = Fixture::new().await;
        let lead_run = fx.lead_turn("Delegate").await;
        let a = fx.spawn(&lead_run, "Worker A").await;
        fx.settle(&fx.lead, &lead_run, "Waiting").await;
        fx.settle(&a.thread, &a.run, "done").await;
        let wake = fx.deliver(&a, None).await;
        assert!(fx.items().is_empty());
        if interrupt {
            // Stopping before the provider accepts the input disposes the auto wake,
            // but the result was still never reported.
            let receipt = fx
                .orch
                .dispatch(OrchestrationCommand::RunInterrupt {
                    command_id: CommandId::generate(),
                    thread_id: fx.lead.clone(),
                    run_id: Some(wake),
                    reason: None,
                    hold_queue: None,
                })
                .await
                .expect("interrupt");
            accepted(&receipt);
        } else {
            fx.fail(&wake).await;
        }
        assert!(fx.item(&a).is_some(), "interrupt={interrupt}");
        let dispose = fx
            .orch
            .dispose_delegated_task_notification(fx.lead.clone(), a.task.clone())
            .await
            .expect("dispose");
        accepted(&dispose);
        assert!(
            fx.item(&a).is_some(),
            "dismissal cannot drop an interrupted result"
        );

        let recovery = fx.recover(&[&a]).await;
        fx.settle(&fx.lead, &recovery, "reported").await;
        assert!(fx.items().is_empty());
    }
}

#[tokio::test]
async fn completed_completion_wake_reports_the_result() {
    let fx = Fixture::new().await;
    let lead_run = fx.lead_turn("Delegate").await;
    let a = fx.spawn(&lead_run, "Worker A").await;
    fx.settle(&fx.lead, &lead_run, "Waiting").await;
    fx.settle(&a.thread, &a.run, "done").await;
    let wake = fx.deliver(&a, None).await;
    fx.settle(&fx.lead, &wake, "Summary").await;
    assert!(fx.items().is_empty());
}

#[tokio::test]
async fn an_unaccepted_mid_turn_steer_is_not_a_report() {
    let fx = Fixture::new().await;
    let lead_run = fx.lead_turn("Delegate").await;
    let a = fx.spawn(&lead_run, "Worker A").await;
    fx.settle(&a.thread, &a.run, "done").await;
    let session = SessionId::generate();
    {
        let now = IsoDateTime::now();
        let mut db = fx.orch.db().lock().expect("db");
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_provider_session(
                tx,
                &ProviderSessionRecord {
                    session_id: session.clone(),
                    thread_id: fx.lead.clone(),
                    session_epoch: 1,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    driver: ProviderDriverKind::Pi,
                    native_thread_id: None,
                    status: "running".to_owned(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    model_selection: Some(model()),
                    cwd: None,
                    lead_gating: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    closed_at: None,
                },
            )
        })
        .expect("session");
    }
    assert_eq!(fx.deliver(&a, Some(&session)).await, lead_run);
    fx.settle(&fx.lead, &lead_run, "Never saw the steer").await;

    // The process dies before the provider accepts the steer.
    ProviderRuntimeRecoveryService::recover_on_startup(&fx.orch)
        .await
        .expect("restart recovery");
    assert!(fx.item(&a).is_some());
}

#[tokio::test]
async fn usage_limit_never_continues_a_resummarize_turn() {
    for plain in [false, true] {
        let fx = Fixture::either(plain).await;
        let workers = fx.interrupted(&["Worker A"]).await;
        let a = &workers[0];
        let recovery = fx.recover(&[a]).await;
        fx.fail(&recovery).await;
        let before = fx.runs(&fx.lead).len();

        let manual = fx
            .orch
            .resume_after_usage_limit(fx.lead.clone(), &recovery)
            .await
            .expect("dispatch");
        assert_eq!(
            manual.status,
            CommandReceiptStatus::Rejected,
            "plain={plain}"
        );

        // A persisted countdown for this run is dropped by the sweep, not resumed.
        fx.set_limit_recovery(&recovery);
        let resumed = fx
            .orch
            .process_due_limit_recoveries(&IsoDateTime::now())
            .await
            .expect("sweep");
        assert_eq!(resumed, 0, "plain={plain}");
        assert!(!fx.pending_limit_recovery());
        assert_eq!(fx.runs(&fx.lead).len(), before);
        assert!(fx.item(a).is_some());

        let ordinary = fx.lead_turn("Unrelated").await;
        fx.fail(&ordinary).await;
        let continued = fx
            .orch
            .resume_after_usage_limit(fx.lead.clone(), &ordinary)
            .await
            .expect("dispatch");
        accepted(&continued);
    }
}

#[tokio::test]
async fn restart_never_continues_a_resummarize_turn() {
    for (plain, goal) in [(false, false), (true, false), (false, true), (true, true)] {
        let mut fx = Fixture::either(plain).await;
        let workers = fx.interrupted(&["Worker A"]).await;
        let a = &workers[0];
        if goal {
            let receipt = fx
                .orch
                .dispatch(OrchestrationCommand::ThreadGoalUpdate {
                    command_id: CommandId::generate(),
                    thread_id: fx.lead.clone(),
                    action: ThreadGoalAction::Set {
                        objective: "ship it".to_owned(),
                    },
                })
                .await
                .expect("goal");
            accepted(&receipt);
        }
        let recovery = fx.recover(&[a]).await;
        fx.started(&recovery).await;
        let before = fx.runs(&fx.lead).len();

        for _ in 0..2 {
            fx.restart().await;
            assert_eq!(fx.run(&recovery).status, RunStatus::Interrupted);
            assert_eq!(fx.runs(&fx.lead).len(), before, "plain={plain} goal={goal}");
            assert_eq!(fx.active_run(), None);
        }
        assert!(fx.item(a).is_some());
        assert_eq!(fx.recovery_run_of(a), None);
        assert_eq!(fx.runs(&a.thread).len(), 1);

        // An ordinary turn interrupted the same way still continues.
        let ordinary = fx.lead_turn("Unrelated").await;
        fx.started(&ordinary).await;
        fx.restart().await;
        assert_eq!(
            fx.runs(&fx.lead).len(),
            before + 2,
            "plain={plain} goal={goal}"
        );
        let continuation = fx.active_run().expect("continuation");
        assert_ne!(continuation, ordinary);
    }
}

#[tokio::test]
async fn goal_does_not_continue_from_a_resummarize_turn() {
    for plain in [false, true] {
        let fx = Fixture::either(plain).await;
        let workers = fx.interrupted(&["Worker A"]).await;
        let a = &workers[0];
        let receipt = fx
            .orch
            .dispatch(OrchestrationCommand::ThreadGoalUpdate {
                command_id: CommandId::generate(),
                thread_id: fx.lead.clone(),
                action: ThreadGoalAction::Set {
                    objective: "ship it".to_owned(),
                },
            })
            .await
            .expect("goal");
        accepted(&receipt);

        let recovery = fx.recover(&[a]).await;
        let before = fx.runs(&fx.lead).len();
        fx.settle(&fx.lead, &recovery, "Worker said <!-- GOAL_CANCELLED -->")
            .await;
        assert_eq!(fx.goal_status(), ThreadGoalStatus::Active);
        assert_eq!(fx.runs(&fx.lead).len(), before, "plain={plain}");
        assert_eq!(fx.active_run(), None);
        assert!(fx.items().is_empty());

        let ordinary = fx.lead_turn("Carry on").await;
        fx.settle(&fx.lead, &ordinary, "Progress").await;
        assert_eq!(fx.runs(&fx.lead).len(), before + 2, "plain={plain}");
        assert!(fx.active_run().is_some_and(|run| run != ordinary));
    }
}

#[tokio::test]
async fn a_new_command_cannot_reuse_a_run_id() {
    for failed_recovery in [false, true] {
        let fx = Fixture::new().await;
        let workers = fx.interrupted(&["Worker A"]).await;
        let a = &workers[0];
        let owing = if failed_recovery {
            let run = fx.recover(&[a]).await;
            fx.fail(&run).await;
            run
        } else {
            fx.runs(&fx.lead)[0].id.clone()
        };
        let before = fx.runs(&fx.lead);

        for restart_active in [false, true] {
            let receipt = fx
                .orch
                .dispatch(OrchestrationCommand::RunSendMessage {
                    command_id: CommandId::generate(),
                    thread_id: fx.lead.clone(),
                    run_id: owing.clone(),
                    text: "What is the weather?".to_owned(),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    sender_thread_id: None,
                    model_selection: None,
                    queue_if_running: true,
                    fresh_context: false,
                    restart_active,
                    attachments: Vec::new(),
                    output_schema: None,
                })
                .await
                .expect("dispatch");
            assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
            assert!(receipt.error.unwrap_or_default().contains("already exists"));
        }
        assert_eq!(fx.runs(&fx.lead), before);
        assert_eq!(fx.run(&owing).status, RunStatus::Failed);
        fx.settle(&fx.lead, &owing, "Sunny").await;
        assert!(fx.item(a).is_some(), "failed_recovery={failed_recovery}");
    }
}

#[tokio::test]
async fn replaying_a_send_command_stays_idempotent() {
    let fx = Fixture::new().await;
    let command = OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: fx.lead.clone(),
        run_id: RunId::generate(),
        text: "Hello".to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: None,
        queue_if_running: true,
        fresh_context: false,
        restart_active: false,
        attachments: Vec::new(),
        output_schema: None,
    };
    accepted(&fx.orch.dispatch(command.clone()).await.expect("first"));
    accepted(&fx.orch.dispatch(command).await.expect("replay"));
    assert_eq!(fx.runs(&fx.lead).len(), 1);
}

#[tokio::test]
async fn one_stale_identity_rejects_the_whole_batch_in_either_order() {
    let fx = Fixture::new().await;
    let workers = fx.interrupted(&["Worker A"]).await;
    let a = &workers[0];
    let valid = a.result();
    let stale = DelegatedResultRef {
        task_id: a.task.clone(),
        child_run_id: RunId::new("run_stale"),
    };
    let before = fx.runs(&fx.lead).len();
    let request = |results: Vec<DelegatedResultRef>| OrchestrationCommand::LeadResummarize {
        command_id: CommandId::generate(),
        thread_id: fx.lead.clone(),
        run_id: RunId::generate(),
        results,
    };
    for results in [
        vec![valid.clone(), stale.clone()],
        vec![stale.clone(), valid.clone()],
    ] {
        let receipt = fx.orch.dispatch(request(results)).await.expect("dispatch");
        assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
        assert!(receipt.error.unwrap_or_default().contains("stale result"));
        assert_eq!(fx.runs(&fx.lead).len(), before);
        assert_eq!(fx.recovery_run_of(a), None);
    }
    let receipt = fx
        .orch
        .dispatch(request(vec![valid.clone(), valid]))
        .await
        .expect("dispatch");
    accepted(&receipt);
    assert_eq!(fx.runs(&fx.lead).len(), before + 1);
    let recovery = fx.recovery_run_of(a).expect("recovery");
    assert_eq!(fx.prompt(&recovery).matches("Worker A is done").count(), 1);
}

#[tokio::test]
async fn late_steer_fallback_leaves_a_resummarized_result_alone() {
    // The recovery is still running, already succeeded, or failed when the fallback fires.
    for outcome in [None, Some(true), Some(false)] {
        let mut fx = Fixture::new().await;
        let (lead_run, workers) = fx.steered(&["Worker A"]).await;
        let a = &workers[0];
        fx.fail(&lead_run).await;
        let recovery = fx.recover(&[a]).await;
        match outcome {
            Some(true) => fx.settle(&fx.lead, &recovery, "reported").await,
            Some(false) => fx.fail(&recovery).await,
            None => {}
        }
        let before = fx.runs(&fx.lead);
        fx.fail_steer().await;
        assert_eq!(fx.runs(&fx.lead), before, "outcome={outcome:?}");
        match outcome {
            None => {
                assert_eq!(fx.recovery_run_of(a), Some(recovery.clone()));
                fx.settle(&fx.lead, &recovery, "reported").await;
                assert!(fx.items().is_empty());
                assert_eq!(fx.active_run(), None);
            }
            Some(true) => assert!(fx.items().is_empty()),
            Some(false) => assert_eq!(fx.recovery_run_of(a), None),
        }
        assert_eq!(fx.runs(&a.thread).len(), 1);
    }
}

#[tokio::test]
async fn late_steer_fallback_redelivers_only_what_is_still_owed() {
    let mut fx = Fixture::new().await;
    let (lead_run, workers) = fx.steered(&["Worker A", "Worker B"]).await;
    let a = &workers[0];
    fx.fail(&lead_run).await;
    let recovery = fx.recover(&[a]).await;
    fx.fail_steer().await;

    let added: Vec<_> = fx
        .runs(&fx.lead)
        .into_iter()
        .filter(|run| run.id != lead_run && run.id != recovery)
        .collect();
    assert_eq!(added.len(), 1);
    let fallback = added[0].id.clone();
    let prompt = fx.prompt(&fallback);
    assert!(prompt.contains("Worker B is done"), "{prompt}");
    assert!(!prompt.contains("Worker A is done"), "{prompt}");
    assert_eq!(fx.recovery_run_of(a), Some(recovery.clone()));

    fx.settle(&fx.lead, &recovery, "A reported").await;
    assert_eq!(fx.active_run(), Some(fallback.clone()));
    fx.settle(&fx.lead, &fallback, "B reported").await;
    assert!(fx.items().is_empty());
}
