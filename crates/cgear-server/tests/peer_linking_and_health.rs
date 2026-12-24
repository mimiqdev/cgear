use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::Result;
use cgear_contracts::{EnvironmentId, PeerLinkId, PeerLinkRecord, RuntimeMode};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, PeerStore, ProjectionStore, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::peer::{build_candidate_base_urls, pair_with_remote};
use cgear_server::peer_http::PeerHttpClient;
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::net::TcpListener;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct TestServer {
    base_url: String,
    port: u16,
    admin_token: String,
    state: AppState,
    env_id: String,
    task: tokio::task::JoinHandle<()>,
}

impl TestServer {
    fn stop(&self) {
        self.task.abort();
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn spawn_test_server(data_dir: &Path, name: &str) -> Result<TestServer> {
    std::fs::create_dir_all(data_dir)?;
    let db = Database::open(&data_dir.join("cgear.db"))?;
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: name.to_owned(),
            ..Default::default()
        },
    );
    let meta = orchestrator.get_or_init_environment_meta()?;
    let registry = ProviderRegistry::new();
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let port = addr.port();
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        data_dir.join("worktrees"),
    );

    let invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("test-admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )?
    };

    let state_for_srv = state.clone();
    let task = tokio::spawn(async move {
        let _ = start_server(listener, state_for_srv).await;
    });

    let base_url = format!("http://{addr}");
    let client = PeerHttpClient::default();
    let resp = client
        .post(&format!("{base_url}/api/pairing/exchange"))
        .json(&json!({
            "code": invite.code,
            "deviceLabel": "test-client",
        }))
        .send()
        .await?;
    assert!(resp.is_success(), "admin pairing failed");
    let body: Value = resp.json()?;
    let admin_token = body["accessToken"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("missing accessToken"))?
        .to_owned();

    Ok(TestServer {
        base_url,
        port,
        admin_token,
        state,
        env_id: meta.environment_id.to_string(),
        task,
    })
}

async fn pick_closed_port() -> Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

#[test]
fn build_candidate_base_urls_deduplicates_and_filters_invalid_entries() {
    let candidates = build_candidate_base_urls(
        "http://100.64.0.2:7319/",
        &[
            "".to_owned(),
            "   ".to_owned(),
            "ftp://192.168.1.2:7319".to_owned(),
            "http://100.64.0.2:7319".to_owned(),
            "HTTP://100.64.0.2:7319/".to_owned(),
            "http://192.168.1.2:7319/extra".to_owned(),
            "http://user:pass@192.168.1.2:7319".to_owned(),
            "http://192.168.1.2:7319/?foo=1".to_owned(),
            "http://192.168.1.2:7319/".to_owned(),
            "https://box.tailnet.ts.net:7319".to_owned(),
        ],
    );
    assert_eq!(
        candidates,
        vec![
            "http://100.64.0.2:7319",
            "http://192.168.1.2:7319",
            "https://box.tailnet.ts.net:7319",
        ]
    );
}

#[tokio::test]
async fn pair_with_remote_falls_back_to_alternate_url_and_sets_health() -> Result<()> {
    let tmp = TempDir::new("cgear-peer-alt");
    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("host-b"), "Host-B").await?;
    let dead_port = pick_closed_port().await?;
    let client = PeerHttpClient::default();

    let invite_b = {
        let mut db = srv_b.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("fallback-link".to_owned()),
            default_scopes(),
            RuntimeMode::ApprovalRequired,
            300,
        )?
    };

    let record: PeerLinkRecord = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": dead_port,
            "useTls": false,
            "code": invite_b.code,
            "label": "Host-B",
            "maxRuntimeMode": "approval-required",
            "alternateUrls": [
                "not-a-url",
                "ftp://127.0.0.1:9",
                srv_b.base_url,
            ],
            "expectedEnvironmentId": srv_b.env_id,
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;

    assert_eq!(record.peer_environment_id.as_str(), srv_b.env_id);
    assert_eq!(record.peer_base_url, srv_b.base_url);
    assert_eq!(record.max_runtime_mode, RuntimeMode::ApprovalRequired);
    assert!(record.last_checked_at.is_some());
    assert!(record.last_reachable_at.is_some());
    assert_eq!(record.last_error, None);

    Ok(())
}

