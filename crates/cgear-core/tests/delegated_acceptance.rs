//! Acceptance of delegated results stays separate from delivery: reading, claiming or
//! acknowledging a result never accepts it, and only the policy's acceptor can decide,
//! about the exact run and checkpoint revision its evidence was checked at.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, AttentionRequestKind, CheckpointRollbackSafety, CheckpointStatus, CommandId,
    CommandReceipt, CommandReceiptStatus, CreationSource, DelegatedAcceptancePolicy,
    DelegatedAcceptanceState, DelegatedAcceptor, DelegatedTaskId, DelegatedTaskRecord,
    DelegatedTaskWorkState, DelegatedWakePolicy, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderEvent, ProviderInstanceId, RunId, RuntimeMode,
    ThreadContextPolicy, ThreadId,
};
use cgear_core::acceptance::EvidenceLookup;
use cgear_core::{
    CheckpointEngine, Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore,
    ProviderRegistry,
};
use serde_json::{Value, json};

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("mock"),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

struct Fixture {
    orch: Orchestrator,
    parent_thread: ThreadId,
    parent_run: RunId,
}

impl Fixture {
    async fn new() -> Self {
        let orch = Orchestrator::new(
            Database::open_in_memory().expect("open db"),
            OrchestratorConfig {
                host_max_runtime_mode: RuntimeMode::FullAccess,
                display_name: "acceptance-test".to_owned(),
                ..Default::default()
            },
        );
        let project_id = ProjectId::generate();
        accepted(
            orch.dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title: "Acceptance".to_owned(),
                workspace_root: "/tmp/acceptance-workspace".to_owned(),
                default_model_selection: Some(model_selection()),
            })
            .await,
        );
        let parent_thread = ThreadId::generate();
        accepted(
            orch.dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: parent_thread.clone(),
                project_id: Some(project_id),
                title: "Lead".to_owned(),
                model_selection: model_selection(),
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
                link_origin: None,
                output_schema: None,
            })
            .await,
        );
        let parent_run = RunId::generate();
        accepted(
            orch.dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: parent_thread.clone(),
                run_id: parent_run.clone(),
                text: "delegate work".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: false,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            })
            .await,
        );
        Self { orch, parent_thread, parent_run }
    }

    async fn delegate(
        &self,
        acceptance: Option<DelegatedAcceptancePolicy>,
        target_thread_id: Option<ThreadId>,
        context_policy: Option<ThreadContextPolicy>,
        reviews_task_id: Option<DelegatedTaskId>,
    ) -> (CommandReceipt, DelegatedTaskId, ThreadId, RunId) {
        let task_id = DelegatedTaskId::generate();
        let child_thread = target_thread_id.clone().unwrap_or_else(ThreadId::generate);
        let child_run = RunId::generate();
        let receipt = self
            .orch
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: task_id.clone(),
                parent_thread_id: self.parent_thread.clone(),
                parent_run_id: self.parent_run.clone(),
                child_thread_id: child_thread.clone(),
                child_run_id: child_run.clone(),
                title: "Write report".to_owned(),
                task: "write report.md".to_owned(),
                role: None,
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: None,
                wake_policy: DelegatedWakePolicy::OnComplete,
                target_project_id: None,
                target_thread_id,
                context_policy,
                acceptance: acceptance.map(Box::new),
                reviews_task_id,
                preset: None,
            })
            .await
            .expect("dispatch delegate");
        (receipt, task_id, child_thread, child_run)
    }

    async fn submit(&self, thread: &ThreadId, run: &RunId, output: Value) -> CommandReceipt {
        self.orch
            .dispatch(OrchestrationCommand::RunSubmitOutput {
                command_id: CommandId::generate(),
                thread_id: thread.clone(),
                run_id: run.clone(),
                output,
            })
            .await
            .expect("dispatch submit")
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

    async fn decide(
        &self,
        task_id: &DelegatedTaskId,
        run: &RunId,
        revision: Option<&str>,
        state: DelegatedAcceptanceState,
        actor: DelegatedAcceptor,
        actor_thread_id: Option<ThreadId>,
    ) -> CommandReceipt {
        self.orch
            .dispatch(OrchestrationCommand::DelegatedTaskRecordAcceptance {
                command_id: CommandId::generate(),
                task_id: task_id.clone(),
                child_run_id: run.clone(),
                revision: revision.map(str::to_owned),
                state,
                actor,
                actor_thread_id,
                note: None,
            })
            .await
            .expect("dispatch decision")
    }

    async fn lead_decides(
        &self,
        task_id: &DelegatedTaskId,
        run: &RunId,
        revision: Option<&str>,
        state: DelegatedAcceptanceState,
    ) -> CommandReceipt {
        self.decide(task_id, run, revision, state, DelegatedAcceptor::Lead, Some(self.parent_thread.clone()))
            .await
    }

    fn task(&self, task_id: &DelegatedTaskId) -> DelegatedTaskRecord {
        self.orch.get_delegated_task(task_id).expect("query").expect("task exists")
    }
}

