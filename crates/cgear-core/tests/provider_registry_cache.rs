use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities, ProviderCapabilities,
    ProviderDriverKind, ProviderEvent, ProviderInstanceDescriptor, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderStatus, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RuntimePolicyEnforcement, ServerSettings,
    SessionId,
};
use cgear_core::effect_worker::{
    ProviderInstanceRebuilder, ProviderRefreshError, ProviderRegistry, RebuiltProviderInstance,
    RegisteredProvider,
};
use tokio::sync::{Barrier, Notify, mpsc::UnboundedSender};

struct StubAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    models: RwLock<Vec<ProviderModelInfo>>,
    list_models_calls: AtomicUsize,
    barrier: Option<Arc<Barrier>>,
    started: Option<Arc<Notify>>,
    release: Option<Arc<Notify>>,
}

impl StubAdapter {
    fn new(id: &str, driver: ProviderDriverKind, model_ids: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            instance_id: ProviderInstanceId::new(id),
            driver,
            models: RwLock::new(model_infos(model_ids)),
            list_models_calls: AtomicUsize::new(0),
            barrier: None,
            started: None,
            release: None,
        })
    }

    fn with_barrier(mut self: Arc<Self>, barrier: Arc<Barrier>) -> Arc<Self> {
        Arc::get_mut(&mut self).expect("unique arc").barrier = Some(barrier);
        self
    }

    fn with_gate(mut self: Arc<Self>, started: Arc<Notify>, release: Arc<Notify>) -> Arc<Self> {
        let inner = Arc::get_mut(&mut self).expect("unique arc");
        inner.started = Some(started);
        inner.release = Some(release);
        self
    }

    fn set_models(&self, model_ids: &[&str]) {
        *self.models.write().expect("models lock poisoned") = model_infos(model_ids);
    }

    fn calls(&self) -> usize {
        self.list_models_calls.load(Ordering::SeqCst)
    }
}

fn model_infos(model_ids: &[&str]) -> Vec<ProviderModelInfo> {
    model_ids
        .iter()
        .map(|id| ProviderModelInfo {
            id: (*id).to_owned(),
            label: Some((*id).to_owned()),
            description: None,
            options: Vec::new(),
            context_window: None,
            is_default: None,
        })
        .collect()
}

#[async_trait]
impl ProviderAdapter for StubAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        self.driver
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: false,
                supports_runtime_mode_switch_in_session: false,
                can_resume_after_restart: false,
            },
            turns: ProviderTurnCapabilities {
                supports_interrupt: false,
                supports_active_steering: false,
                steering_applied_ack: false,
                supports_queued_messages: false,
                emits_turn_started: false,
                emits_turn_completed: false,
            },
            streaming: ProviderStreamingCapabilities {
                streams_assistant_text: false,
                streams_reasoning: false,
                streams_tool_output: false,
            },
            tools: ProviderToolCapabilities {
                emits_tool_started: false,
                emits_tool_completed: false,
                supports_mcp_tools: false,
            },
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: false,
                supports_file_change_approval: false,
                supports_structured_questions: false,
            },
            runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
            lead_enforcement: Default::default(),
            emits_compaction_signal: false,
            supports_checkpoint_rewind: false,
            session_activity: false,
            structured_usage: false,
            rate_limits: false,
            subagent_events: false,
            native_fork_at_turn: false,
            source: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        self.list_models_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(started) = &self.started {
            started.notify_waiters();
        }
        if let Some(release) = &self.release {
            release.notified().await;
        }
        if let Some(barrier) = &self.barrier {
            barrier.wait().await;
        }
        Ok(self.models.read().expect("models lock poisoned").clone())
    }

    async fn open_session(&self, _input: ProviderOpenSessionInput,
        _events: UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        unimplemented!()
    }

    async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        unimplemented!()
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        unimplemented!()
    }

    async fn interrupt_turn(
        &self,
        _input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        unimplemented!()
    }

    async fn respond_to_request(
        &self,
        _input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        unimplemented!()
    }

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        unimplemented!()
    }
}

struct StubRebuilder {
    instance_id: ProviderInstanceId,
    next_adapter: RwLock<Option<Arc<dyn ProviderAdapter>>>,
    next_models: RwLock<Vec<ProviderModelInfo>>,
    fail: RwLock<bool>,
}

