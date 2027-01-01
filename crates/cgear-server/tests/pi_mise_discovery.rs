//! Integration tests verifying `cgear serve` discovers `mise`-installed Pi under minimal macOS
//! `PATH` environments without requiring an interactive shell or `.zprofile` edits.

use std::io::{BufRead as _, BufReader, Read as _, Write as _};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use cgear_contracts::RuntimeMode;
use cgear_core::Database;
use cgear_server::auth::{create_invite, default_scopes};
use serde_json::{Value, json};
use uuid::Uuid;

const CGEAR_BIN: &str = env!("CARGO_BIN_EXE_cgear");
const MINIMAL_MACOS_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

const FAKE_PI_SCRIPT: &str = r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.10.0"
  exit 0
fi
while IFS= read -r line; do
  id=${line#*\"id\":\"}
  id=${id%%\"*}
  case "$line" in
    *'"type":"get_state"'*)
      printf '{"id":"%s","type":"response","command":"get_state","success":true,"data":{"model":{"provider":"anthropic","id":"claude-test"},"thinkingLevel":"medium"}}\n' "$id"
      ;;
    *'"type":"get_available_models"'*)
      printf '{"id":"%s","type":"response","command":"get_available_models","success":true,"data":{"models":[{"provider":"anthropic","id":"claude-test","name":"Claude Test","reasoning":false,"contextWindow":200000}]}}\n' "$id"
      ;;
  esac
done
"#;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-{prefix}-{}", Uuid::new_v4()));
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

struct ChildGuard {
    child: Child,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self { child }
    }

    fn terminate(&mut self) {
        if let Ok(Some(_)) = self.child.try_wait() {
            return;
        }
        #[cfg(unix)]
        {
            let pid = self.child.id();
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .stderr(Stdio::null())
                .status();
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = self.child.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.terminate();
    }
}

#[cfg(unix)]
fn write_executable(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt as _;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create parent dir");
    }
    std::fs::write(path, body).expect("write script");
    let mut perms = std::fs::metadata(path).expect("stat script").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(path, perms).expect("chmod script");
}

fn spawn_minimal_server(home: &Path, data_dir: &Path) -> (ChildGuard, u16) {
    let mut child = Command::new(CGEAR_BIN)
        .env("HOME", home)
        .env("PATH", MINIMAL_MACOS_PATH)
        .env_remove("MISE_DATA_DIR")
        .env_remove("XDG_DATA_HOME")
        .env_remove("CGEAR_AGY_GEMINI_DIR")
        .args([
            "--data-dir",
            data_dir.to_str().expect("utf8 data dir"),
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--ready-json",
            "--allow-provider-path-refresh",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn cgear serve");

    let stdout = child.stdout.take().expect("capture stdout");
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        if reader.read_line(&mut line).is_ok() && !line.is_empty() {
            let _ = tx.send(line);
        }
    });

    let guard = ChildGuard::new(child);
    let ready_line = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("timed out waiting for --ready-json");
    let ready: Value = serde_json::from_str(ready_line.trim()).expect("parse ready json");
    let port = ready["port"].as_u64().expect("ready port") as u16;
    (guard, port)
}

fn http_json(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&Value>,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect server");
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .expect("set read timeout");

    let payload = body
        .map(|val| serde_json::to_string(val).expect("serialize json body"))
        .unwrap_or_default();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n"
    );
    if let Some(tok) = token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    req.push_str(&payload);
    stream.write_all(req.as_bytes()).expect("write request");

    let mut resp = String::new();
    stream.read_to_string(&mut resp).expect("read response");
    let (headers, resp_body) = resp.split_once("\r\n\r\n").expect("split HTTP response");
    let status_line = headers.lines().next().expect("HTTP status line");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .expect("HTTP status code")
        .parse()
        .expect("parse status code");
    let json_val = serde_json::from_str(resp_body)
        .unwrap_or_else(|err| panic!("response was not JSON ({err}): {resp_body}"));
    (status, json_val)
}

fn pair_admin_token(data_dir: &Path, port: u16) -> String {
    let mut db = Database::open(&data_dir.join("cgear.db")).expect("open db");
    let invite = create_invite(
        &mut db,
        Some("integration-test".to_owned()),
        default_scopes(),
        RuntimeMode::FullAccess,
        600,
    )
    .expect("create invite");
    drop(db);

    let (status, body) = http_json(
        port,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({
            "code": invite.code,
            "deviceLabel": "test-client",
        })),
    );
    assert_eq!(status, 200, "pairing exchange failed: {body}");
    body["accessToken"].as_str().expect("accessToken").to_owned()
}