fn accepted(receipt: anyhow::Result<CommandReceipt>) {
    let receipt = receipt.expect("dispatch");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
}

fn rejected_with(receipt: &CommandReceipt, needle: &str) {
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    let error = receipt.error.as_deref().unwrap_or_default();
    assert!(error.contains(needle), "expected `{needle}` in `{error}`");
}

fn report_policy(acceptor: DelegatedAcceptor) -> DelegatedAcceptancePolicy {
    DelegatedAcceptancePolicy {
        result_schema: None,
        required_artifacts: vec!["docs/report.md".to_owned()],
        criteria: vec!["The report covers every endpoint".to_owned()],
        acceptor,
        ..Default::default()
    }
}

fn checked(revision: &str, paths: Vec<bool>) -> EvidenceLookup {
    EvidenceLookup::Checked { revision: revision.to_owned(), paths, commits: Vec::new() }
}

/// Checkpoint engine whose snapshots contain exactly `present` paths.
#[derive(Clone, Default)]
struct FakeCheckpoints {
    present: Arc<Mutex<HashSet<String>>>,
}

#[async_trait]
impl CheckpointEngine for FakeCheckpoints {
    async fn capture(
        &self,
        _root_path: &str,
        _thread_id: &ThreadId,
        run_id: &RunId,
    ) -> anyhow::Result<(String, String)> {
        Ok((format!("refs/test/{run_id}"), format!("tree_{run_id}")))
    }

    async fn check_rollback_safety(
        &self,
        _root_path: &str,
        _git_ref: &str,
    ) -> anyhow::Result<CheckpointRollbackSafety> {
        Ok(CheckpointRollbackSafety { safe: true, reason: None, dirty_files: Vec::new() })
    }

    async fn rollback(&self, _root_path: &str, _git_ref: &str) -> anyhow::Result<()> {
        Ok(())
    }

    async fn inspect_evidence(
        &self,
        _root_path: &str,
        _git_ref: &str,
        paths: &[String],
        commits: &[String],
    ) -> anyhow::Result<(Vec<bool>, Vec<bool>)> {
        let present = self.present.lock().unwrap();
        Ok((
            paths.iter().map(|p| present.contains(p)).collect(),
            commits.iter().map(|_| false).collect(),
        ))
    }
}