#[async_trait]
impl ProviderInstanceRebuilder for StubRebuilder {
    fn manages_instance(&self, instance_id: &ProviderInstanceId) -> bool {
        *instance_id == self.instance_id
    }

    async fn rebuild_instance(
        &self,
        current: &RegisteredProvider,
        _settings: &ServerSettings,
    ) -> Result<RebuiltProviderInstance, ProviderRefreshError> {
        if *self.fail.read().expect("fail lock poisoned") {
            return Err(ProviderRefreshError::ProbeFailed {
                instance_id: current.adapter.instance_id().clone(),
                reason: "probe boom".to_owned(),
            });
        }
        let adapter = self
            .next_adapter
            .read()
            .expect("adapter lock poisoned")
            .clone()
            .unwrap_or_else(|| current.adapter.clone());
        let models = self
            .next_models
            .read()
            .expect("models lock poisoned")
            .clone();
        Ok(RebuiltProviderInstance {
            display_name: current.display_name.clone(),
            enabled: current.enabled,
            descriptor: ProviderInstanceDescriptor {
                instance_id: adapter.instance_id().clone(),
                driver: adapter.driver(),
                display_name: current.display_name.clone(),
                enabled: current.enabled,
                status: ProviderStatus::Ready,
                capabilities: adapter.capabilities(),
                models,
            },
            adapter,
        })
    }
}

#[tokio::test]
async fn list_descriptors_caches_enabled_providers() {
    let registry = ProviderRegistry::new();
    let pi = StubAdapter::new("pi", ProviderDriverKind::Pi, &["model-a"]);
    let codex = StubAdapter::new("codex", ProviderDriverKind::Codex, &["model-b"]);
    registry.register(pi.clone(), "Pi", true);
    registry.register(codex.clone(), "Codex", true);

    let first = registry.list_descriptors().await;
    assert_eq!(first.len(), 2);
    assert_eq!(pi.calls(), 1);
    assert_eq!(codex.calls(), 1);

    pi.set_models(&["model-a-updated"]);
    let second = registry.list_descriptors().await;
    assert_eq!(second.len(), 2);
    assert_eq!(pi.calls(), 1);
    assert_eq!(codex.calls(), 1);

    let pi_desc = second
        .iter()
        .find(|d| d.instance_id.as_str() == "pi")
        .expect("pi descriptor");
    assert_eq!(pi_desc.models[0].id, "model-a");
}

#[tokio::test]
async fn list_descriptors_probes_uncached_providers_concurrently() {
    let registry = ProviderRegistry::new();
    let barrier = Arc::new(Barrier::new(3));
    let pi = StubAdapter::new("pi", ProviderDriverKind::Pi, &["p1"]).with_barrier(barrier.clone());
    let codex =
        StubAdapter::new("codex", ProviderDriverKind::Codex, &["c1"]).with_barrier(barrier.clone());
    let agy = StubAdapter::new("antigravity", ProviderDriverKind::Antigravity, &["a1"])
        .with_barrier(barrier);
    registry.register(pi.clone(), "Pi", true);
    registry.register(codex.clone(), "Codex", true);
    registry.register(agy.clone(), "Antigravity", true);

    let descriptors = tokio::time::timeout(Duration::from_secs(2), registry.list_descriptors())
        .await
        .expect("uncached providers must be probed concurrently");
    assert_eq!(descriptors.len(), 3);
    assert_eq!(pi.calls(), 1);
    assert_eq!(codex.calls(), 1);
    assert_eq!(agy.calls(), 1);
}

#[tokio::test]
async fn list_descriptors_deduplicates_concurrent_cold_start_probes() {
    let registry = ProviderRegistry::new();
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let pi = StubAdapter::new("pi", ProviderDriverKind::Pi, &["p1"])
        .with_gate(started.clone(), release.clone());
    registry.register(pi.clone(), "Pi", true);

    let r1 = registry.clone();
    let t1 = tokio::spawn(async move { r1.list_descriptors().await });
    started.notified().await;

    let r2 = registry.clone();
    let t2 = tokio::spawn(async move { r2.list_descriptors().await });
    tokio::task::yield_now().await;
    release.notify_waiters();

    let (d1, d2) = tokio::time::timeout(Duration::from_secs(2), async {
        (t1.await.expect("t1"), t2.await.expect("t2"))
    })
    .await
    .expect("concurrent cold-start calls finish");
    assert_eq!(d1.len(), 1);
    assert_eq!(d2.len(), 1);
    assert_eq!(pi.calls(), 1);
}

