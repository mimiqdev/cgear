use cgear_contracts::{
    Actor, CommandId, CreationSource, EnvironmentId, HandoffId, HandoffTransferPayload,
    InteractionMode, IsoDateTime, LinkOrigin, ModelSelection, OrchestrationCommand, PeerLinkId,
    ProjectId, ProviderInstanceId, RuntimeMode, ThreadHandoffMode, ThreadHandoffRecord,
    ThreadHandoffStatus, ThreadId,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig};

fn make_orchestrator(name: &str, host_max_runtime_mode: RuntimeMode) -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode,
            display_name: name.to_owned(),
            event_retention: 2_000,
        },
    )
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi-mock"),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

async fn create_project(orch: &Orchestrator, id: &str, root: &str) -> ProjectId {
    let project_id = ProjectId::new(id);
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: id.to_owned(),
        workspace_root: root.to_owned(),
        default_model_selection: Some(model_selection()),
    })
    .await
    .expect("create project");
    project_id
}

async fn create_thread(
    orch: &Orchestrator,
    project_id: &ProjectId,
    thread_id: &str,
    runtime_mode: RuntimeMode,
    link_origin: Option<LinkOrigin>,
) -> ThreadId {
    let tid = ThreadId::new(thread_id);
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: tid.clone(),
        project_id: project_id.clone(),
        title: thread_id.to_owned(),
        model_selection: model_selection(),
        runtime_mode,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: None,
        link_origin,
    })
    .await
    .expect("create thread");
    tid
}

fn active_handoff_record(
    handoff_id: &str,
    thread_id: &ThreadId,
    source_env: &EnvironmentId,
    target_env: &EnvironmentId,
    status: ThreadHandoffStatus,
) -> ThreadHandoffRecord {
    let now = IsoDateTime::now();
    ThreadHandoffRecord {
        id: HandoffId::new(handoff_id),
        thread_id: thread_id.clone(),
        mode: ThreadHandoffMode::ConversationOnly,
        status,
        source_environment_id: source_env.clone(),
        target_environment_id: target_env.clone(),
        target_project_id: None,
        summary: None,
        error: None,
        created_at: now.clone(),
        updated_at: now,
    }
}

#[tokio::test]
async fn offer_handoff_rejects_fenced_thread_and_preserves_state() {
    let source = make_orchestrator("host-a", RuntimeMode::FullAccess);
    let project = create_project(&source, "proj_a", "/repo/a").await;
    let fenced_origin = LinkOrigin {
        source_environment_id: EnvironmentId::new("env_remote"),
        link_id: PeerLinkId::new("session:s1"),
        fenced: true,
    };
    let fenced_tid = create_thread(
        &source,
        &project,
        "thr_fenced",
        RuntimeMode::AutoAcceptEdits,
        Some(fenced_origin),
    )
    .await;

    let err = source
        .offer_handoff(
            &fenced_tid,
            ThreadHandoffMode::ConversationOnly,
            EnvironmentId::new("env_b"),
            Some(ProjectId::new("proj_b")),
            None,
        )
        .await
        .expect_err("fenced thread must not hand off onward");
    assert!(
        err.to_string().contains("limited link"),
        "unexpected error: {err}"
    );
    assert!(
        source
            .get_thread_shell(&fenced_tid)
            .unwrap()
            .unwrap()
            .handoff
            .is_none(),
        "refused handoff must leave thread handoff state untouched"
    );

    let unfenced_origin = LinkOrigin {
        source_environment_id: EnvironmentId::new("env_remote"),
        link_id: PeerLinkId::new("session:s2"),
        fenced: false,
    };
    let unfenced_tid = create_thread(
        &source,
        &project,
        "thr_unfenced",
        RuntimeMode::FullAccess,
        Some(unfenced_origin),
    )
    .await;
    let offered = source
        .offer_handoff(
            &unfenced_tid,
            ThreadHandoffMode::ConversationOnly,
            EnvironmentId::new("env_b"),
            Some(ProjectId::new("proj_b")),
            None,
        )
        .await
        .expect("unfenced thread may hand off");
    assert_eq!(offered.status, ThreadHandoffStatus::Offered);
}

