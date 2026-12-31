use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, ChatAttachment, CommandId, CreationSource, InteractionMode, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderInstanceId, RuntimeMode, ThreadId,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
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

async fn http_request_with_headers(
    addr: SocketAddr,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&Value>,
) -> (u16, String, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let body_text = body.map(|value| value.to_string());
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: */*\r\n"
    );
    for (name, value) in extra_headers {
        request.push_str(&format!("{name}: {value}\r\n"));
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
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read response");
    let split_idx = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("http header separator");
    let head = String::from_utf8_lossy(&buf[..split_idx]).into_owned();
    let body_bytes = buf[split_idx + 4..].to_vec();
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status");
    (status, head, body_bytes)
}

fn header_value<'a>(head: &'a str, target: &str) -> Option<&'a str> {
    head.lines().skip(1).find_map(|line| {
        let (k, v) = line.split_once(':')?;
        if k.trim().eq_ignore_ascii_case(target) {
            Some(v.trim())
        } else {
            None
        }
    })
}

async fn setup_test_server(
    workspace_dir: &Path,
) -> (
    SocketAddr,
    String,
    ThreadId,
    tokio::task::JoinHandle<()>,
) {
    let db_path = workspace_dir.join("cgear-test.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();

    let invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("media-range-test".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            300,
        )
        .expect("create invite")
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        workspace_dir.join("worktrees"),
    )
    .with_attachments_dir(workspace_dir.join("attachments"));
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let (status, _, body) = http_request_with_headers(
        addr,
        "POST",
        "/api/pairing/exchange",
        &[],
        Some(&json!({
            "code": invite.code,
            "deviceLabel": "media-test-client",
        })),
    )
    .await;
    assert_eq!(status, 200);
    let paired: Value = serde_json::from_slice(&body).expect("parse pairing response");
    let token = paired["accessToken"].as_str().expect("accessToken").to_owned();

    let project_id = ProjectId::generate();
    let thread_id = ThreadId::generate();
    let model_selection = ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    };
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "media-project".to_owned(),
            workspace_root: workspace_dir.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection.clone()),
        })
        .await
        .expect("project create");
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "media-thread".to_owned(),
            model_selection,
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
        .expect("thread create");

    (addr, token, thread_id, server_handle)
}

#[tokio::test]
async fn attachments_support_http_byte_ranges_and_head() {
    let temp = TempDir::new("cgear-att-range");
    let (addr, token, _thread_id, server_handle) = setup_test_server(temp.path()).await;
    let auth = format!("Bearer {token}");

    let payload = b"0123456789ABCDEF";
    let b64 = cgear_core::attachments::base64_encode(payload);
    let (status, _, body) = http_request_with_headers(
        addr,
        "POST",
        "/api/attachments",
        &[("Authorization", &auth)],
        Some(&json!({
            "name": "sample.mp3",
            "mimeType": "audio/mpeg",
            "dataBase64": b64,
        })),
    )
    .await;
    assert_eq!(status, 200, "upload failed: {}", String::from_utf8_lossy(&body));
    let uploaded: ChatAttachment = serde_json::from_slice(&body).expect("parse attachment");
    let path = format!("/api/attachments/{}", uploaded.id);

    // Full GET includes Accept-Ranges: bytes and nosniff.
    let (status, head, bytes) =
        http_request_with_headers(addr, "GET", &path, &[("Authorization", &auth)], None).await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "accept-ranges"), Some("bytes"));
    assert_eq!(header_value(&head, "x-content-type-options"), Some("nosniff"));
    assert_eq!(header_value(&head, "content-type"), Some("audio/mpeg"));
    assert_eq!(header_value(&head, "content-length"), Some("16"));
    assert_eq!(bytes, payload);

    // Closed range: bytes=2-5 -> "2345".
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &path,
        &[("Authorization", &auth), ("Range", "bytes=2-5")],
        None,
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(header_value(&head, "content-range"), Some("bytes 2-5/16"));
    assert_eq!(header_value(&head, "content-length"), Some("4"));
    assert_eq!(header_value(&head, "accept-ranges"), Some("bytes"));
    assert_eq!(header_value(&head, "x-content-type-options"), Some("nosniff"));
    assert_eq!(bytes, b"2345");

    // Open-ended range: bytes=4- -> "456789ABCDEF".
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &path,
        &[("Authorization", &auth), ("Range", "bytes=4-")],
        None,
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(header_value(&head, "content-range"), Some("bytes 4-15/16"));
    assert_eq!(header_value(&head, "content-length"), Some("12"));
    assert_eq!(bytes, b"456789ABCDEF");

    // Suffix range: bytes=-3 -> "DEF".
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &path,
        &[("Authorization", &auth), ("Range", "bytes=-3")],
        None,
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(header_value(&head, "content-range"), Some("bytes 13-15/16"));
    assert_eq!(bytes, b"DEF");

    // Clamped end: bytes=10-9999 -> "ABCDEF".
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &path,
        &[("Authorization", &auth), ("Range", "bytes=10-9999")],
        None,
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(header_value(&head, "content-range"), Some("bytes 10-15/16"));
    assert_eq!(bytes, b"ABCDEF");

    // HEAD with valid range returns 206 with empty body.
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "HEAD",
        &path,
        &[("Authorization", &auth), ("Range", "bytes=1-4")],
        None,
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(header_value(&head, "content-range"), Some("bytes 1-4/16"));
    assert_eq!(header_value(&head, "content-length"), Some("4"));
    assert!(bytes.is_empty());

    // Invalid / unsatisfiable ranges return 416.
    for bad_range in [
        "bytes=999-1000",
        "bytes=10-2",
        "bytes=-0",
        "bytes=0-1,3-4",
        "items=0-2",
        "bytes=abc",
    ] {
        let (status, head, _) = http_request_with_headers(
            addr,
            "GET",
            &path,
            &[("Authorization", &auth), ("Range", bad_range)],
            None,
        )
        .await;
        assert_eq!(status, 416, "expected 416 for Range: {bad_range}");
        assert_eq!(
            header_value(&head, "content-range"),
            Some("bytes */16"),
            "missing Content-Range for Range: {bad_range}"
        );
    }

    server_handle.abort();
}

