use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, ChatAttachment, CommandId, CreationSource, InteractionMode, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderInstanceId, RunId, RuntimeMode, ThreadId,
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

async fn http_request_raw(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, String, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let body_text = body.map(|value| value.to_string());
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: */*\r\n"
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

#[tokio::test]
async fn attachments_upload_download_and_sqlite_offload() {
    let temp = TempDir::new("cgear-attachments-it");
    let db_path = temp.path().join("cgear.db");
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
            Some("attachments-test".to_owned()),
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
        temp.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    // Pair to obtain a bearer token.
    let (status, _, body) = http_request_raw(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({
            "code": invite.code,
            "deviceLabel": "test-client",
        })),
    )
    .await;
    assert_eq!(status, 200);
    let paired: Value = serde_json::from_slice(&body).expect("parse pairing response");
    let token = paired["accessToken"].as_str().expect("accessToken");

    // 1x1 transparent PNG bytes.
    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let expected_bytes = cgear_core::attachments::base64_decode(png_b64).expect("decode png");

    // Upload via POST /api/attachments.
    let (status, _, body) = http_request_raw(
        addr,
        "POST",
        "/api/attachments",
        Some(token),
        Some(&json!({
            "name": "pixel.png",
            "mimeType": "image/png",
            "dataBase64": format!("data:image/png;base64,{png_b64}"),
        })),
    )
    .await;
    assert_eq!(status, 200, "upload failed: {}", String::from_utf8_lossy(&body));
    let uploaded: ChatAttachment = serde_json::from_slice(&body).expect("parse ChatAttachment");
    assert!(uploaded.id.starts_with("att-"));
    assert_eq!(uploaded.name, "pixel.png");
    assert_eq!(uploaded.mime_type, "image/png");
    assert!(uploaded.data_base64.is_none());
    assert_eq!(uploaded.size_bytes, Some(expected_bytes.len() as u64));

    // Verify file exists on disk under `<temp>/attachments/`.
    let expected_file = temp
        .path()
        .join("attachments")
        .join(format!("{}.png", uploaded.id));
    assert!(expected_file.is_file(), "attachment file missing on disk");

    // Download via Bearer header.
    let (status, head, bytes) = http_request_raw(
        addr,
        "GET",
        &format!("/api/attachments/{}", uploaded.id),
        Some(token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert!(head.to_ascii_lowercase().contains("content-type: image/png"));
    assert!(head.to_ascii_lowercase().contains("cache-control: private"));
    assert_eq!(bytes, expected_bytes);

    // Download via ?token= query param (used by browser <img src="...">).
    let (status, _, bytes) = http_request_raw(
        addr,
        "GET",
        &format!("/api/attachments/{}?token={token}", uploaded.id),
        None,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(bytes, expected_bytes);

    // Auth & validation guards.
    let (status, _, _) =
        http_request_raw(addr, "GET", &format!("/api/attachments/{}", uploaded.id), None, None)
            .await;
    assert_eq!(status, 401);

    let (status, _, _) =
        http_request_raw(addr, "GET", "/api/attachments/not-found-id-png", Some(token), None).await;
    assert_eq!(status, 404);

    let (status, _, _) =
        http_request_raw(addr, "GET", "/api/attachments/.bad-id", Some(token), None).await;
    assert_eq!(status, 400);

    // Dispatch RunSendMessage with inline base64 -> offloaded to disk, never stored in SQLite!
    let project_id = ProjectId::generate();
    let thread_id = ThreadId::generate();
    let run_id = RunId::generate();
    let model_selection = ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    };
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "demo".to_owned(),
            workspace_root: temp.path().to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection.clone()),
        })
        .await
        .expect("project create");
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "att-thread".to_owned(),
            model_selection: model_selection.clone(),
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
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: "check this screenshot".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: Some(model_selection),
            queue_if_running: true,
            fresh_context: false,
            restart_active: false,
            attachments: vec![ChatAttachment {
                id: "inline-1".to_owned(),
                name: "inline.png".to_owned(),
                mime_type: "image/png".to_owned(),
                data_base64: Some(png_b64.to_owned()),
                file_path: None,
                size_bytes: None,
            }],
            output_schema: None,
        })
        .await
        .expect("send message");

    // Inspect raw SQLite column to prove no base64 blob was persisted.
    let raw_json: String = {
        let db = orchestrator.db().lock().expect("db lock");
        db.connection()
            .query_row(
                "SELECT attachments_json FROM runs WHERE id = ?1",
                [run_id.as_str()],
                |row| row.get(0),
            )
            .expect("query runs.attachments_json")
    };
    assert!(
        !raw_json.contains("dataBase64"),
        "runs.attachments_json must not store inline base64: {raw_json}"
    );
    let stored_attachments: Vec<ChatAttachment> =
        serde_json::from_str(&raw_json).expect("parse stored attachments");
    assert_eq!(stored_attachments.len(), 1);
    assert!(stored_attachments[0].data_base64.is_none());
    assert!(stored_attachments[0].id.starts_with("att-"));

    // Verify the offloaded attachment is fetchable via GET /api/attachments/{id}.
    let (status, _, bytes) = http_request_raw(
        addr,
        "GET",
        &format!("/api/attachments/{}", stored_attachments[0].id),
        Some(token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(bytes, expected_bytes);

    server_handle.abort();
}