async fn wait_for_evidence(orch: &Orchestrator, task_id: &DelegatedTaskId) -> DelegatedTaskRecord {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let task = orch.get_delegated_task(task_id).unwrap().unwrap();
        if task.acceptance.as_ref().is_some_and(|a| a.evidence.is_some()) {
            return task;
        }
        assert!(tokio::time::Instant::now() < deadline, "evidence was never recorded");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn missing_artifact_keeps_result_unaccepted_after_read_and_ack() {
    let fx = Fixture::new().await;
    let (receipt, task_id, child, run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Lead)), None, None, None).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // The Worker claims success and cites the artifact, but never wrote it.
    let envelope = json!({ "evidence": {
        "artifacts": ["docs/report.md"],
        "checks": [{ "name": "lint", "command": "npm run lint", "exitCode": 0 }],
        "unverified": ["Rendering on mobile"]
    }});
    accepted(Ok(fx.submit(&child, &run, envelope).await));
    fx.settle(&child, &run, "All done. The report is written and verified.").await;

    let engine = FakeCheckpoints::default();
    let registry = ProviderRegistry::new();
    registry.set_checkpoint_engine(Arc::new(engine.clone()));
    let worker = EffectWorker::start(fx.orch.clone(), registry);
    let task = wait_for_evidence(&fx.orch, &task_id).await;
    worker.shutdown().await;

    let evidence = task.acceptance.as_ref().unwrap().evidence.as_ref().unwrap();
    assert_eq!(evidence.revision.as_deref(), Some(format!("tree_{run}").as_str()));
    assert_eq!(evidence.artifacts[0].present, Some(false));
    assert_eq!(evidence.unverified, vec!["Rendering on mobile".to_owned()]);
    assert_eq!(evidence.missing.len(), 1, "{:?}", evidence.missing);

    // A task_status read acknowledges delivery and finishes the lifecycle only.
    let read = fx
        .orch
        .mark_delegated_task_delivered_by(&task_id, Some(&fx.parent_run))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(read.work_state, DelegatedTaskWorkState::Completed);
    assert_eq!(read.acceptance.as_ref().unwrap().state, DelegatedAcceptanceState::Pending);
    assert!(read.acceptance.as_ref().unwrap().decision.is_none());

    let revision = format!("tree_{run}");
    let accept = fx
        .lead_decides(&task_id, &run, Some(&revision), DelegatedAcceptanceState::Accepted)
        .await;
    rejected_with(&accept, "Required artifact `docs/report.md` does not exist");

    let changes = fx
        .lead_decides(&task_id, &run, Some(&revision), DelegatedAcceptanceState::ChangesRequested)
        .await;
    assert_eq!(changes.status, CommandReceiptStatus::Accepted);
    let decided = fx.task(&task_id).acceptance.unwrap();
    assert_eq!(decided.state, DelegatedAcceptanceState::ChangesRequested);
    assert_eq!(decided.decision.unwrap().revision.as_deref(), Some(revision.as_str()));
}

#[tokio::test]
async fn present_artifact_accepts_only_at_the_checked_revision() {
    let fx = Fixture::new().await;
    let (_, task_id, child, run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Lead)), None, None, None).await;
    accepted(Ok(fx.submit(&child, &run, json!({ "evidence": { "artifacts": ["docs/report.md"] } })).await));
    fx.settle(&child, &run, "done").await;

    // Verification has not run yet.
    let early = fx.lead_decides(&task_id, &run, None, DelegatedAcceptanceState::Accepted).await;
    rejected_with(&early, "still being checked");

    fx.orch.record_delegated_evidence(&run, checked("tree_new", vec![true])).await.unwrap();
    // Evidence is recorded once per run; a later lookup cannot replace it.
    fx.orch.record_delegated_evidence(&run, checked("tree_other", vec![false])).await.unwrap();
    let evidence = fx.task(&task_id).acceptance.unwrap().evidence.unwrap();
    assert_eq!(evidence.revision.as_deref(), Some("tree_new"));
    assert!(evidence.missing.is_empty(), "{:?}", evidence.missing);

    let stale = fx
        .lead_decides(&task_id, &run, Some("tree_old"), DelegatedAcceptanceState::Accepted)
        .await;
    rejected_with(&stale, "Stale decision");
    let no_revision = fx.lead_decides(&task_id, &run, None, DelegatedAcceptanceState::Accepted).await;
    rejected_with(&no_revision, "tree_new");
    let other_run = fx
        .lead_decides(&task_id, &RunId::generate(), Some("tree_new"), DelegatedAcceptanceState::Accepted)
        .await;
    rejected_with(&other_run, "Stale decision");

    let ok = fx
        .lead_decides(&task_id, &run, Some("tree_new"), DelegatedAcceptanceState::Accepted)
        .await;
    assert_eq!(ok.status, CommandReceiptStatus::Accepted);
    let acc = fx.task(&task_id).acceptance.unwrap();
    assert_eq!(acc.state, DelegatedAcceptanceState::Accepted);
    assert_eq!(acc.decision.unwrap().actor, DelegatedAcceptor::Lead);

    // A follow-up on the same Worker is a new task with its own pending acceptance;
    // the old decision cannot be pointed at the new attempt.
    let (follow, follow_id, _, follow_run) = fx
        .delegate(Some(report_policy(DelegatedAcceptor::Lead)), Some(child.clone()), None, None)
        .await;
    assert_eq!(follow.status, CommandReceiptStatus::Accepted, "{:?}", follow.error);
    accepted(Ok(fx.submit(&child, &follow_run, json!({ "evidence": {} })).await));
    fx.settle(&child, &follow_run, "done again").await;
    fx.orch.record_delegated_evidence(&follow_run, checked("tree_follow", vec![true])).await.unwrap();
    let cross = fx
        .lead_decides(&follow_id, &run, Some("tree_new"), DelegatedAcceptanceState::Accepted)
        .await;
    rejected_with(&cross, "Stale decision");
    assert_eq!(fx.task(&follow_id).acceptance.unwrap().state, DelegatedAcceptanceState::Pending);
}