#[tokio::test]
async fn warm_descriptors_populates_cache_concurrently() {
    let registry = ProviderRegistry::new();
    let barrier = Arc::new(Barrier::new(2));
    let pi = StubAdapter::new("pi", ProviderDriverKind::Pi, &["p1"]).with_barrier(barrier.clone());
    let codex =
        StubAdapter::new("codex", ProviderDriverKind::Codex, &["c1"]).with_barrier(barrier);
    registry.register(pi.clone(), "Pi", true);
    registry.register(codex.clone(), "Codex", true);

    tokio::time::timeout(Duration::from_secs(2), registry.warm_descriptors())
        .await
        .expect("warm_descriptors must probe concurrently");
    assert_eq!(pi.calls(), 1);
    assert_eq!(codex.calls(), 1);

    let descriptors = registry.list_descriptors().await;
    assert_eq!(descriptors.len(), 2);
    assert_eq!(pi.calls(), 1);
    assert_eq!(codex.calls(), 1);
}

#[tokio::test]
async fn refresh_descriptor_forces_live_probe_and_updates_cache() {
    let registry = ProviderRegistry::new();
    let id = ProviderInstanceId::new("pi");
    let pi = StubAdapter::new("pi", ProviderDriverKind::Pi, &["v1"]);
    registry.register(pi.clone(), "Pi", true);

    let initial = registry.list_descriptors().await;
    assert_eq!(initial[0].models[0].id, "v1");
    assert_eq!(pi.calls(), 1);

    pi.set_models(&["v2"]);
    let refreshed = registry
        .refresh_descriptor(&id)
        .await
        .expect("descriptor present");
    assert_eq!(refreshed.models[0].id, "v2");
    assert_eq!(pi.calls(), 2);

    let cached = registry.list_descriptors().await;
    assert_eq!(cached[0].models[0].id, "v2");
    assert_eq!(pi.calls(), 2);
}

#[tokio::test]
async fn register_and_replace_invalidate_cached_descriptor() {
    let registry = ProviderRegistry::new();
    let v1 = StubAdapter::new("pi", ProviderDriverKind::Pi, &["v1"]);
    registry.register(v1.clone(), "Pi v1", true);

    let first = registry.list_descriptors().await;
    assert_eq!(first[0].display_name, "Pi v1");
    assert_eq!(first[0].models[0].id, "v1");
    assert_eq!(v1.calls(), 1);

    let v2 = StubAdapter::new("pi", ProviderDriverKind::Pi, &["v2"]);
    registry.register(v2.clone(), "Pi v2", true);
    let second = registry.list_descriptors().await;
    assert_eq!(second[0].display_name, "Pi v2");
    assert_eq!(second[0].models[0].id, "v2");
    assert_eq!(v2.calls(), 1);

    let v3 = StubAdapter::new("pi", ProviderDriverKind::Pi, &["v3"]);
    let prev = registry.replace(v3.clone(), "Pi v3", true);
    assert!(prev.is_some());
    let third = registry.list_descriptors().await;
    assert_eq!(third[0].display_name, "Pi v3");
    assert_eq!(third[0].models[0].id, "v3");
    assert_eq!(v3.calls(), 1);
}

#[tokio::test]
async fn disabled_provider_returns_unavailable_without_probing() {
    let registry = ProviderRegistry::new();
    let pi = StubAdapter::new("pi", ProviderDriverKind::Pi, &["v1"]);
    registry.register(pi.clone(), "Pi", false);

    let descriptors = registry.list_descriptors().await;
    assert_eq!(descriptors.len(), 1);
    assert!(!descriptors[0].enabled);
    assert_eq!(
        descriptors[0].status,
        ProviderStatus::Unavailable {
            reason: "disabled".to_owned()
        }
    );
    assert!(descriptors[0].models.is_empty());
    assert_eq!(pi.calls(), 0);
}

