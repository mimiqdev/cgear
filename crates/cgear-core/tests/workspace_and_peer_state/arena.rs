use super::*;
use cgear_contracts::{
    CandidateGroupStatus, CandidatePromotionPolicy, OrchestratorMode, TopicId, WorkspaceSnapshotRef,
};
use cgear_core::orchestrator::arena::{CandidateSpec, DelegateCandidates, PromotionActor};

fn request(policy: CandidatePromotionPolicy) -> DelegateCandidates {
    DelegateCandidates {
        project_id: None,
        from_snapshot: None,
        promotion_policy: policy,
        verify_command: Some("pwd; test -e pass || exit 17; printf '%09000d' 1".into()),
        candidates: (0..2)
            .map(|index| CandidateSpec {
                task: format!("try {index}"),
                title: format!("Option {index}"),
                role: Some("engineer".into()),
                model_selection: model_selection("pi-mock"),
            })
            .collect(),
    }
}

async fn create_arena(orch: &Orchestrator, topic: &TopicId) -> (ProjectId, ThreadId, RunId) {
    let lead = ThreadId::generate();
    let run = RunId::generate();
    orch.set_checkpoint_engine(Arc::new(MockCheckpointEngine::default()));
    let project_id = create_project(orch, "arena", "/repo/arena").await;
    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: topic.clone(),
        slug: "arena".into(),
        title: "Arena".into(),
        brief_md: String::new(),
        lead_thread_id: lead.clone(),
        provider_instance_id: ProviderInstanceId::new("pi-mock"),
        model_selection: model_selection("pi-mock"),
        lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
        strict_enforcement: false,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![cgear_contracts::TopicProjectLinkInput {
            project_id: project_id.clone(),
            is_primary: true,
            note: String::new(),
        }],
    })
    .await
    .unwrap();
    orch.set_session_active_check(|_| true);
    orch.dispatch_with_session(
        edit_file(lead.clone(), run.clone()),
        RuntimeMode::FullAccess,
        Some("arena-session".into()),
    )
    .await
    .unwrap();
    (project_id, lead, run)
}

fn set_mode(orch: &Orchestrator, mode: OrchestratorMode) {
    let db = orch.db().lock().unwrap();
    let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
    settings.orchestrator_mode = mode;
    cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
}

fn start_worker(orch: &Orchestrator) -> EffectWorker {
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(RecordingProvider::new("pi-mock", true)),
        "Mock Pi",
        true,
    );
    EffectWorker::start(orch.clone(), registry)
}

async fn wait_for_group_capture(orch: &Orchestrator, group: &cgear_contracts::CandidateGroup) {
    for entry in &group.entries {
        let run = orch
            .get_delegated_task(&entry.task_id)
            .unwrap()
            .unwrap()
            .child_run_id
            .unwrap();
        wait_for_layerfs_capture(orch, &entry.thread_id, &run).await;
    }
}