#[tokio::test]
async fn interrupted_verification_is_finished_by_the_retried_effect() {
    let fx = Fixture::new().await;
    let (_, task_id, child, run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Lead)), None, None, None).await;
    accepted(Ok(fx.submit(&child, &run, json!({ "evidence": {} })).await));
    fx.settle(&child, &run, "done").await;

    // The capture finished but the process stopped before recording evidence.
    {
        let mut db = fx.orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut cp = ProjectionStore::list_checkpoints(tx, &child)?
                .into_iter()
                .find(|cp| cp.run_id == run)
                .expect("pending checkpoint");
            cp.status = CheckpointStatus::Captured;
            cp.git_ref = format!("refs/test/{run}");
            cp.tree_sha = Some("tree_captured".to_owned());
            ProjectionStore::upsert_checkpoint(tx, &cp)
        })
        .unwrap();
    }
    assert!(fx.task(&task_id).acceptance.unwrap().evidence.is_none());

    let engine = FakeCheckpoints::default();
    engine.present.lock().unwrap().insert("docs/report.md".to_owned());
    let registry = ProviderRegistry::new();
    registry.set_checkpoint_engine(Arc::new(engine));
    let worker = EffectWorker::start(fx.orch.clone(), registry);
    let task = wait_for_evidence(&fx.orch, &task_id).await;
    worker.shutdown().await;

    let evidence = task.acceptance.unwrap().evidence.unwrap();
    assert_eq!(evidence.revision.as_deref(), Some("tree_captured"));
    assert!(evidence.missing.is_empty(), "{:?}", evidence.missing);
}

#[tokio::test]
async fn misleading_success_without_evidence_cannot_be_accepted() {
    let fx = Fixture::new().await;
    let policy = DelegatedAcceptancePolicy {
        result_schema: Some(json!({
            "type": "object",
            "required": ["endpoints"],
            "properties": { "endpoints": { "type": "integer" } }
        })),
        required_artifacts: Vec::new(),
        criteria: Vec::new(),
        acceptor: DelegatedAcceptor::Lead,
        ..Default::default()
    };
    let (_, task_id, child, run) = fx.delegate(Some(policy), None, None, None).await;

    // Shape is enforced at submission.
    let bad = fx.submit(&child, &run, json!({ "result": { "endpoints": "all" }, "evidence": {} })).await;
    rejected_with(&bad, "expected type");
    let no_evidence = fx.submit(&child, &run, json!({ "result": { "endpoints": 3 } })).await;
    rejected_with(&no_evidence, "evidence");
    let failing = json!({
        "result": { "endpoints": 3 },
        "evidence": { "checks": [{ "name": "tests", "exitCode": 1 }] }
    });
    accepted(Ok(fx.submit(&child, &run, failing).await));
    fx.settle(&child, &run, "Everything passes.").await;
    fx.orch.record_delegated_evidence(&run, checked("tree_a", Vec::new())).await.unwrap();

    let evidence = fx.task(&task_id).acceptance.unwrap().evidence.unwrap();
    assert_eq!(evidence.result, Some(json!({ "endpoints": 3 })));
    let accept = fx.lead_decides(&task_id, &run, Some("tree_a"), DelegatedAcceptanceState::Accepted).await;
    rejected_with(&accept, "Check `tests` failed with exit code 1");

    // A Worker that never submits leaves nothing to accept either.
    let (_, silent_id, silent_child, silent_run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Lead)), None, None, None).await;
    fx.settle(&silent_child, &silent_run, "Done, report written.").await;
    fx.orch
        .record_delegated_evidence(&silent_run, EvidenceLookup::Unavailable("no checkpoint".to_owned()))
        .await
        .unwrap();
    let missing = fx.task(&silent_id).acceptance.unwrap().evidence.unwrap().missing;
    assert!(missing.iter().any(|m| m.contains("did not submit evidence")), "{missing:?}");
    assert!(missing.iter().any(|m| m.contains("could not be checked: no checkpoint")), "{missing:?}");
}

