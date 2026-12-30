use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::Router;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use cgear_contracts::{
    AuthScope, EnvironmentDescriptor, PairingExchangeRequest, RuntimeMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use cgear_server::updater::{
    SelfUpdatePolicy, UpdateChannel, UpdaterConfig, check_for_update, compute_file_sha256,
    perform_update,
};
use cgear_server::{AppState, build_router};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}-{}",
            std::process::id(),
            seq,
            uuid::Uuid::new_v4().simple()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

async fn start_mock_release_server(
    files: HashMap<String, Vec<u8>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let store = Arc::new(files);
    async fn serve_file(
        State(store): State<Arc<HashMap<String, Vec<u8>>>>,
        AxumPath(rest): AxumPath<String>,
    ) -> impl IntoResponse {
        match store.get(&rest) {
            Some(bytes) => (StatusCode::OK, bytes.clone()).into_response(),
            None => (StatusCode::NOT_FOUND, "not found".to_owned()).into_response(),
        }
    }
    let app = Router::new()
        .route("/{*rest}", get(serve_file))
        .with_state(store);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock release server");
    let addr = listener.local_addr().expect("mock local addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

fn build_release_tarball(
    dir: &Path,
    archive_name: &str,
    bin_contents: &str,
    web_index_html: &str,
) -> (PathBuf, String) {
    let stage = dir.join(format!("stage-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(stage.join("web")).expect("create stage web");
    let bin_path = stage.join("cgear");
    std::fs::write(&bin_path, bin_contents).expect("write stage bin");
    std::fs::write(stage.join("web/index.html"), web_index_html).expect("write index.html");
    std::fs::write(stage.join("web/app.js"), "console.log('updated');").expect("write app.js");
    let archive_path = dir.join(archive_name);
    let status = Command::new("tar")
        .arg("-C")
        .arg(&stage)
        .arg("-czf")
        .arg(&archive_path)
        .arg("cgear")
        .arg("web")
        .status()
        .expect("run tar");
    assert!(status.success(), "tar failed");
    let sha = compute_file_sha256(&archive_path).expect("sha256");
    (archive_path, sha)
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let body_text = body.map(|v| v.to_string());
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(token) = bearer {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(ref text) = body_text {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            text.len()
        ));
    }
    request.push_str("\r\n");
    if let Some(ref text) = body_text {
        request.push_str(text);
    }
    stream.write_all(request.as_bytes()).await.expect("write");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read");
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("header separator");
    let head = String::from_utf8_lossy(&buf[..split]);
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status code");
    let body_json: Value = serde_json::from_slice(&buf[split + 4..]).unwrap_or(Value::Null);
    (status, body_json)
}

fn issue_token(
    state: &AppState,
    scopes: Vec<AuthScope>,
    max_mode: RuntimeMode,
) -> String {
    let env = EnvironmentDescriptor {
        environment_id: state
            .orchestrator
            .get_or_init_environment_meta()
            .expect("meta")
            .environment_id,
        name: "Test".to_owned(),
        version: state.version.clone(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        listen_addr: state.listen_addr.clone(),
        requires_pairing: true,
        server_public_key: Some(state.identity.public_key_b64().to_owned()),
        providers: vec![],
    };
    let mut db = state
        .orchestrator
        .db()
        .lock()
        .expect("db lock");
    let invite = create_invite(&mut db, Some("test".to_owned()), scopes, max_mode, 600)
        .expect("create invite");
    let exchanged = exchange_invite(
        &mut db,
        &PairingExchangeRequest {
            code: invite.code,
            device_label: "test-device".to_owned(),
            device_os: None,
            device_type: None,
        },
        env,
    )
    .expect("exchange invite");
    exchanged.access_token
}

fn build_test_state(
    temp: &TempDir,
    policy: SelfUpdatePolicy,
) -> (AppState, SocketAddr, tokio::task::JoinHandle<()>) {
    let db = Database::open(&temp.path().join("cgear.db")).expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Test Server".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let placeholder_addr: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let mut state = AppState::new_with_worktrees_root(
        orch,
        registry,
        placeholder_addr,
        temp.path().join("worktrees"),
    )
    .with_data_dir(temp.path().to_path_buf())
    .with_self_update_policy(policy);
    state.version = "0.1.0".to_owned();
    let router = build_router(state.clone());
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind std listener");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    let listener = TcpListener::from_std(std_listener).expect("tokio listener");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (state, addr, handle)
}

#[tokio::test]
async fn updater_checks_and_atomically_swaps_binary_and_web() {
    let temp = TempDir::new("cgear-updater-swap");
    let archive_name = "cgear-0.2.0-linux-x86_64.tar.gz";
    let (archive_path, sha) = build_release_tarball(
        temp.path(),
        archive_name,
        "#!/bin/sh\necho new-cgear-0.2.0\n",
        "<!doctype html><title>v0.2.0</title>",
    );
    let mut files = HashMap::new();
    files.insert(
        "latest/download/SHA256SUMS".to_owned(),
        format!("{sha}  {archive_name}\n").into_bytes(),
    );
    files.insert(
        format!("latest/download/{archive_name}"),
        std::fs::read(&archive_path).expect("read archive"),
    );
    let (base_url, server_handle) = start_mock_release_server(files).await;

    let bin_dest = temp.path().join("bin/cgear");
    let web_dest = temp.path().join("data/web");
    std::fs::create_dir_all(bin_dest.parent().unwrap()).unwrap();
    std::fs::create_dir_all(&web_dest).unwrap();
    std::fs::write(&bin_dest, "old-binary").unwrap();
    std::fs::write(web_dest.join("index.html"), "old-index").unwrap();

    let cfg = UpdaterConfig {
        channel: UpdateChannel::Stable,
        base_url,
        target: "linux-x86_64".to_owned(),
        current_version: "0.1.0".to_owned(),
        current_commit_sha: Some("aaaaaaa".to_owned()),
        bin_dest: bin_dest.clone(),
        web_dest: Some(web_dest.clone()),
    };

    let check = check_for_update(cfg.clone(), None).await.expect("check");
    assert_eq!(check.current_version, "0.1.0");
    assert_eq!(check.latest_version.as_deref(), Some("0.2.0"));
    assert!(check.update_available);

    let applied = perform_update(cfg, None).await.expect("apply");
    assert!(applied.updated);
    assert!(applied.web_updated);
    assert_eq!(applied.target_version, "0.2.0");

    let new_bin = std::fs::read_to_string(&bin_dest).expect("read new bin");
    assert!(new_bin.contains("new-cgear-0.2.0"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&bin_dest).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111, "updated binary must be executable");
    }
    let new_index = std::fs::read_to_string(web_dest.join("index.html")).expect("read web");
    assert!(new_index.contains("v0.2.0"));
    assert!(web_dest.join("app.js").is_file());

    server_handle.abort();
}

#[tokio::test]
async fn updater_fails_closed_on_sha256_mismatch() {
    let temp = TempDir::new("cgear-updater-badsha");
    let archive_name = "cgear-0.2.0-linux-x86_64.tar.gz";
    let (archive_path, _real_sha) = build_release_tarball(
        temp.path(),
        archive_name,
        "evil-binary",
        "evil-web",
    );
    let mut files = HashMap::new();
    files.insert(
        "latest/download/SHA256SUMS".to_owned(),
        format!("{}  {archive_name}\n", "0".repeat(64)).into_bytes(),
    );
    files.insert(
        format!("latest/download/{archive_name}"),
        std::fs::read(&archive_path).expect("read archive"),
    );
    let (base_url, server_handle) = start_mock_release_server(files).await;

    let bin_dest = temp.path().join("bin/cgear");
    let web_dest = temp.path().join("data/web");
    std::fs::create_dir_all(bin_dest.parent().unwrap()).unwrap();
    std::fs::create_dir_all(&web_dest).unwrap();
    std::fs::write(&bin_dest, "original-binary").unwrap();
    std::fs::write(web_dest.join("index.html"), "original-index").unwrap();

    let cfg = UpdaterConfig {
        channel: UpdateChannel::Stable,
        base_url,
        target: "linux-x86_64".to_owned(),
        current_version: "0.1.0".to_owned(),
        current_commit_sha: Some("aaaaaaa".to_owned()),
        bin_dest: bin_dest.clone(),
        web_dest: Some(web_dest.clone()),
    };

    let err = perform_update(cfg, None).await.expect_err("must reject bad sha");
    assert!(err.to_string().contains("SHA256 mismatch"), "got: {err}");
    assert_eq!(std::fs::read_to_string(&bin_dest).unwrap(), "original-binary");
    assert_eq!(
        std::fs::read_to_string(web_dest.join("index.html")).unwrap(),
        "original-index"
    );

    server_handle.abort();
}

#[tokio::test]
async fn updater_http_api_enforces_auth_validation_conflict_and_updates() {
    let temp = TempDir::new("cgear-updater-http");
    let archive_name = "cgear-0.2.0-linux-x86_64.tar.gz";
    let (archive_path, sha) = build_release_tarball(
        temp.path(),
        archive_name,
        "remote-updated-bin",
        "<!doctype html><title>remote-v0.2.0</title>",
    );
    let mut files = HashMap::new();
    files.insert(
        "latest/download/SHA256SUMS".to_owned(),
        format!("{sha}  {archive_name}\n").into_bytes(),
    );
    files.insert(
        format!("latest/download/{archive_name}"),
        std::fs::read(&archive_path).expect("read archive"),
    );
    files.insert(
        "download/v0.2.0/SHA256SUMS".to_owned(),
        format!("{sha}  {archive_name}\n").into_bytes(),
    );
    files.insert(
        format!("download/v0.2.0/{archive_name}"),
        std::fs::read(&archive_path).expect("read archive"),
    );
    let (base_url, mock_handle) = start_mock_release_server(files).await;

    let bin_dest = temp.path().join("bin/cgear");
    let web_dest = temp.path().join("data/web");
    std::fs::create_dir_all(bin_dest.parent().unwrap()).unwrap();
    std::fs::create_dir_all(&web_dest).unwrap();
    std::fs::write(&bin_dest, "old-bin").unwrap();
    std::fs::write(web_dest.join("index.html"), "old-web").unwrap();

    let (state, addr, server_handle) = build_test_state(
        &temp,
        SelfUpdatePolicy {
            base_url: Some(base_url),
            target: Some("linux-x86_64".to_owned()),
            current_commit_sha: Some("cd85dc8".to_owned()),
            bin_dest: Some(bin_dest.clone()),
            web_dest: Some(web_dest.clone()),
            force_can_self_restart: Some(true),
            spawn_restart: false,
        },
    );

    let full_token = issue_token(&state, default_scopes(), RuntimeMode::FullAccess);
    let auto_token = issue_token(&state, default_scopes(), RuntimeMode::Auto);
    let read_only_token = issue_token(
        &state,
        vec![AuthScope::OrchestrationRead],
        RuntimeMode::ApprovalRequired,
    );

    // 1. GET /api/server/update requires auth.
    let (status, _) = http_request(addr, "GET", "/api/server/update", None, None).await;
    assert_eq!(status, 401);

    let (status, body) =
        http_request(addr, "GET", "/api/server/update", Some(&read_only_token), None).await;
    assert_eq!(status, 200);
    assert_eq!(body["currentVersion"], "0.1.0");
    assert_eq!(body["latestVersion"], "0.2.0");
    assert_eq!(body["updateAvailable"], true);
    assert_eq!(body["canSelfRestart"], true);
    assert_eq!(body["target"], "linux-x86_64");

    // 2. POST /api/server/update enforces auth & full-access ceiling.
    let (status, _) = http_request(addr, "POST", "/api/server/update", None, None).await;
    assert_eq!(status, 401);

    let (status, _) = http_request(
        addr,
        "POST",
        "/api/server/update",
        Some(&read_only_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, 403);

    let (status, _) = http_request(
        addr,
        "POST",
        "/api/server/update",
        Some(&auto_token),
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, 403);

    // 3. Rejects arbitrary URLs / unknown fields and invalid version tags.
    let (status, _) = http_request(
        addr,
        "POST",
        "/api/server/update",
        Some(&full_token),
        Some(&json!({ "url": "https://evil.example/payload.tar.gz" })),
    )
    .await;
    assert_eq!(status, 400);

    let (status, _) = http_request(
        addr,
        "POST",
        "/api/server/update",
        Some(&full_token),
        Some(&json!({ "version": "v0.2.0/../../etc" })),
    )
    .await;
    assert_eq!(status, 400);

    // 4. Rejects concurrent updates with 409 Conflict.
    {
        let _guard = state.update_lock.try_acquire().expect("acquire lock");
        let (status, body) = http_request(
            addr,
            "POST",
            "/api/server/update",
            Some(&full_token),
            Some(&json!({})),
        )
        .await;
        assert_eq!(status, 409);
        assert_eq!(body["code"], "update_in_progress");
    }

    // 5. Succeeds once lock is released and returns restarting=true without exec'ing systemctl.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/server/update",
        Some(&full_token),
        Some(&json!({ "version": "v0.2.0" })),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["previousVersion"], "0.1.0");
    assert_eq!(body["targetVersion"], "0.2.0");
    assert_eq!(body["updated"], true);
    assert_eq!(body["restarting"], true);

    assert_eq!(
        std::fs::read_to_string(&bin_dest).unwrap(),
        "remote-updated-bin"
    );
    assert!(
        std::fs::read_to_string(web_dest.join("index.html"))
            .unwrap()
            .contains("remote-v0.2.0")
    );

    server_handle.abort();
    mock_handle.abort();
}

#[tokio::test]
async fn updater_nightly_channel_compares_commit_sha_and_persists_channel() {
    let temp = TempDir::new("cgear-updater-nightly");
    let archive_name = "cgear-0.1.0-linux-x86_64.tar.gz";
    let (archive_path, sha) = build_release_tarball(
        temp.path(),
        archive_name,
        "nightly-updated-bin",
        "<!doctype html><title>nightly-58798a7</title>",
    );
    let manifest_json = json!({
        "channel": "nightly",
        "tag": "nightly",
        "version": "0.1.0",
        "commitSha": "58798a7",
        "fullCommitSha": "58798a70123456789abcdef0123456789abcdef0",
        "publishedAt": "2026-12-30T13:00:00Z"
    });
    let manifest_bytes = serde_json::to_vec(&manifest_json).unwrap();
    let manifest_sha = {
        let tmp_manifest = temp.path().join("release-manifest.json");
        std::fs::write(&tmp_manifest, &manifest_bytes).unwrap();
        compute_file_sha256(&tmp_manifest).expect("manifest sha256")
    };
    let mut files = HashMap::new();
    files.insert(
        "download/nightly/SHA256SUMS".to_owned(),
        format!("{sha}  {archive_name}\n{manifest_sha}  release-manifest.json\n").into_bytes(),
    );
    files.insert(
        "download/nightly/release-manifest.json".to_owned(),
        manifest_bytes,
    );
    files.insert(
        format!("download/nightly/{archive_name}"),
        std::fs::read(&archive_path).expect("read archive"),
    );
    let (base_url, mock_handle) = start_mock_release_server(files).await;

    let bin_dest = temp.path().join("bin/cgear");
    let web_dest = temp.path().join("data/web");
    std::fs::create_dir_all(bin_dest.parent().unwrap()).unwrap();
    std::fs::create_dir_all(&web_dest).unwrap();
    std::fs::write(&bin_dest, "old-bin").unwrap();
    std::fs::write(web_dest.join("index.html"), "old-web").unwrap();

    let (state, addr, server_handle) = build_test_state(
        &temp,
        SelfUpdatePolicy {
            base_url: Some(base_url),
            target: Some("linux-x86_64".to_owned()),
            current_commit_sha: Some("cd85dc8".to_owned()),
            bin_dest: Some(bin_dest.clone()),
            web_dest: Some(web_dest.clone()),
            force_can_self_restart: Some(true),
            spawn_restart: false,
        },
    );

    let full_token = issue_token(&state, default_scopes(), RuntimeMode::FullAccess);
    let read_only_token = issue_token(
        &state,
        vec![AuthScope::OrchestrationRead],
        RuntimeMode::ApprovalRequired,
    );

    // GET /api/server/update/channel requires auth and returns local metadata without hitting releases.
    let (status, _) = http_request(addr, "GET", "/api/server/update/channel", None, None).await;
    assert_eq!(status, 401);

    let (status, body) = http_request(
        addr,
        "GET",
        "/api/server/update/channel",
        Some(&read_only_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["channel"], "stable");
    assert_eq!(body["currentVersion"], "0.1.0");
    assert_eq!(body["currentCommitSha"], "cd85dc8");
    assert_eq!(body["canSelfRestart"], true);

    // Read-only session cannot switch server update channel.
    let (status, _) = http_request(
        addr,
        "PUT",
        "/api/server/update/channel",
        Some(&read_only_token),
        Some(&json!({ "channel": "nightly" })),
    )
    .await;
    assert_eq!(status, 403);

    // Full-access session persists nightly channel.
    let (status, body) = http_request(
        addr,
        "PUT",
        "/api/server/update/channel",
        Some(&full_token),
        Some(&json!({ "channel": "nightly" })),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["channel"], "nightly");
    assert_eq!(body["currentVersion"], "0.1.0");
    assert_eq!(body["currentCommitSha"], "cd85dc8");
    assert_eq!(body["canSelfRestart"], true);

    // GET /api/server/update/channel immediately reflects persisted nightly channel.
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/server/update/channel",
        Some(&read_only_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["channel"], "nightly");

    // GET /api/server/update uses persisted nightly channel and flags SHA mismatch.
    let (status, body) =
        http_request(addr, "GET", "/api/server/update", Some(&read_only_token), None).await;
    assert_eq!(status, 200);
    assert_eq!(body["channel"], "nightly");
    assert_eq!(body["currentVersion"], "0.1.0");
    assert_eq!(body["currentCommitSha"], "cd85dc8");
    assert_eq!(body["latestVersion"], "0.1.0");
    assert_eq!(body["latestCommitSha"], "58798a7");
    assert_eq!(body["updateAvailable"], true);
    assert_eq!(body["publishedAt"], "2026-12-30T13:00:00Z");

    // POST /api/server/update installs nightly tarball and respects restart: false.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/server/update",
        Some(&full_token),
        Some(&json!({ "restart": false })),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["channel"], "nightly");
    assert_eq!(body["previousCommitSha"], "cd85dc8");
    assert_eq!(body["targetCommitSha"], "58798a7");
    assert_eq!(body["updated"], true);
    assert_eq!(body["restarting"], false);
    assert_eq!(std::fs::read_to_string(&bin_dest).unwrap(), "nightly-updated-bin");
    assert!(
        std::fs::read_to_string(web_dest.join("index.html"))
            .unwrap()
            .contains("nightly-58798a7")
    );

    server_handle.abort();
    mock_handle.abort();
}

#[tokio::test]
async fn updater_nightly_rejects_tampered_manifest_sha256_and_mismatched_version() {
    let temp = TempDir::new("cgear-updater-nightly-badmanifest");
    let archive_name = "cgear-0.1.0-linux-x86_64.tar.gz";
    let (archive_path, sha) = build_release_tarball(
        temp.path(),
        archive_name,
        "should-not-install",
        "<!doctype html><title>bad</title>",
    );
    let manifest_bytes = serde_json::to_vec(&json!({
        "channel": "nightly",
        "tag": "nightly",
        "version": "0.1.0",
        "commitSha": "58798a7"
    }))
    .unwrap();
    let mut files = HashMap::new();
    files.insert(
        "download/nightly/SHA256SUMS".to_owned(),
        format!("{sha}  {archive_name}\n{}  release-manifest.json\n", "0".repeat(64)).into_bytes(),
    );
    files.insert("download/nightly/release-manifest.json".to_owned(), manifest_bytes);
    files.insert(
        format!("download/nightly/{archive_name}"),
        std::fs::read(&archive_path).expect("read archive"),
    );
    let (base_url, mock_handle) = start_mock_release_server(files).await;

    let bin_dest = temp.path().join("bin/cgear");
    std::fs::create_dir_all(bin_dest.parent().unwrap()).unwrap();
    std::fs::write(&bin_dest, "original-bin").unwrap();

    let cfg = UpdaterConfig {
        channel: UpdateChannel::Nightly,
        base_url,
        target: "linux-x86_64".to_owned(),
        current_version: "0.1.0".to_owned(),
        current_commit_sha: Some("cd85dc8".to_owned()),
        bin_dest: bin_dest.clone(),
        web_dest: None,
    };

    let err = check_for_update(cfg.clone(), None)
        .await
        .expect_err("must reject tampered manifest SHA256");
    assert!(err.to_string().contains("SHA256 mismatch"), "got: {err}");

    let err = perform_update(cfg, None)
        .await
        .expect_err("must refuse update on tampered manifest SHA256");
    assert!(err.to_string().contains("SHA256 mismatch"), "got: {err}");
    assert_eq!(std::fs::read_to_string(&bin_dest).unwrap(), "original-bin");
    mock_handle.abort();

    // Version mismatch between manifest and tarball must fail closed even with valid SHA256.
    let mismatch_manifest = serde_json::to_vec(&json!({
        "channel": "nightly",
        "tag": "nightly",
        "version": "0.2.0",
        "commitSha": "58798a7"
    }))
    .unwrap();
    let mismatch_sha = {
        let path = temp.path().join("mismatch-manifest.json");
        std::fs::write(&path, &mismatch_manifest).unwrap();
        compute_file_sha256(&path).unwrap()
    };
    let mut mismatch_files = HashMap::new();
    mismatch_files.insert(
        "download/nightly/SHA256SUMS".to_owned(),
        format!("{sha}  {archive_name}\n{mismatch_sha}  release-manifest.json\n").into_bytes(),
    );
    mismatch_files.insert(
        "download/nightly/release-manifest.json".to_owned(),
        mismatch_manifest,
    );
    mismatch_files.insert(
        format!("download/nightly/{archive_name}"),
        std::fs::read(&archive_path).expect("read archive"),
    );
    let (mismatch_url, mismatch_handle) = start_mock_release_server(mismatch_files).await;
    let mismatch_cfg = UpdaterConfig {
        channel: UpdateChannel::Nightly,
        base_url: mismatch_url,
        target: "linux-x86_64".to_owned(),
        current_version: "0.1.0".to_owned(),
        current_commit_sha: Some("cd85dc8".to_owned()),
        bin_dest,
        web_dest: None,
    };
    let err = check_for_update(mismatch_cfg, None)
        .await
        .expect_err("must reject manifest version mismatch");
    assert!(err.to_string().contains("version mismatch"), "got: {err}");
    mismatch_handle.abort();
}