#[tokio::test]
async fn refresh_instance_with_settings_updates_cache_only_on_success() {
    let registry = ProviderRegistry::new();
    let id = ProviderInstanceId::new("pi");
    let v1 = StubAdapter::new("pi", ProviderDriverKind::Pi, &["v1"]);
    registry.register(v1.clone(), "Pi", true);

    let initial = registry.list_descriptors().await;
    assert_eq!(initial[0].models[0].id, "v1");
    assert_eq!(v1.calls(), 1);

    let rebuilder = Arc::new(StubRebuilder {
        instance_id: id.clone(),
        next_adapter: RwLock::new(None),
        next_models: RwLock::new(model_infos(&["v2"])),
        fail: RwLock::new(true),
    });
    registry.set_instance_rebuilder(rebuilder.clone());

    let settings = ServerSettings::default();
    let err = registry
        .refresh_instance_with_settings(&id, &settings)
        .await
        .expect_err("failed rebuild must return error");
    assert!(matches!(err, ProviderRefreshError::ProbeFailed { .. }));

    let after_fail = registry.list_descriptors().await;
    assert_eq!(after_fail[0].models[0].id, "v1");
    assert_eq!(v1.calls(), 1);

    let v2 = StubAdapter::new("pi", ProviderDriverKind::Pi, &["v2"]);
    *rebuilder.next_adapter.write().expect("adapter lock") = Some(v2.clone());
    *rebuilder.fail.write().expect("fail lock") = false;

    let rebuilt = registry
        .refresh_instance_with_settings(&id, &settings)
        .await
        .expect("rebuild succeeds");
    assert_eq!(rebuilt.models[0].id, "v2");

    let after_success = registry.list_descriptors().await;
    assert_eq!(after_success[0].models[0].id, "v2");
    assert_eq!(v2.calls(), 0);
}

#[tokio::test]
async fn snapshot_descriptors_returns_starting_without_blocking_on_probe() {
    let registry = ProviderRegistry::new();
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let pi = StubAdapter::new("pi", ProviderDriverKind::Pi, &["p1"])
        .with_gate(started.clone(), release.clone());
    let codex = StubAdapter::new("codex", ProviderDriverKind::Codex, &["c1"]);
    registry.register(pi.clone(), "Pi", true);
    registry.register(codex.clone(), "Codex", false);

    // Before warming, enabled provider reports Starting without calling list_models;
    // disabled provider reports Unavailable.
    let initial = registry.snapshot_descriptors();
    assert_eq!(initial.len(), 2);
    let pi_initial = initial
        .iter()
        .find(|d| d.instance_id.as_str() == "pi")
        .expect("pi descriptor");
    assert_eq!(pi_initial.status, ProviderStatus::Starting);
    assert!(pi_initial.models.is_empty());
    let codex_initial = initial
        .iter()
        .find(|d| d.instance_id.as_str() == "codex")
        .expect("codex descriptor");
    assert_eq!(
        codex_initial.status,
        ProviderStatus::Unavailable {
            reason: "disabled".to_owned()
        }
    );
    assert_eq!(pi.calls(), 0);
    assert_eq!(codex.calls(), 0);

    // While warm_descriptors is blocked inside list_models, snapshot_descriptors still returns immediately.
    let warm_registry = registry.clone();
    let warm = tokio::spawn(async move { warm_registry.warm_descriptors().await });
    started.notified().await;

    let during_probe = registry.snapshot_descriptors();
    let pi_during = during_probe
        .iter()
        .find(|d| d.instance_id.as_str() == "pi")
        .expect("pi descriptor during probe");
    assert_eq!(pi_during.status, ProviderStatus::Starting);
    assert!(pi_during.models.is_empty());

    release.notify_waiters();
    warm.await.expect("warm finishes");

    let after_probe = registry.snapshot_descriptors();
    let pi_after = after_probe
        .iter()
        .find(|d| d.instance_id.as_str() == "pi")
        .expect("pi descriptor after probe");
    assert_eq!(pi_after.status, ProviderStatus::Ready);
    assert_eq!(pi_after.models.len(), 1);
    assert_eq!(pi_after.models[0].id, "p1");
    assert_eq!(pi.calls(), 1);
}