#[tokio::test]
async fn only_the_policy_acceptor_can_decide() {
    let fx = Fixture::new().await;
    let (_, task_id, child, run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::User)), None, None, None).await;
    accepted(Ok(fx.submit(&child, &run, json!({ "evidence": {} })).await));
    fx.settle(&child, &run, "done").await;
    fx.orch.record_delegated_evidence(&run, checked("tree_u", vec![true])).await.unwrap();

    let lead = fx.lead_decides(&task_id, &run, Some("tree_u"), DelegatedAcceptanceState::Accepted).await;
    rejected_with(&lead, "Only the user");
    let reviewer = fx
        .decide(&task_id, &run, Some("tree_u"), DelegatedAcceptanceState::Accepted, DelegatedAcceptor::Reviewer, None)
        .await;
    rejected_with(&reviewer, "cannot record acceptance");
    let user = fx
        .decide(&task_id, &run, Some("tree_u"), DelegatedAcceptanceState::Accepted, DelegatedAcceptor::User, None)
        .await;
    assert_eq!(user.status, CommandReceiptStatus::Accepted, "{:?}", user.error);

    // A Lead decision must come from the task's own parent thread.
    let (_, lead_task, lead_child, lead_run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Lead)), None, None, None).await;
    fx.settle(&lead_child, &lead_run, "done").await;
    let impostor = fx
        .decide(&lead_task, &lead_run, None, DelegatedAcceptanceState::Blocked, DelegatedAcceptor::Lead, Some(ThreadId::generate()))
        .await;
    rejected_with(&impostor, "cannot record acceptance");
}

#[tokio::test]
async fn blind_reviewer_verdict_is_the_only_acceptance() {
    let fx = Fixture::new().await;
    let (_, task_id, child, run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Reviewer)), None, None, None).await;
    accepted(Ok(fx.submit(&child, &run, json!({ "evidence": { "artifacts": ["docs/report.md"] } })).await));
    fx.settle(&child, &run, "done").await;

    let too_early = fx.delegate(None, None, Some(ThreadContextPolicy::Blind), Some(task_id.clone())).await.0;
    rejected_with(&too_early, "not recorded yet");
    fx.orch.record_delegated_evidence(&run, checked("tree_r", vec![true])).await.unwrap();
    let not_blind = fx.delegate(None, None, None, Some(task_id.clone())).await.0;
    rejected_with(&not_blind, "contextPolicy blind");

    let (review, review_id, review_child, review_run) =
        fx.delegate(None, None, Some(ThreadContextPolicy::Blind), Some(task_id.clone())).await;
    assert_eq!(review.status, CommandReceiptStatus::Accepted, "{:?}", review.error);
    let review_task = fx.task(&review_id);
    let target = review_task.review_target.expect("review target");
    assert_eq!((target.child_run_id, target.revision.as_deref()), (run.clone(), Some("tree_r")));
    assert_eq!(fx.task(&task_id).acceptance.unwrap().reviewer_task_id, Some(review_id.clone()));

    let lead = fx.lead_decides(&task_id, &run, Some("tree_r"), DelegatedAcceptanceState::Accepted).await;
    rejected_with(&lead, "Only the assigned reviewer");

    let bad_verdict = fx.submit(&review_child, &review_run, json!({ "verdict": "looks fine" })).await;
    rejected_with(&bad_verdict, "enum");
    accepted(Ok(fx
        .submit(&review_child, &review_run, json!({ "verdict": "accepted", "note": "Report matches." }))
        .await));
    fx.settle(&review_child, &review_run, "reviewed").await;

    let acc = fx.task(&task_id).acceptance.unwrap();
    assert_eq!(acc.state, DelegatedAcceptanceState::Accepted);
    let decision = acc.decision.unwrap();
    assert_eq!(decision.actor, DelegatedAcceptor::Reviewer);
    assert_eq!(decision.revision.as_deref(), Some("tree_r"));
    assert_eq!(decision.note.as_deref(), Some("Report matches."));
}