#[tokio::test]
async fn adopt_handoff_with_authority_derives_fence_and_blocks_spoofing() {
    let source = make_orchestrator("host-a", RuntimeMode::FullAccess);
    let target = make_orchestrator("host-b", RuntimeMode::FullAccess);
    let src_env = source
        .get_or_init_environment_meta()
        .unwrap()
        .environment_id;
    let dst_env = target
        .get_or_init_environment_meta()
        .unwrap()
        .environment_id;
    let src_project = create_project(&source, "proj_src", "/repo/src").await;
    let dst_project = create_project(&target, "proj_dst", "/repo/dst").await;

    // 1. Spoofed unfenced payload origin is replaced by trusted caller origin and fenced by ceiling.
    let tid1 = create_thread(
        &source,
        &src_project,
        "thr_spoof",
        RuntimeMode::FullAccess,
        None,
    )
    .await;
    let mut shell1 = source.get_thread_shell(&tid1).unwrap().unwrap();
    shell1.link_origin = Some(LinkOrigin {
        source_environment_id: EnvironmentId::new("env_spoofed"),
        link_id: PeerLinkId::new("peer_spoofed"),
        fenced: false,
    });
    shell1.handoff = Some(active_handoff_record(
        "handoff_1",
        &tid1,
        &src_env,
        &dst_env,
        ThreadHandoffStatus::Offered,
    ));
    let payload1 = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_1"),
        thread: shell1,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(dst_project.clone()),
    };
    let caller_origin = LinkOrigin {
        source_environment_id: src_env.clone(),
        link_id: PeerLinkId::new("session:caller_a"),
        fenced: false,
    };
    let adopted1 = target
        .adopt_handoff_with_authority(
            payload1,
            None,
            RuntimeMode::AutoAcceptEdits,
            Some(caller_origin.clone()),
        )
        .await
        .expect("adopt with limited caller ceiling");
    assert_eq!(adopted1.runtime_mode, RuntimeMode::ApprovalRequired);
    assert_eq!(
        adopted1.link_origin,
        Some(LinkOrigin {
            source_environment_id: src_env.clone(),
            link_id: PeerLinkId::new("session:caller_a"),
            fenced: true,
        })
    );

    // 2. Payload carrying fenced=true stays fenced even when caller ceiling is FullAccess.
    let tid2 = create_thread(
        &source,
        &src_project,
        "thr_payload_fenced",
        RuntimeMode::FullAccess,
        Some(LinkOrigin {
            source_environment_id: src_env.clone(),
            link_id: PeerLinkId::new("session:upstream"),
            fenced: true,
        }),
    )
    .await;
    let mut shell2 = source.get_thread_shell(&tid2).unwrap().unwrap();
    shell2.handoff = Some(active_handoff_record(
        "handoff_2",
        &tid2,
        &src_env,
        &dst_env,
        ThreadHandoffStatus::Offered,
    ));
    let payload2 = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_2"),
        thread: shell2,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(dst_project.clone()),
    };
    let adopted2 = target
        .adopt_handoff_with_authority(payload2, None, RuntimeMode::FullAccess, Some(caller_origin))
        .await
        .expect("adopt payload with fenced origin");
    assert_eq!(adopted2.link_origin.as_ref().map(|o| o.fenced), Some(true));

    // 3. Without caller_link_origin, a limited caller_max_mode synthesizes a fenced origin.
    let tid3 = create_thread(
        &source,
        &src_project,
        "thr_synth",
        RuntimeMode::FullAccess,
        None,
    )
    .await;
    let mut shell3 = source.get_thread_shell(&tid3).unwrap().unwrap();
    shell3.handoff = Some(active_handoff_record(
        "handoff_3",
        &tid3,
        &src_env,
        &dst_env,
        ThreadHandoffStatus::Offered,
    ));
    let payload3 = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_3"),
        thread: shell3,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(dst_project),
    };
    let adopted3 = target
        .adopt_handoff_with_authority(payload3, None, RuntimeMode::Auto, None)
        .await
        .expect("adopt synthesizes fenced origin");
    assert_eq!(
        adopted3.link_origin,
        Some(LinkOrigin {
            source_environment_id: src_env.clone(),
            link_id: PeerLinkId::new("handoff:handoff_3"),
            fenced: true,
        })
    );

    // 4. Host ceiling below FullAccess also forces fenced=true even if caller ceiling is FullAccess.
    let capped_target = make_orchestrator("host-capped", RuntimeMode::AutoAcceptEdits);
    let capped_env = capped_target
        .get_or_init_environment_meta()
        .unwrap()
        .environment_id;
    let capped_project = create_project(&capped_target, "proj_capped", "/repo/capped").await;
    let tid4 = create_thread(
        &source,
        &src_project,
        "thr_host_cap",
        RuntimeMode::FullAccess,
        None,
    )
    .await;
    let mut shell4 = source.get_thread_shell(&tid4).unwrap().unwrap();
    shell4.handoff = Some(active_handoff_record(
        "handoff_4",
        &tid4,
        &src_env,
        &capped_env,
        ThreadHandoffStatus::Offered,
    ));
    let payload4 = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_4"),
        thread: shell4,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(capped_project),
    };
    let adopted4 = capped_target
        .adopt_handoff_with_authority(payload4, None, RuntimeMode::FullAccess, None)
        .await
        .expect("adopt on capped host");
    assert_eq!(adopted4.link_origin.as_ref().map(|o| o.fenced), Some(true));
}