#[tokio::test]
async fn thread_raw_file_endpoint_enforces_auth_jail_mime_and_ranges() {
    let workspace = TempDir::new("cgear-raw-ws");
    let outside = TempDir::new("cgear-raw-outside");
    let (addr, token, thread_id, server_handle) = setup_test_server(workspace.path()).await;
    let auth = format!("Bearer {token}");

    let assets = workspace.path().join("assets");
    std::fs::create_dir_all(&assets).expect("create assets");
    let raw_payload = b"ABCDEFGHIJKLMNOP";
    std::fs::write(assets.join("sample.bin"), raw_payload).expect("write bin");
    std::fs::write(assets.join("diagram.png"), b"\x89PNG\r\n\x1a\n").expect("write png");
    std::fs::write(assets.join("photo.jpg"), b"jpg").expect("write jpg");
    std::fs::write(assets.join("anim.gif"), b"gif").expect("write gif");
    std::fs::write(assets.join("pic.webp"), b"webp").expect("write webp");
    std::fs::write(assets.join("icon.svg"), b"<svg/>").expect("write svg");
    std::fs::write(assets.join("fav.ico"), b"ico").expect("write ico");
    std::fs::write(assets.join("clip.mp4"), b"mp4").expect("write mp4");
    std::fs::write(assets.join("clip.webm"), b"webm").expect("write webm");
    std::fs::write(assets.join("clip.mov"), b"mov").expect("write mov");
    std::fs::write(assets.join("tone.mp3"), b"mp3").expect("write mp3");
    std::fs::write(assets.join("tone.wav"), b"wav").expect("write wav");
    std::fs::write(assets.join("tone.ogg"), b"ogg").expect("write ogg");
    std::fs::write(assets.join("tone.m4a"), b"m4a").expect("write m4a");
    std::fs::write(assets.join("tone.flac"), b"flac").expect("write flac");
    std::fs::write(assets.join("doc.pdf"), b"%PDF-1.7").expect("write pdf");
    std::fs::write(assets.join("notes.md"), b"# hello").expect("write md");
    std::fs::write(assets.join("data.json"), b"{}").expect("write json");
    std::fs::write(assets.join("table.csv"), b"a,b\n1,2").expect("write csv");
    std::fs::write(assets.join("table.tsv"), b"a\tb\n1\t2").expect("write tsv");
    std::fs::write(assets.join("page.html"), b"<h1>hi</h1>").expect("write html");
    std::fs::write(assets.join("readme.txt"), b"hello").expect("write txt");

    let secret_file = outside.path().join("secret.txt");
    std::fs::write(&secret_file, b"top-secret").expect("write secret");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&secret_file, assets.join("escape-link.txt")).expect("symlink");

    let base = format!("/api/threads/{thread_id}/files/raw");

    // Missing auth -> 401.
    let (status, _, _) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=assets/sample.bin"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, 401);

    // Bearer auth + relative path.
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=assets/sample.bin"),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-type"), Some("application/octet-stream"));
    assert_eq!(header_value(&head, "accept-ranges"), Some("bytes"));
    assert_eq!(header_value(&head, "x-content-type-options"), Some("nosniff"));
    assert_eq!(bytes, raw_payload);

    // Query ?token= auth fallback.
    let (status, _, bytes) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=assets/sample.bin&token={token}"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(bytes, raw_payload);

    // Absolute in-workspace path is allowed.
    let abs_png = assets.join("diagram.png").to_string_lossy().replace('\\', "/");
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path={abs_png}&token={token}"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-type"), Some("image/png"));
    assert_eq!(bytes, b"\x89PNG\r\n\x1a\n");

    // MIME type detection table.
    let cases = [
        ("assets/photo.jpg", "image/jpeg"),
        ("assets/anim.gif", "image/gif"),
        ("assets/pic.webp", "image/webp"),
        ("assets/icon.svg", "image/svg+xml"),
        ("assets/fav.ico", "image/x-icon"),
        ("assets/clip.mp4", "video/mp4"),
        ("assets/clip.webm", "video/webm"),
        ("assets/clip.mov", "video/quicktime"),
        ("assets/tone.mp3", "audio/mpeg"),
        ("assets/tone.wav", "audio/wav"),
        ("assets/tone.ogg", "audio/ogg"),
        ("assets/tone.m4a", "audio/mp4"),
        ("assets/tone.flac", "audio/flac"),
        ("assets/doc.pdf", "application/pdf"),
        ("assets/notes.md", "text/markdown; charset=utf-8"),
        ("assets/data.json", "application/json; charset=utf-8"),
        ("assets/table.csv", "text/csv; charset=utf-8"),
        ("assets/table.tsv", "text/tab-separated-values; charset=utf-8"),
        ("assets/page.html", "text/html; charset=utf-8"),
        ("assets/readme.txt", "text/plain; charset=utf-8"),
    ];
    for (rel, expected_mime) in cases {
        let (status, head, _) = http_request_with_headers(
            addr,
            "GET",
            &format!("{base}?path={rel}"),
            &[("Authorization", &auth)],
            None,
        )
        .await;
        assert_eq!(status, 200, "failed for {rel}");
        assert_eq!(
            header_value(&head, "content-type"),
            Some(expected_mime),
            "wrong mime for {rel}"
        );
        assert_eq!(header_value(&head, "x-content-type-options"), Some("nosniff"));
    }

    // Range 206 & HEAD on raw files.
    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=assets/sample.bin"),
        &[("Authorization", &auth), ("Range", "bytes=3-7")],
        None,
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(header_value(&head, "content-range"), Some("bytes 3-7/16"));
    assert_eq!(bytes, b"DEFGH");

    let (status, head, bytes) = http_request_with_headers(
        addr,
        "HEAD",
        &format!("{base}?path=assets/sample.bin"),
        &[("Authorization", &auth), ("Range", "bytes=0-3")],
        None,
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(header_value(&head, "content-range"), Some("bytes 0-3/16"));
    assert!(bytes.is_empty());

    let (status, _, _) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=assets/sample.bin"),
        &[("Authorization", &auth), ("Range", "bytes=999-")],
        None,
    )
    .await;
    assert_eq!(status, 416);

    // Path traversal and escaping symlink -> 403.
    for forbidden in ["../secret.txt", "assets/../../etc/passwd"] {
        let (status, _, _) = http_request_with_headers(
            addr,
            "GET",
            &format!("{base}?path={forbidden}"),
            &[("Authorization", &auth)],
            None,
        )
        .await;
        assert_eq!(status, 403, "expected 403 for {forbidden}");
    }
    #[cfg(unix)]
    {
        let (status, _, _) = http_request_with_headers(
            addr,
            "GET",
            &format!("{base}?path=assets/escape-link.txt"),
            &[("Authorization", &auth)],
            None,
        )
        .await;
        assert_eq!(status, 403, "expected 403 for escaping symlink");
    }

    // Legitimate absolute local file outside workspaceRoot -> 200 OK with image/png and Range 206.
    let artifact_png = outside.path().join("verify-screenshot.png");
    let png_bytes = b"\x89PNG\r\n\x1a\nARTIFACTDATA";
    std::fs::write(&artifact_png, png_bytes).expect("write outside artifact png");
    let artifact_abs = artifact_png.to_string_lossy().replace('\\', "/");

    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path={artifact_abs}"),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "expected 200 for outside artifact PNG");
    assert_eq!(header_value(&head, "content-type"), Some("image/png"));
    assert_eq!(header_value(&head, "x-content-type-options"), Some("nosniff"));
    assert_eq!(bytes, png_bytes);

    let (status, head, bytes) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=file://{artifact_abs}"),
        &[("Authorization", &auth), ("Range", "bytes=8-15")],
        None,
    )
    .await;
    assert_eq!(status, 206, "expected 206 for file:// outside artifact Range");
    assert_eq!(header_value(&head, "content-range"), Some("bytes 8-15/20"));
    assert_eq!(bytes, b"ARTIFACT");

    // External absolute paths with `..`, UNC/network prefixes, or non-local file:// host -> 403.
    let outside_dir_slash = outside.path().to_string_lossy().replace('\\', "/");
    let traversal_abs = format!("{outside_dir_slash}/sub/../verify-screenshot.png");
    for forbidden_abs in [
        traversal_abs.as_str(),
        "//server/share/shot.png",
        "%5C%5Cserver%5Cshare%5Cshot.png",
        "file://evil.example/share/shot.png",
        "file:////server/share/shot.png",
    ] {
        let (status, _, _) = http_request_with_headers(
            addr,
            "GET",
            &format!("{base}?path={forbidden_abs}"),
            &[("Authorization", &auth)],
            None,
        )
        .await;
        assert_eq!(status, 403, "expected 403 for {forbidden_abs}");
    }

    // Server-internal DB, sidecars, lockfile, attachments, and secrets -> 403.
    let db_abs = workspace.path().join("cgear-test.db");
    let db_wal_abs = workspace.path().join("cgear-test.db-wal");
    let lock_abs = workspace.path().join("cgear.lock");
    let att_dir = workspace.path().join("attachments");
    std::fs::create_dir_all(&att_dir).expect("create attachments dir");
    let att_file = att_dir.join("blob.bin");
    std::fs::write(&att_file, b"secret-att").expect("write att");
    let secrets_dir = workspace.path().join("secrets");
    std::fs::create_dir_all(&secrets_dir).expect("create secrets dir");
    let secret_key = secrets_dir.join("key.pem");
    std::fs::write(&secret_key, b"secret-key").expect("write key");
    #[cfg(unix)]
    let db_symlink = {
        let link = outside.path().join("sneaky-db-link.png");
        std::os::unix::fs::symlink(&db_abs, &link).expect("db symlink");
        link
    };
    let mut internal_paths = vec![
        db_abs.to_string_lossy().replace('\\', "/"),
        db_wal_abs.to_string_lossy().replace('\\', "/"),
        lock_abs.to_string_lossy().replace('\\', "/"),
        att_file.to_string_lossy().replace('\\', "/"),
        secret_key.to_string_lossy().replace('\\', "/"),
        "cgear-test.db".to_owned(),
    ];
    #[cfg(unix)]
    internal_paths.push(db_symlink.to_string_lossy().replace('\\', "/"));

    for internal in &internal_paths {
        let (status, _, _) = http_request_with_headers(
            addr,
            "GET",
            &format!("{base}?path={internal}"),
            &[("Authorization", &auth)],
            None,
        )
        .await;
        assert_eq!(status, 403, "expected 403 for server-internal path {internal}");
    }

    // Absolute local text/markdown file via /files/read -> 200 OK; server-internal -> 403;
    // POST /files/write to external absolute path remains rejected.
    let artifact_md = outside.path().join("report.md");
    std::fs::write(&artifact_md, b"# External Report\nAll checks passed.\n").expect("write md");
    let artifact_md_abs = artifact_md.to_string_lossy().replace('\\', "/");
    let read_base = format!("/api/threads/{thread_id}/files/read");
    let (status, _, body) = http_request_with_headers(
        addr,
        "GET",
        &format!("{read_base}?path={artifact_md_abs}"),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "expected 200 for external /files/read: {}", String::from_utf8_lossy(&body));
    let content: Value = serde_json::from_slice(&body).expect("parse FileContent");
    assert_eq!(content["exists"], true);
    assert_eq!(content["content"], "# External Report\nAll checks passed.\n");
    assert_eq!(content["binary"], false);

    let (status, _, _) = http_request_with_headers(
        addr,
        "GET",
        &format!("{read_base}?path={}", db_abs.to_string_lossy().replace('\\', "/")),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 403, "expected 403 for server-internal /files/read");

    let (status, _, _) = http_request_with_headers(
        addr,
        "GET",
        &format!("{read_base}?path=//server/share/report.md"),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 403, "expected 403 for UNC /files/read");

    let (status, _, _) = http_request_with_headers(
        addr,
        "POST",
        &format!("/api/threads/{thread_id}/files/write"),
        &[("Authorization", &auth)],
        Some(&json!({
            "path": artifact_md_abs,
            "content": "should not be written",
        })),
    )
    .await;
    assert!(
        status == 400 || status == 403,
        "expected 400 or 403 for external /files/write, got {status}"
    );
    assert_eq!(
        std::fs::read_to_string(&artifact_md).expect("read md"),
        "# External Report\nAll checks passed.\n"
    );

    // Directory rejected with 400; missing in-workspace & missing outside files return 404.
    let (status, _, _) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=assets"),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 400);

    let (status, _, _) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path=assets/does-not-exist.png"),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 404);

    let missing_outside = outside.path().join("nope.png").to_string_lossy().replace('\\', "/");
    let (status, _, _) = http_request_with_headers(
        addr,
        "GET",
        &format!("{base}?path={missing_outside}"),
        &[("Authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(status, 404);

    server_handle.abort();
}