fn wait_for_pi_descriptor(port: u16, token: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let (status, providers) = http_json(port, "GET", "/api/providers", Some(token), None);
        assert_eq!(status, 200, "GET /api/providers failed: {providers}");
        if let Some(pi) = providers
            .as_array()
            .and_then(|arr| arr.iter().find(|p| p["instanceId"] == "pi"))
            && pi["status"]["type"] != "starting"
        {
            return pi.clone();
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for Pi descriptor; last response: {providers}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(unix)]
#[test]
fn serve_discovers_pi_via_mise_shim_with_minimal_macos_path() {
    let root = TempDir::new("pi-mise-discovery");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data dir");

    let shim_pi = home.join(".local/share/mise/shims/pi");
    write_executable(&shim_pi, FAKE_PI_SCRIPT);

    let (mut guard, port) = spawn_minimal_server(&home, &data_dir);
    let token = pair_admin_token(&data_dir, port);

    let pi = wait_for_pi_descriptor(port, &token);
    assert_eq!(pi["status"]["type"], "ready", "unexpected Pi status: {pi}");
    let models = pi["models"].as_array().expect("models array");
    assert!(
        models.iter().any(|m| m["id"] == "anthropic/claude-test"),
        "expected fake model in {models:?}"
    );

    // Configuring a missing explicit Pi binary path and refreshing surfaces a clear error.
    let missing_pi = root.path().join("missing/pi");
    let (put_status, put_body) = http_json(
        port,
        "PUT",
        "/api/settings",
        Some(&token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true,
                    "command": missing_pi.display().to_string()
                }
            }
        })),
    );
    assert_eq!(put_status, 200, "PUT /api/settings failed: {put_body}");

    let (refresh_status, refresh_body) =
        http_json(port, "POST", "/api/providers/pi/refresh", Some(&token), None);
    assert_eq!(refresh_status, 400, "expected 400 refresh failure: {refresh_body}");
    let err_msg = refresh_body.to_string();
    assert!(
        err_msg.contains("could not locate Pi"),
        "expected 'could not locate Pi' in {err_msg}"
    );
    assert!(
        err_msg.contains(&missing_pi.display().to_string()),
        "expected missing path in {err_msg}"
    );

    // `cgear doctor --json` uses the same mise shim discovery under minimal PATH.
    let doctor_out = Command::new(CGEAR_BIN)
        .env("HOME", &home)
        .env("PATH", MINIMAL_MACOS_PATH)
        .env_remove("MISE_DATA_DIR")
        .env_remove("XDG_DATA_HOME")
        .args(["--data-dir", data_dir.to_str().unwrap(), "doctor", "--json"])
        .output()
        .expect("run cgear doctor");
    let doctor_json: Value = serde_json::from_slice(&doctor_out.stdout)
        .expect("parse doctor json");
    let pi_check = doctor_json["checks"]
        .as_array()
        .and_then(|checks| checks.iter().find(|c| c["id"] == "providers"))
        .and_then(|c| c["details"]["providers"].as_array())
        .and_then(|arr| arr.iter().find(|p| p["id"] == "pi"))
        .expect("pi doctor entry");
    // In doctor we saved missing_pi above, so clear it first via settings DB or assert it reflects custom path.
    assert_eq!(pi_check["configured"], true);
    assert_eq!(pi_check["found"], false);

    // Clear providers.pi.command and verify doctor discovers the mise shim directly.
    let (clear_status, _) = http_json(
        port,
        "PUT",
        "/api/settings",
        Some(&token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true,
                    "command": Value::Null
                }
            }
        })),
    );
    assert_eq!(clear_status, 200);
    let doctor_out2 = Command::new(CGEAR_BIN)
        .env("HOME", &home)
        .env("PATH", MINIMAL_MACOS_PATH)
        .env_remove("MISE_DATA_DIR")
        .env_remove("XDG_DATA_HOME")
        .args(["--data-dir", data_dir.to_str().unwrap(), "doctor", "--json"])
        .output()
        .expect("run cgear doctor");
    let doctor_json2: Value = serde_json::from_slice(&doctor_out2.stdout)
        .expect("parse doctor json");
    let pi_check2 = doctor_json2["checks"]
        .as_array()
        .and_then(|checks| checks.iter().find(|c| c["id"] == "providers"))
        .and_then(|c| c["details"]["providers"].as_array())
        .and_then(|arr| arr.iter().find(|p| p["id"] == "pi"))
        .expect("pi doctor entry");
    assert_eq!(pi_check2["found"], true, "expected doctor to find pi shim: {pi_check2}");
    assert_eq!(
        pi_check2["resolvedPath"].as_str(),
        Some(shim_pi.to_str().unwrap())
    );

    guard.terminate();
}

#[cfg(unix)]
#[test]
fn serve_reports_clear_error_with_checked_paths_when_pi_absent() {
    let host_has_pi_in_minimal_path = MINIMAL_MACOS_PATH
        .split(':')
        .any(|dir| Path::new(dir).join("pi").is_file());
    if host_has_pi_in_minimal_path {
        return;
    }

    let root = TempDir::new("pi-mise-missing");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&home).expect("create home dir");
    std::fs::create_dir_all(&data_dir).expect("create data dir");

    let (mut guard, port) = spawn_minimal_server(&home, &data_dir);
    let token = pair_admin_token(&data_dir, port);

    let pi = wait_for_pi_descriptor(port, &token);
    assert_eq!(pi["status"]["type"], "error", "expected error status: {pi}");
    let msg = pi["status"]["message"].as_str().expect("error message");
    assert!(
        msg.contains("could not locate Pi"),
        "expected 'could not locate Pi' in {msg}"
    );
    assert!(
        msg.contains("PATH (/usr/bin:/bin:/usr/sbin:/sbin)"),
        "expected checked PATH in {msg}"
    );
    assert!(
        msg.contains(
            &home
                .join(".local/share/mise/shims/pi")
                .display()
                .to_string()
        ),
        "expected checked mise shim path in {msg}"
    );

    guard.terminate();
}