#[tokio::test]
async fn pair_with_remote_rejects_mismatched_expected_environment_id_before_consuming_code()
-> Result<()> {
    let tmp = TempDir::new("cgear-peer-mismatch");
    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("host-b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    let invite_b = {
        let mut db = srv_b.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("guarded-link".to_owned()),
            default_scopes(),
            RuntimeMode::ApprovalRequired,
            300,
        )?
    };
    let wrong_env = EnvironmentId::new("env_wrong_machine");

    let err = pair_with_remote(
        &client,
        srv_a.state.orchestrator.db(),
        "127.0.0.1",
        srv_b.port,
        false,
        &invite_b.code,
        Some("Wrong".to_owned()),
        Some(RuntimeMode::ApprovalRequired),
        "Host-A".to_owned(),
        &[],
        Some(&wrong_env),
    )
    .await
    .expect_err("mismatched expected_environment_id must fail");
    let msg = err.to_string();
    assert!(msg.contains("env_wrong_machine"), "unexpected error: {msg}");
    assert!(msg.contains(&srv_b.env_id), "unexpected error: {msg}");
    assert!(
        msg.contains("not exchanged"),
        "error should confirm code was not exchanged: {msg}"
    );

    // Confirm the single-use invite was NOT consumed by retrying with the true environment ID.
    let expected = EnvironmentId::new(srv_b.env_id.clone());
    let paired = pair_with_remote(
        &client,
        srv_a.state.orchestrator.db(),
        "127.0.0.1",
        srv_b.port,
        false,
        &invite_b.code,
        Some("Host-B".to_owned()),
        Some(RuntimeMode::ApprovalRequired),
        "Host-A".to_owned(),
        &[],
        Some(&expected),
    )
    .await?;
    assert_eq!(paired.peer_environment_id, expected);

    // Ensure no bogus link was left behind.
    let meta = ProjectionStore::get_or_init_environment_meta(
        srv_a.state.orchestrator.db().lock().unwrap().connection(),
        "Host-A",
    )?;
    assert_eq!(meta.environment_id.as_str(), srv_a.env_id);
    Ok(())
}

#[tokio::test]
async fn probe_endpoint_persists_and_updates_peer_link_health() -> Result<()> {
    let tmp = TempDir::new("cgear-peer-probe");
    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("host-b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    let invite_b = {
        let mut db = srv_b.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("health-link".to_owned()),
            default_scopes(),
            RuntimeMode::ApprovalRequired,
            300,
        )?
    };
    let paired: PeerLinkRecord = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_b.port,
            "useTls": false,
            "code": invite_b.code,
            "maxRuntimeMode": "approval-required",
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_id = paired.id.clone();
    let initial_reachable = paired.last_reachable_at.clone().expect("initial reachable_at");

    // Seed a synthetic prior error to verify a successful probe clears it.
    {
        let db = srv_a.state.orchestrator.db().lock().expect("db lock");
        PeerStore::record_peer_link_health(
            db.connection(),
            &PeerLinkId::new(link_id.as_str()),
            &initial_reachable,
            false,
            Some("temporary outage"),
        )?;
    }

    let healthy: PeerLinkRecord = client
        .post(&format!("{}/api/peer-links/{link_id}/probe", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert!(healthy.last_checked_at.is_some());
    assert!(healthy.last_reachable_at.is_some());
    assert_eq!(healthy.last_error, None);
    let last_good_reachable = healthy.last_reachable_at.clone();

    // Stop B and verify probe records unreachable error while preserving last_reachable_at.
    srv_b.stop();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    let degraded: PeerLinkRecord = client
        .post(&format!("{}/api/peer-links/{link_id}/probe", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert!(degraded.last_checked_at.is_some());
    assert_eq!(degraded.last_reachable_at, last_good_reachable);
    assert!(
        degraded.last_error.as_deref().is_some_and(|e| !e.is_empty()),
        "expected non-empty last_error when peer is down: {degraded:?}"
    );

    // GET /api/peer-links returns the persisted health fields.
    let listed: Value = client
        .get(&format!("{}/api/peer-links", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let entry = &listed.as_array().expect("array")[0];
    assert_eq!(entry["lastCheckedAt"].as_str(), degraded.last_checked_at.as_ref().map(|t| t.as_str()));
    assert_eq!(
        entry["lastReachableAt"].as_str(),
        last_good_reachable.as_ref().map(|t| t.as_str())
    );
    assert_eq!(entry["lastError"].as_str(), degraded.last_error.as_deref());

    Ok(())
}
