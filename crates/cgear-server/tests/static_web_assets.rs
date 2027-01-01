use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::{AppState, start_server};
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

async fn http_get(
    addr: SocketAddr,
    path: &str,
    accept_encoding: Option<&str>,
) -> (u16, String, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let mut req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    if let Some(ae) = accept_encoding {
        req.push_str(&format!("Accept-Encoding: {ae}\r\n"));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.expect("write req");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read resp");
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("header separator");
    let head = String::from_utf8_lossy(&buf[..split]).into_owned();
    let body = buf[split + 4..].to_vec();
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .expect("status");
    (status, head, body)
}

fn header_value<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().skip(1).find_map(|line| {
        let (k, v) = line.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then_some(v.trim())
    })
}

async fn spawn_with_web_dir(temp_root: &Path, web_dir: PathBuf) -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let db = Database::open_in_memory().expect("in-memory db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator,
        registry,
        addr,
        temp_root.join("worktrees"),
    )
    .with_web_dir(Some(web_dir));
    let handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });
    (addr, handle)
}

#[tokio::test]
async fn static_assets_serve_precompressed_br_gz_and_identity() {
    let temp = TempDir::new("cgear-static-assets");
    let web_dir = temp.path().join("web");
    std::fs::create_dir_all(&web_dir).expect("create web dir");

    let raw_wasm = b"fake-raw-wasm-bytes-for-content-negotiation".to_vec();
    let br_wasm = b"precompressed-br-wasm-sentinel-payload".to_vec();
    let gz_wasm = b"precompressed-gz-wasm-sentinel-payload".to_vec();
    std::fs::write(web_dir.join("nsh.test.wasm"), &raw_wasm).expect("write raw wasm");
    std::fs::write(web_dir.join("nsh.test.wasm.br"), &br_wasm).expect("write br wasm");
    std::fs::write(web_dir.join("nsh.test.wasm.gz"), &gz_wasm).expect("write gz wasm");

    // Also place a symlinked .br outside web_dir to verify containment.
    let outside = temp.path().join("secret.br");
    std::fs::write(&outside, b"outside-secret").expect("write outside");
    std::fs::write(web_dir.join("escape.png"), b"raw-png-bytes").expect("write png");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, web_dir.join("escape.png.br")).expect("symlink");

    let (addr, server_handle) = spawn_with_web_dir(temp.path(), web_dir).await;

    // 1. Standard browser header prefers precompressed .br with original MIME type and exact bytes.
    let (status, head, body) = http_get(addr, "/nsh.test.wasm", Some("gzip, deflate, br, zstd")).await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-encoding"), Some("br"));
    assert_eq!(header_value(&head, "content-type"), Some("application/wasm"));
    assert_eq!(header_value(&head, "vary"), Some("Accept-Encoding"));
    assert_eq!(
        header_value(&head, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(body, br_wasm, "CompressionLayer must not re-encode precompressed .br bytes");

    // 2. Explicit br;q=0 exclusion falls back to .gz.
    let (status, head, body) = http_get(addr, "/nsh.test.wasm", Some("br;q=0, gzip;q=0.8")).await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-encoding"), Some("gzip"));
    assert_eq!(header_value(&head, "content-type"), Some("application/wasm"));
    assert_eq!(header_value(&head, "vary"), Some("Accept-Encoding"));
    assert_eq!(body, gz_wasm);

    // 3. Higher quality for gzip overrides br.
    let (status, head, body) = http_get(addr, "/nsh.test.wasm", Some("br;q=0.2, gzip;q=0.9")).await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-encoding"), Some("gzip"));
    assert_eq!(body, gz_wasm);

    // 4. Wildcard with explicit br;q=0 must still exclude br.
    let (status, head, body) = http_get(addr, "/nsh.test.wasm", Some("br;q=0, *;q=1")).await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-encoding"), Some("gzip"));
    assert_eq!(body, gz_wasm);

    // 5. Identity / no Accept-Encoding serves raw uncompressed file with Vary: Accept-Encoding.
    let (status, head, body) = http_get(addr, "/nsh.test.wasm", None).await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-encoding"), None);
    assert_eq!(header_value(&head, "content-type"), Some("application/wasm"));
    assert_eq!(header_value(&head, "vary"), Some("Accept-Encoding"));
    assert_eq!(body, raw_wasm);

    // 6. Both br and gzip excluded serves raw bytes.
    let (status, head, body) = http_get(addr, "/nsh.test.wasm", Some("br;q=0, gzip;q=0")).await;
    assert_eq!(status, 200);
    assert_eq!(header_value(&head, "content-encoding"), None);
    assert_eq!(body, raw_wasm);

    // 7. Symlinked .br escaping web_dir is ignored and raw asset is served.
    #[cfg(unix)]
    {
        let (status, head, body) = http_get(addr, "/escape.png", Some("br")).await;
        assert_eq!(status, 200);
        assert_eq!(header_value(&head, "content-encoding"), None);
        assert_eq!(header_value(&head, "content-type"), Some("image/png"));
        assert_eq!(body, b"raw-png-bytes");
    }

    server_handle.abort();
}

#[tokio::test]
async fn index_html_sets_no_cache_and_injects_csp_safe_splash() {
    let temp = TempDir::new("cgear-static-index");
    let web_dir = temp.path().join("web");
    std::fs::create_dir_all(&web_dir).expect("create web dir");

    let index_html = r#"<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><link rel="stylesheet" href="nsh-page.test.css"></head>
<body>
<div id="app"></div>
<div id="status" role="status" aria-live="polite"><div class="spinner" aria-label="Loading"></div></div>
<noscript><div id="nojs">c-gear needs JavaScript.</div></noscript>
</body>
</html>"#;
    std::fs::write(web_dir.join("index.html"), index_html).expect("write index.html");
    // Precompressed sibling for index.html must not bypass no-cache splash injection.
    std::fs::write(web_dir.join("index.html.br"), b"stale-br-index").expect("write index.html.br");

    let (addr, server_handle) = spawn_with_web_dir(temp.path(), web_dir).await;
    let (status, head, body) = http_get(addr, "/", Some("identity")).await;
    assert_eq!(status, 200);
    assert_eq!(
        header_value(&head, "content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        header_value(&head, "cache-control"),
        Some("no-cache, no-store, must-revalidate")
    );
    assert_eq!(header_value(&head, "vary"), Some("Accept-Encoding"));
    let html = String::from_utf8(body).expect("utf-8 html");
    assert!(html.contains(r#"<div id="app"></div>"#));
    assert!(html.contains(r#"<div id="status" role="status" aria-live="polite">"#));
    assert!(html.contains("c-gear"));
    assert!(html.contains("<svg "));
    assert!(!html.contains("<style"), "splash must stay CSP style-src 'self' safe");
    assert!(!html.contains("style="), "splash must avoid inline style attributes");
    assert!(!html.contains("stale-br-index"));

    server_handle.abort();
}

#[tokio::test]
async fn static_assets_reflect_disk_updates_and_deletions_without_restart() {
    let temp = TempDir::new("cgear-static-repackage");
    let web_dir = temp.path().join("web");
    std::fs::create_dir_all(&web_dir).expect("create web dir");

    std::fs::write(web_dir.join("index.html"), "<!doctype html><title>v1</title>")
        .expect("write index v1");
    std::fs::write(web_dir.join("app.js"), "export const version = 'v1';")
        .expect("write app.js v1");

    let (addr, server_handle) = spawn_with_web_dir(temp.path(), web_dir.clone()).await;

    // Warm caches for index.html, SPA route, and static asset.
    let (status, _, body) = http_get(addr, "/", None).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"<!doctype html><title>v1</title>");

    let (status, _, body) = http_get(addr, "/settings", None).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"<!doctype html><title>v1</title>");

    let (status, _, body) = http_get(addr, "/app.js", None).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"export const version = 'v1';");

    // Overwrite index.html with identical byte length (fresh read must reflect immediately).
    std::fs::write(web_dir.join("index.html"), "<!doctype html><title>v2</title>")
        .expect("write index v2");
    let (status, _, body) = http_get(addr, "/", None).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"<!doctype html><title>v2</title>");
    let (status, _, body) = http_get(addr, "/settings", None).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"<!doctype html><title>v2</title>");

    // Overwrite static asset with new content (length change + mtime change).
    std::fs::write(
        web_dir.join("app.js"),
        "export const version = 'v2-repackaged';",
    )
    .expect("write app.js v2");
    let (status, _, body) = http_get(addr, "/app.js", None).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"export const version = 'v2-repackaged';");

    // Replace static asset via atomic rename with identical length (inode change on Unix).
    let tmp_js = web_dir.join("app.js.tmp");
    std::fs::write(&tmp_js, "export const version = 'v3-atomic-ren';").expect("write tmp js");
    std::fs::rename(&tmp_js, web_dir.join("app.js")).expect("rename tmp js");
    let (status, _, body) = http_get(addr, "/app.js", None).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"export const version = 'v3-atomic-ren';");

    // Deleting a cached static asset must evict it and return 404.
    std::fs::remove_file(web_dir.join("app.js")).expect("remove app.js");
    let (status, _, _) = http_get(addr, "/app.js", None).await;
    assert_eq!(status, 404);

    server_handle.abort();
}