#[tokio::test]
async fn adopt_handoff_with_authority_protects_target_env_and_existing_threads() {
    let source = make_orchestrator("host-a", RuntimeMode::FullAccess);
    let target = make_orchestrator("host-b", RuntimeMode::FullAccess);
    let src_env = source
        .get_or_init_environment_meta()
        .unwrap()
        .environment_id;
    let dst_env = target
        .get_or_init_environment_meta()
        .unwrap()
        .environment_id;
    let other_env = EnvironmentId::new("env_other");
    let src_project = create_project(&source, "proj_src", "/repo/src").await;
    let dst_project = create_project(&target, "proj_dst", "/repo/dst").await;

    // 1. Misdirected active handoff targeting a different environment is rejected.
    let tid = create_thread(
        &source,
        &src_project,
        "thr_target",
        RuntimeMode::FullAccess,
        None,
    )
    .await;
    let mut wrong_shell = source.get_thread_shell(&tid).unwrap().unwrap();
    wrong_shell.handoff = Some(active_handoff_record(
        "handoff_wrong_env",
        &tid,
        &src_env,
        &other_env,
        ThreadHandoffStatus::Released,
    ));
    let wrong_payload = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_wrong_env"),
        thread: wrong_shell,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(dst_project.clone()),
    };
    let err = target
        .adopt_handoff_with_authority(wrong_payload, None, RuntimeMode::FullAccess, None)
        .await
        .expect_err("target environment mismatch must fail");
    assert!(
        err.to_string().contains("targets environment"),
        "got: {err}"
    );

    // 2. Fenced caller cannot overwrite an existing local thread that was never handed off.
    let local_tid = create_thread(
        &target,
        &dst_project,
        "thr_local",
        RuntimeMode::FullAccess,
        None,
    )
    .await;
    let mut hijack_shell = target.get_thread_shell(&local_tid).unwrap().unwrap();
    hijack_shell.handoff = Some(active_handoff_record(
        "handoff_hijack",
        &local_tid,
        &src_env,
        &dst_env,
        ThreadHandoffStatus::Released,
    ));
    let hijack_payload = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_hijack"),
        thread: hijack_shell,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(dst_project.clone()),
    };
    let fenced_src = LinkOrigin {
        source_environment_id: src_env.clone(),
        link_id: PeerLinkId::new("session:src"),
        fenced: true,
    };
    let err = target
        .adopt_handoff_with_authority(
            hijack_payload,
            None,
            RuntimeMode::AutoAcceptEdits,
            Some(fenced_src.clone()),
        )
        .await
        .expect_err("fenced caller must not overwrite local thread");
    assert!(err.to_string().contains("fenced link origin"), "got: {err}");

    // 3. Release local thread to dst_env -> fenced handback from other_env is rejected;
    //    fenced handback from dst_env narrows runtime_mode and stamps fenced origin.
    let released_tid = create_thread(
        &source,
        &src_project,
        "thr_hb",
        RuntimeMode::FullAccess,
        None,
    )
    .await;
    let offered = source
        .offer_handoff(
            &released_tid,
            ThreadHandoffMode::ConversationOnly,
            dst_env.clone(),
            Some(dst_project.clone()),
            None,
        )
        .await
        .unwrap();
    source.mark_handoff_released(&HandoffTransferPayload {
        handoff_id: offered.id.clone(),
        thread: source.get_thread_shell(&released_tid).unwrap().unwrap(),
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: Some(dst_project.clone()),
    }, None).await.unwrap();

    let mut bad_hb_shell = source.get_thread_shell(&released_tid).unwrap().unwrap();
    bad_hb_shell.handoff = Some(active_handoff_record(
        "handoff_hb_other",
        &released_tid,
        &other_env,
        &src_env,
        ThreadHandoffStatus::Released,
    ));
    let bad_hb = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_hb_other"),
        thread: bad_hb_shell,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: None,
    };
    let fenced_other = LinkOrigin {
        source_environment_id: other_env.clone(),
        link_id: PeerLinkId::new("session:other"),
        fenced: true,
    };
    let err = source
        .adopt_handoff_with_authority(bad_hb, None, RuntimeMode::Auto, Some(fenced_other.clone()))
        .await
        .expect_err("wrong peer must not hand back released thread");
    assert!(
        err.to_string().contains("does not match released target"),
        "got: {err}"
    );

    let mut hb_shell = source.get_thread_shell(&released_tid).unwrap().unwrap();
    hb_shell.handoff = Some(active_handoff_record(
        "handoff_hb_ok",
        &released_tid,
        &dst_env,
        &src_env,
        ThreadHandoffStatus::Released,
    ));
    let ok_hb = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_hb_ok"),
        thread: hb_shell,
        transcript_items: Vec::new(),
        portable_context: String::new(),
        workspace_bundle: None,
        target_project_id: None,
    };
    let fenced_dst = LinkOrigin {
        source_environment_id: dst_env.clone(),
        link_id: PeerLinkId::new("session:dst"),
        fenced: true,
    };
    let handed_back = source
        .adopt_handoff_with_authority(
            ok_hb.clone(),
            None,
            RuntimeMode::AutoAcceptEdits,
            Some(fenced_dst.clone()),
        )
        .await
        .expect("matching fenced handback succeeds with narrowed mode");
    assert_eq!(handed_back.runtime_mode, RuntimeMode::AutoAcceptEdits);
    assert_eq!(handed_back.link_origin, Some(fenced_dst.clone()));

    // 4. Replaying an already-adopted handoff from a different fenced origin is rejected.
    let err = source
        .validate_handoff_receive(&ok_hb, RuntimeMode::AutoAcceptEdits, Some(&fenced_other))
        .expect_err("cross-origin fenced replay must be rejected");
    assert!(err.to_string().contains("fenced link origin"), "got: {err}");

    // Same fenced origin replay is idempotent.
    let existing = source
        .validate_handoff_receive(&ok_hb, RuntimeMode::AutoAcceptEdits, Some(&fenced_dst))
        .expect("same-origin replay succeeds")
        .expect("returns existing adopted record");
    assert_eq!(existing.id, HandoffId::new("handoff_hb_ok"));

    // Full-access caller replaying an already-adopted fenced payload is also idempotent
    // (does not mutate or clear the fence).
    let mut full_replay = ok_hb.clone();
    full_replay.thread.link_origin = Some(fenced_dst.clone());
    let full_caller_origin = LinkOrigin {
        source_environment_id: dst_env.clone(),
        link_id: PeerLinkId::new("session:local_admin"),
        fenced: false,
    };
    let existing_full = source
        .validate_handoff_receive(
            &full_replay,
            RuntimeMode::FullAccess,
            Some(&full_caller_origin),
        )
        .expect("full-access idempotent replay succeeds")
        .expect("returns existing adopted record");
    assert_eq!(existing_full.id, HandoffId::new("handoff_hb_ok"));
    assert_eq!(
        source
            .get_thread_shell(&released_tid)
            .unwrap()
            .unwrap()
            .link_origin,
        Some(fenced_dst.clone())
    );
}