#[tokio::test]
async fn candidate_groups_capture_promote_and_reap() {
    let orch = make_orchestrator();
    let topic = TopicId::generate();
    let root = std::env::temp_dir().join(topic.as_str());
    std::fs::create_dir(&root).unwrap();
    let backend = RecordingChildForkBackend {
        arena_root: Some(root.clone()),
        ..Default::default()
    };
    orch.set_workspace_backend(Arc::new(backend.clone()));
    let (project_id, lead, run) = create_arena(&orch, &topic).await;
    let manual = CandidatePromotionPolicy::default();
    assert_eq!(manual, CandidatePromotionPolicy::Manual);
    assert!(
        orch.delegate_candidates(&lead, &run, request(manual))
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("v2")
    );
    assert!(
        orch.promote_candidate(
            "unknown",
            &DelegatedTaskId::generate(),
            PromotionActor::Human
        )
        .await
        .unwrap_err()
        .to_string()
        .contains("v2")
    );
    assert!(backend.prepare_calls.lock().unwrap().is_empty());
    set_mode(&orch, OrchestratorMode::V2);
    let mut invalid = request(manual);
    invalid.candidates.pop();
    assert!(
        orch.delegate_candidates(&lead, &run, invalid)
            .await
            .is_err()
    );
    let first = orch
        .delegate_candidates(&lead, &run, request(manual))
        .await
        .unwrap();
    assert_eq!(first.status, CandidateGroupStatus::Running);
    assert_eq!(first.base_layerfs_commit_id, "lfs-base-0");
    assert_eq!(first.entries.len(), 2);
    assert_ne!(first.entries[0].thread_id, first.entries[1].thread_id);
    assert!(
        orch.promote_candidate(
            &first.group_id,
            &first.entries[0].task_id,
            PromotionActor::Human
        )
        .await
        .is_err()
    );
    let mut next = request(CandidatePromotionPolicy::Lead);
    next.from_snapshot = Some(WorkspaceSnapshotRef {
        thread_id: first.entries[0].thread_id.clone(),
        checkpoint_id: None,
        layerfs_commit_id: Some(first.base_layerfs_commit_id.clone()),
    });
    // Extra candidates stay bound to an alias and a handoff target respectively.
    for title in ["Shared", "Transferred"] {
        next.candidates.push(CandidateSpec {
            title: title.into(),
            task: "Alternate".into(),
            role: None,
            model_selection: model_selection("pi-mock"),
        });
    }
    let second = orch.delegate_candidates(&lead, &run, next).await.unwrap();
    assert_eq!(second.base_layerfs_commit_id, first.base_layerfs_commit_id);
    assert_eq!(backend.child_fork_calls.lock().unwrap().len(), 5);
    for group in [&first, &second] {
        std::fs::write(
            root.join(group.entries[0].thread_id.as_str()).join("pass"),
            "",
        )
        .unwrap();
    }
    let worker = start_worker(&orch);
    for group in [&first, &second] {
        wait_for_group_capture(&orch, group).await;
    }
    let detail = orch.get_topic_detail(&topic).unwrap().unwrap();
    assert_eq!(detail.candidate_groups.len(), 2);
    assert_eq!(
        orch.get_thread_detail(&lead)
            .unwrap()
            .unwrap()
            .candidate_groups,
        detail.candidate_groups
    );
    for group in &detail.candidate_groups {
        assert_eq!(group.status, CandidateGroupStatus::Ready);
        let a = &group.entries[0];
        let b = &group.entries[1];
        assert_eq!(a.diff_stats.as_ref().unwrap().insertions, 4);
        let passed = a.verify_result.as_ref().unwrap();
        assert!(passed.passed);
        assert_eq!(passed.output.len(), 8192);
        assert!(passed.output.contains(a.thread_id.as_str()));
        assert_eq!(b.verify_result.as_ref().unwrap().exit_code, Some(17));
    }
    let winner = &first.entries[1].task_id;
    let id = &first.group_id;
    assert!(
        orch.promote_candidate(id, winner, PromotionActor::Lead(&lead))
            .await
            .unwrap_err()
            .to_string()
            .contains("Manual")
    );
    let promoted = orch
        .promote_candidate(id, winner, PromotionActor::Human)
        .await
        .unwrap();
    assert_eq!(
        promoted.workspace_snapshot,
        promoted.entries[1].workspace_snapshot
    );
    assert!(promoted.workspace_snapshot.is_some());
    assert!(promoted.entries[0].eliminated);
    assert_eq!(
        promoted,
        orch.promote_candidate(id, winner, PromotionActor::Human)
            .await
            .unwrap()
    );
    assert!(
        orch.promote_candidate(id, &first.entries[0].task_id, PromotionActor::Human)
            .await
            .is_err()
    );
    assert_eq!(
        *backend.removed_handles.lock().unwrap(),
        vec![format!("host:{}", first.entries[0].thread_id)]
    );
    let id = &second.group_id;
    assert!(
        orch.promote_candidate(id, &second.entries[1].task_id, PromotionActor::Lead(&lead))
            .await
            .unwrap_err()
            .to_string()
            .contains("verification")
    );
    let winner = &second.entries[0].task_id;
    assert!(
        orch.promote_candidate(id, winner, PromotionActor::Lead(&ThreadId::generate()))
            .await
            .is_err()
    );
    let shared = &second.entries[2].thread_id;
    let alias = ThreadId::generate();
    orch.dispatch(shared_thread(project_id.clone(), alias.clone()))
        .await
        .unwrap();
    let binding = orch
        .get_thread_shell(shared)
        .unwrap()
        .unwrap()
        .workspace
        .unwrap();
    ProjectionStore::update_thread_workspace(
        orch.db().lock().unwrap().connection(),
        &alias,
        &binding,
    )
    .unwrap();
    let target = ThreadId::generate();
    orch.dispatch(shared_thread(project_id, target.clone()))
        .await
        .unwrap();
    let moved = orch
        .handoff_worktree(&second.entries[3].thread_id, &target, None)
        .unwrap();
    orch.set_layerfs_terminal_check(|_| true);
    let promoted = orch
        .promote_candidate(id, winner, PromotionActor::Lead(&lead))
        .await
        .unwrap();
    assert_eq!(promoted.status, CandidateGroupStatus::Promoted);
    assert_eq!(backend.removed_handles.lock().unwrap().len(), 1);
    assert!(
        orch.get_thread_shell(&second.entries[1].thread_id)
            .unwrap()
            .unwrap()
            .workspace
            .is_some()
    );
    orch.set_layerfs_terminal_check(|_| false);
    orch.reap_eliminated_candidates(None).await.unwrap();
    assert_eq!(backend.removed_handles.lock().unwrap().len(), 2);
    let get_workspace = |id: &ThreadId| {
        orch.get_thread_shell(id)
            .unwrap()
            .unwrap()
            .workspace
            .unwrap()
    };
    assert_eq!(get_workspace(shared), get_workspace(&alias));
    assert_eq!(get_workspace(&target), moved);
    worker.shutdown().await;
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn capture_keeps_receipts_and_rechecks_authority_after_diff() {
    enum Change {
        Revoke,
        LowerCeiling,
        DisableDuringDiff,
        DisableBeforeCapture,
    }
    for change in [
        Change::Revoke,
        Change::LowerCeiling,
        Change::DisableDuringDiff,
        Change::DisableBeforeCapture,
    ] {
        let orch = make_orchestrator();
        let topic = TopicId::generate();
        let root = std::env::temp_dir().join(topic.as_str());
        std::fs::create_dir(&root).unwrap();
        let entered = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Semaphore::new(0));
        orch.set_workspace_backend(Arc::new(RecordingChildForkBackend {
            arena_root: Some(root.clone()),
            diff_pause: Some((entered.clone(), resume.clone())),
            ..Default::default()
        }));
        let (_, lead, run) = create_arena(&orch, &topic).await;
        set_mode(&orch, OrchestratorMode::V2);
        let mut req = request(CandidatePromotionPolicy::Lead);
        req.verify_command = Some("touch check-ran".into());
        let group = orch.delegate_candidates(&lead, &run, req).await.unwrap();
        if matches!(change, Change::DisableBeforeCapture) {
            set_mode(&orch, OrchestratorMode::V1);
        }
        let worker = start_worker(&orch);
        tokio::time::timeout(Duration::from_secs(5), entered.notified())
            .await
            .unwrap();
        match change {
            Change::Revoke => orch.set_session_active_check(|_| false),
            Change::LowerCeiling => {
                orch.db()
                    .lock()
                    .unwrap()
                    .connection()
                    .execute(
                        "UPDATE topics SET worker_runtime_ceiling='approval-required' WHERE id=?1",
                        [topic.as_str()],
                    )
                    .unwrap();
            }
            Change::DisableDuringDiff => set_mode(&orch, OrchestratorMode::V1),
            Change::DisableBeforeCapture => {}
        }
        resume.add_permits(1);
        wait_for_group_capture(&orch, &group).await;
        set_mode(&orch, OrchestratorMode::V2);
        let ready = orch
            .get_topic_detail(&topic)
            .unwrap()
            .unwrap()
            .candidate_groups
            .remove(0);
        assert_eq!(ready.status, CandidateGroupStatus::Ready);
        for entry in &ready.entries {
            assert!(
                !root
                    .join(entry.thread_id.as_str())
                    .join("check-ran")
                    .exists()
            );
            let result = entry.verify_result.as_ref().unwrap();
            assert!(!result.passed);
            assert_eq!(result.exit_code, None);
            assert_eq!(entry.diff_stats.as_ref().unwrap().files_changed, 2);
            assert!(
                entry
                    .workspace_snapshot
                    .as_ref()
                    .unwrap()
                    .layerfs_commit_id
                    .starts_with("snapshot-")
            );
        }
        let winner = &ready.entries[0].task_id;
        assert!(
            orch.promote_candidate(&ready.group_id, winner, PromotionActor::Lead(&lead))
                .await
                .is_err()
        );
        orch.promote_candidate(&ready.group_id, winner, PromotionActor::Human)
            .await
            .unwrap();
        worker.shutdown().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn verification_isolates_environment_and_redacts_persisted_output() {
    let orch = make_orchestrator();
    let topic = TopicId::generate();
    let root = std::env::temp_dir().join(topic.as_str());
    std::fs::create_dir(&root).unwrap();
    orch.set_workspace_backend(Arc::new(RecordingChildForkBackend {
        arena_root: Some(root.clone()),
        ..Default::default()
    }));
    let (_, lead, run) = create_arena(&orch, &topic).await;
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = OrchestratorMode::V2;
        let mut provider = cgear_contracts::ProviderSettingsEntry::new(ProviderDriverKind::Pi);
        provider
            .env
            .insert("EXAMPLE_API_KEY".into(), "opaque-value".into());
        provider.env.insert("DEBUG".into(), "1".into());
        settings.providers.insert("pi-mock".into(), provider);
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }
    let mut req = request(CandidatePromotionPolicy::Manual);
    req.verify_command = Some(r#"
        test -n "$PATH" && test -n "$CARGO_TARGET_DIR" || exit 1
        if env | grep -Eq '^(CGEAR_|OPENAI_API_KEY=|EXAMPLE_API_KEY=|CARGO_PKG_NAME=)'; then exit 2; fi
        echo 'ordinary output 1'
        echo 'Authorization: Bearer example-one' >&2
        echo 'OPENAI_API_KEY=example-two'
        echo 'opaque-value'
        sleep 30 &
    "#.into());
    let group = orch.delegate_candidates(&lead, &run, req).await.unwrap();
    let worker = start_worker(&orch);
    wait_for_group_capture(&orch, &group).await;
    let ready = orch
        .get_topic_detail(&topic)
        .unwrap()
        .unwrap()
        .candidate_groups
        .remove(0);
    for entry in &ready.entries {
        let result = entry.verify_result.as_ref().unwrap();
        assert!(result.passed);
        assert!(result.output.contains("ordinary output 1"));
        assert!(result.output.contains("[REDACTED]"));
        assert!(!result.output.contains("example-"));
        assert!(!result.output.contains("opaque-value"));
    }
    worker.shutdown().await;
    std::fs::remove_dir_all(root).unwrap();
}