#[tokio::test]
async fn delegation_without_policy_keeps_the_existing_flow() {
    let fx = Fixture::new().await;
    let (receipt, task_id, child, run) = fx.delegate(None, None, None, None).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let child_run = fx.orch.get_thread_detail(&child).unwrap().unwrap().runs.remove(0);
    assert!(child_run.output_schema.is_none());
    fx.settle(&child, &run, "done").await;
    fx.orch.record_delegated_evidence(&run, checked("tree_x", Vec::new())).await.unwrap();

    let read = fx
        .orch
        .mark_delegated_task_delivered_by(&task_id, Some(&fx.parent_run))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(read.work_state, DelegatedTaskWorkState::Completed);
    assert!(read.acceptance.is_none());
    let decision = fx.lead_decides(&task_id, &run, None, DelegatedAcceptanceState::Accepted).await;
    rejected_with(&decision, "no acceptance policy");

    let invalid = fx
        .delegate(
            Some(DelegatedAcceptancePolicy {
                required_artifacts: vec!["../outside.md".to_owned()],
                ..Default::default()
            }),
            None,
            None,
            None,
        )
        .await
        .0;
    rejected_with(&invalid, "workspace-relative");
}

fn pending_acceptance_items(fx: &Fixture) -> Vec<cgear_contracts::PendingAttentionItem> {
    let db = fx.orch.db().lock().unwrap();
    ProjectionStore::list_pending_attention(db.connection())
        .expect("list_pending_attention")
        .into_iter()
        .filter(|i| i.request_kind == AttentionRequestKind::AcceptanceDecision)
        .collect()
}