#[tokio::test]
async fn cached_index_follows_atomic_repackage_and_preserves_spa_resolution() {
    let temp = TempDir::new("cgear-static-index");
    let web = temp.path().join("web");
    std::fs::create_dir_all(&web).unwrap();
    std::fs::write(web.join("index.html"), "<title>v1</title>").unwrap();
    let (addr, server) = spawn_with_web_dir(temp.path(), web.clone()).await;

    for path in ["/", "/index.html", "/settings"] {
        let (status, headers, body) = http_get(addr, path, None).await;
        assert_eq!(status, 200);
        assert_eq!(
            header_value(&headers, "cache-control"),
            Some("no-cache, no-store, must-revalidate")
        );
        assert_eq!(body, b"<title>v1</title>");
    }
    std::fs::write(web.join("new.html"), "<title>v2</title>").unwrap();
    std::fs::rename(web.join("new.html"), web.join("index.html")).unwrap();
    std::fs::write(web.join("settings"), "real asset").unwrap();
    assert_eq!(http_get(addr, "/", None).await.2, b"<title>v2</title>");
    assert_eq!(http_get(addr, "/settings", None).await.2, b"real asset");
    std::fs::remove_file(web.join("index.html")).unwrap();
    assert_eq!(http_get(addr, "/", None).await.0, 404);
    server.abort();
}