#[tokio::test]
async fn pending_user_acceptance_projects_into_attention_and_clears_on_decision() {
    let fx = Fixture::new().await;

    // 1. User-accepted task: quiet while running and while evidence is pending.
    let (_, task_id, child, run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::User)), None, None, None).await;
    assert!(pending_acceptance_items(&fx).is_empty(), "must not project while running");

    accepted(Ok(fx.submit(&child, &run, json!({ "evidence": { "artifacts": ["docs/report.md"] } })).await));
    fx.settle(&child, &run, "done").await;
    assert!(pending_acceptance_items(&fx).is_empty(), "must not project before evidence is recorded");

    // 2. Evidence recorded with missing artifact still projects, with can_accept = false.
    fx.orch.record_delegated_evidence(&run, checked("tree_missing", vec![false])).await.unwrap();
    let items = pending_acceptance_items(&fx);
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item.thread_id, child, "attention targets Worker thread for sidebar discoverability");
    let meta = item.acceptance_decision.as_ref().expect("acceptance_decision metadata");
    assert_eq!(meta.task_id, task_id);
    assert_eq!(meta.child_run_id, run);
    assert_eq!(meta.revision.as_deref(), Some("tree_missing"));
    assert!(!meta.can_accept);
    assert_eq!(meta.missing_count, 1);
    let first_request_id = item.request_id.clone();

    // 3. Lead-accepted, reviewer-accepted, and no-policy tasks stay quiet.
    let (_, _lead_task, lead_child, lead_run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Lead)), None, None, None).await;
    accepted(Ok(fx.submit(&lead_child, &lead_run, json!({ "evidence": {} })).await));
    fx.settle(&lead_child, &lead_run, "done").await;
    fx.orch.record_delegated_evidence(&lead_run, checked("tree_lead", vec![true])).await.unwrap();

    let (_, _rev_task, rev_child, rev_run) =
        fx.delegate(Some(report_policy(DelegatedAcceptor::Reviewer)), None, None, None).await;
    accepted(Ok(fx.submit(&rev_child, &rev_run, json!({ "evidence": {} })).await));
    fx.settle(&rev_child, &rev_run, "done").await;
    fx.orch.record_delegated_evidence(&rev_run, checked("tree_rev", vec![true])).await.unwrap();

    let (_, _plain_task, plain_child, plain_run) = fx.delegate(None, None, None, None).await;
    fx.settle(&plain_child, &plain_run, "done").await;
    assert_eq!(pending_acceptance_items(&fx).len(), 1, "only user-accepted task should project");

    // 4. Cold-start/reconnect shell snapshot includes the pending acceptance item.
    let snapshot = {
        let db = fx.orch.db().lock().unwrap();
        ProjectionStore::get_shell_snapshot(db.connection()).expect("shell snapshot")
    };
    assert_eq!(
        snapshot
            .pending_attention
            .iter()
            .filter(|i| i.request_kind == AttentionRequestKind::AcceptanceDecision)
            .count(),
        1
    );

    // 5. Resolving with changes_requested removes the item from projection.
    let req_changes = fx
        .decide(
            &task_id,
            &run,
            Some("tree_missing"),
            DelegatedAcceptanceState::ChangesRequested,
            DelegatedAcceptor::User,
            None,
        )
        .await;
    assert_eq!(req_changes.status, CommandReceiptStatus::Accepted, "{:?}", req_changes.error);
    assert!(pending_acceptance_items(&fx).is_empty(), "decision must clear attention");

    // 6. Follow-up attempt on the same Worker gets a distinct attention identity and can_accept = true.
    let (_, follow_id, _, follow_run) = fx
        .delegate(Some(report_policy(DelegatedAcceptor::User)), Some(child.clone()), None, None)
        .await;
    accepted(Ok(fx.submit(&child, &follow_run, json!({ "evidence": { "artifacts": ["docs/report.md"] } })).await));
    fx.settle(&child, &follow_run, "fixed").await;
    fx.orch.record_delegated_evidence(&follow_run, checked("tree_fixed", vec![true])).await.unwrap();
    let follow_items = pending_acceptance_items(&fx);
    assert_eq!(follow_items.len(), 1);
    let follow_item = &follow_items[0];
    assert_ne!(follow_item.request_id, first_request_id, "follow-up attempt must use a distinct identity");
    let follow_meta = follow_item.acceptance_decision.as_ref().unwrap();
    assert_eq!(follow_meta.task_id, follow_id);
    assert_eq!(follow_meta.child_run_id, follow_run);
    assert!(follow_meta.can_accept);
    assert_eq!(follow_meta.missing_count, 0);

    // 7. Archiving the Worker suppresses the attention item; unarchiving restores it.
    let archived = fx
        .orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: child.clone(),
        })
        .await
        .expect("archive");
    assert_eq!(archived.status, CommandReceiptStatus::Accepted, "{:?}", archived.error);
    assert!(pending_acceptance_items(&fx).is_empty(), "archived Worker must not project");
    let unarchived = fx
        .orch
        .dispatch(OrchestrationCommand::ThreadUnarchive {
            command_id: CommandId::generate(),
            thread_id: child,
        })
        .await
        .expect("unarchive");
    assert_eq!(unarchived.status, CommandReceiptStatus::Accepted, "{:?}", unarchived.error);
    assert_eq!(pending_acceptance_items(&fx).len(), 1);

    // 8. Accepting clears the attention item.
    let accept = fx
        .decide(
            &follow_id,
            &follow_run,
            Some("tree_fixed"),
            DelegatedAcceptanceState::Accepted,
            DelegatedAcceptor::User,
            None,
        )
        .await;
    assert_eq!(accept.status, CommandReceiptStatus::Accepted, "{:?}", accept.error);
    assert!(pending_acceptance_items(&fx).is_empty());
}
