//! End-to-end tests for the real `cgear` CLI binary in headless mode.
//!
//! All tests use isolated temporary directories, fake provider executables,
//! and self-started loopback server PIDs only. No live service or database is touched.

use std::collections::BTreeMap;
use std::io::{Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use cgear_contracts::{
    EnvironmentDescriptor, IsoDateTime, McpServerConfig, McpTransport, PairingExchangeRequest,
    ProjectId, RuntimeMode, ServerSettings, WorkspaceMode,
};
use cgear_core::{Database, ProjectionStore, SettingsStore};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

const CGEAR_BIN: &str = env!("CARGO_BIN_EXE_cgear");

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-cli-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        #[cfg(unix)]
        restore_writable_recursive(&self.path);
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(unix)]
fn restore_writable_recursive(dir: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        if meta.is_dir() {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(dir, perms);
            if let Ok(entries) = std::fs::read_dir(dir) {
                for entry in entries.flatten() {
                    restore_writable_recursive(&entry.path());
                }
            }
        } else if meta.is_file() {
            let mut perms = meta.permissions();
            perms.set_mode(0o644);
            let _ = std::fs::set_permissions(dir, perms);
        }
    }
}

struct ChildGuard {
    child: Option<Child>,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn id(&self) -> u32 {
        self.child.as_ref().expect("child present").id()
    }

    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child.as_mut().expect("child present").try_wait()
    }

    /// Sends SIGTERM strictly to this self-started child PID and waits for exit.
    fn terminate_gracefully(&mut self, timeout: Duration) -> std::process::ExitStatus {
        let Some(mut child) = self.child.take() else {
            panic!("child already terminated");
        };
        let pid = child.id();
        #[cfg(unix)]
        {
            let _ = Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
        #[cfg(not(unix))]
        {
            let _ = child.kill();
        }
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = child.try_wait().expect("try_wait child") {
                return status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                return child.wait().expect("wait killed child");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            if let Ok(None) = child.try_wait() {
                let pid = child.id();
                #[cfg(unix)]
                {
                    let _ = Command::new("kill")
                        .args(["-TERM", &pid.to_string()])
                        .status();
                }
                let deadline = Instant::now() + Duration::from_secs(3);
                while Instant::now() < deadline {
                    if let Ok(Some(_)) = child.try_wait() {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn base_cmd(home: &Path) -> Command {
    let mut cmd = Command::new(CGEAR_BIN);
    cmd.env("HOME", home)
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .env_remove("CGEAR_AGY_GEMINI_DIR");
    cmd
}

fn run_cli(home: &Path, args: &[&str], path_override: Option<&Path>) -> Output {
    let mut cmd = base_cmd(home);
    cmd.args(args);
    if let Some(path_dir) = path_override {
        cmd.env("PATH", path_dir);
    }
    cmd.output().expect("execute cgear CLI")
}

fn write_fake_executable(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, "#!/bin/sh\necho \"fake-$0 0.0.0\"\n").expect("write fake cli");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mut perms = std::fs::metadata(&path).expect("stat fake cli").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod fake cli");
    }
    path
}

fn sha256_file(path: &Path) -> String {
    let bytes = std::fs::read(path).expect("read file for sha256");
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    hex::encode(hasher.finalize())
}

fn list_dir_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .expect("read dir")
        .map(|entry| entry.expect("dir entry").file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn checkpoint_and_close(db: Database) {
    let _ = db
        .connection()
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    drop(db);
}

fn parse_json(bytes: &[u8], label: &str) -> Value {
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(&text)
        .unwrap_or_else(|err| panic!("{label} stdout was not valid JSON ({err}):\n{text}"))
}

fn pick_free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().expect("local addr").port()
}

fn wait_for_environment_http(guard: &mut ChildGuard, port: u16, timeout: Duration) -> Value {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(status) = guard.try_wait().expect("poll child status") {
            panic!("cgear serve exited prematurely (pid={}) with {status}", guard.id());
        }
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let req = format!(
                "GET /api/environment HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(req.as_bytes()).is_ok() {
                let mut resp = String::new();
                if stream.read_to_string(&mut resp).is_ok()
                    && resp.starts_with("HTTP/1.1 200")
                    && let Some((_, body)) = resp.split_once("\r\n\r\n")
                    && let Ok(json) = serde_json::from_str::<Value>(body)
                {
                    return json;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for headless cgear serve on 127.0.0.1:{port}");
}

#[test]
fn cli_help_and_argument_errors_exit_2() {
    let home = TempDir::new("help-args");

    let root_help = run_cli(home.path(), &["--help"], None);
    assert_eq!(root_help.status.code(), Some(0));
    let root_stdout = String::from_utf8_lossy(&root_help.stdout);
    assert!(root_stdout.contains("doctor"), "root help must list doctor:\n{root_stdout}");
    assert!(root_stdout.contains("Exit codes:"), "root help must document exit codes:\n{root_stdout}");

    let doctor_help = run_cli(home.path(), &["doctor", "--help"], None);
    assert_eq!(doctor_help.status.code(), Some(0));
    let doctor_stdout = String::from_utf8_lossy(&doctor_help.stdout);
    assert!(doctor_stdout.contains("--json"));
    assert!(doctor_stdout.contains("--strict"));

    let status_help = run_cli(home.path(), &["status", "--help"], None);
    assert_eq!(status_help.status.code(), Some(0));

    for bad_args in [
        &["no-such-command"][..],
        &["doctor", "--fix"][..],
        &["doctor", "--bogus-flag"][..],
        &["invite", "--max-permission", "root-everything"][..],
        &["invite", "--ttl-secs", "0"][..],
        &["invite", "--read-only-with-terminals", "--max-permission", "full-access"][..],
        &["invite", "--ttl-secs", "2592001"][..],
        &["invite", "--host", "0.0.0.0"][..],
        &["invite", "--host", "::"][..],
        &["invite", "--host", "http://192.0.2.10"][..],
        &["invite", "--port", "0"][..],
        &["revoke"][..],
    ] {
        let out = run_cli(home.path(), bad_args, None);
        assert_eq!(
            out.status.code(),
            Some(2),
            "expected exit code 2 for args {bad_args:?}, got {:?}\nstderr: {}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(out.stdout.is_empty(), "usage errors must not pollute stdout for {bad_args:?}");
        assert!(!out.stderr.is_empty(), "usage errors must explain failure on stderr for {bad_args:?}");
    }
}

#[test]
fn missing_data_dir_and_db_are_not_created_by_status_doctor_or_revoke() {
    let root = TempDir::new("missing");
    let home = root.path().join("home");
    std::fs::create_dir_all(&home).expect("create home");
    let missing_data_dir = root.path().join("does-not-exist");
    let missing_str = missing_data_dir.to_str().expect("utf8 path");
    let empty_bin = root.path().join("empty-bin");
    std::fs::create_dir_all(&empty_bin).expect("create empty bin");

    let status_text = run_cli(&home, &["--data-dir", missing_str, "status"], Some(&empty_bin));
    assert_eq!(status_text.status.code(), Some(1));
    assert!(!status_text.stderr.is_empty());
    assert!(!missing_data_dir.exists(), "status must not create missing data_dir");

    let status_json_out = run_cli(
        &home,
        &["--data-dir", missing_str, "status", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(status_json_out.status.code(), Some(1));
    assert!(status_json_out.stderr.is_empty());
    let status_json = parse_json(&status_json_out.stdout, "status --json missing");
    assert_eq!(status_json["ok"], false);
    assert_eq!(status_json["exitCode"], 1);
    assert_eq!(status_json["error"]["code"], "database_missing");
    assert!(!missing_data_dir.exists(), "status --json must not create missing data_dir");

    let doctor_text = run_cli(&home, &["--data-dir", missing_str, "doctor"], Some(&empty_bin));
    assert_eq!(doctor_text.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&doctor_text.stdout).contains("FAIL"));
    assert!(!missing_data_dir.exists(), "doctor must not create missing data_dir");

    let doctor_json_out = run_cli(
        &home,
        &["--data-dir", missing_str, "doctor", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(doctor_json_out.status.code(), Some(1));
    assert!(doctor_json_out.stderr.is_empty());
    let doctor_json = parse_json(&doctor_json_out.stdout, "doctor --json missing");
    assert_eq!(doctor_json["ok"], false);
    assert_eq!(doctor_json["status"], "fail");
    assert_eq!(doctor_json["readOnly"], true);
    assert_eq!(doctor_json["exitCode"], 1);
    assert_eq!(doctor_json["runtime"]["headless"], true);
    assert_eq!(doctor_json["runtime"]["displayPresent"], false);
    assert_eq!(doctor_json["runtime"]["waylandDisplayPresent"], false);
    assert!(
        doctor_json["checks"]
            .as_array()
            .expect("checks array")
            .iter()
            .any(|c| c["id"] == "data_dir" && c["status"] == "fail")
    );
    assert!(!missing_data_dir.exists(), "doctor --json must not create missing data_dir");

    let revoke_out = run_cli(
        &home,
        &["--data-dir", missing_str, "revoke", "sess_missing"],
        Some(&empty_bin),
    );
    assert_eq!(revoke_out.status.code(), Some(1));
    assert!(!missing_data_dir.exists(), "revoke must not create missing data_dir");
}

#[test]
fn headless_serve_starts_without_display_and_responds_to_doctor_and_status() {
    let root = TempDir::new("serve-headless");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    let project_dir = root.path().join("project");
    let bin_dir = root.path().join("bin");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&project_dir).expect("create project");
    std::fs::create_dir_all(&bin_dir).expect("create bin");

    let fake_pi = write_fake_executable(&bin_dir, "pi");
    let fake_codex = write_fake_executable(&bin_dir, "codex");
    let fake_agy = write_fake_executable(&bin_dir, "agy");

    let port = pick_free_port();
    let mut cmd = base_cmd(&home);
    cmd.args([
        "--data-dir",
        data_dir.to_str().expect("data dir"),
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        &port.to_string(),
        "--name",
        "Headless CLI Test",
        "--project",
        project_dir.to_str().expect("project dir"),
        "--pi-bin",
        fake_pi.to_str().expect("pi bin"),
        "--codex-bin",
        fake_codex.to_str().expect("codex bin"),
        "--agy-bin",
        fake_agy.to_str().expect("agy bin"),
    ])
    .env("PATH", &bin_dir)
    .stdout(Stdio::null())
    .stderr(Stdio::piped());

    let mut guard = ChildGuard::new(cmd.spawn().expect("spawn headless cgear serve"));
    let env_descriptor = wait_for_environment_http(&mut guard, port, Duration::from_secs(10));
    assert_eq!(env_descriptor["name"], "Headless CLI Test");

    let status_out = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().expect("data dir"),
            "status",
            "--json",
        ],
        Some(&bin_dir),
    );
    assert_eq!(
        status_out.status.code(),
        Some(0),
        "status stderr: {}",
        String::from_utf8_lossy(&status_out.stderr)
    );
    let status_json = parse_json(&status_out.stdout, "status --json live");
    assert_eq!(status_json["ok"], true);
    assert_eq!(status_json["environment"]["initialized"], true);
    assert_eq!(status_json["environment"]["name"], "Headless CLI Test");
    assert_eq!(status_json["database"]["readOnly"], true);
    assert_eq!(status_json["projects"].as_array().expect("projects").len(), 1);

    let doctor_out = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().expect("data dir"),
            "doctor",
            "--json",
            "--strict",
        ],
        Some(&bin_dir),
    );
    assert_eq!(
        doctor_out.status.code(),
        Some(0),
        "doctor --strict output:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&doctor_out.stdout),
        String::from_utf8_lossy(&doctor_out.stderr)
    );
    let doctor_json = parse_json(&doctor_out.stdout, "doctor --json --strict live");
    assert_eq!(doctor_json["ok"], true);
    assert_eq!(doctor_json["status"], "ok");
    assert_eq!(doctor_json["readOnly"], true);
    assert_eq!(doctor_json["runtime"]["headless"], true);
    assert_eq!(doctor_json["summary"]["warnings"], 0);
    assert_eq!(doctor_json["summary"]["failures"], 0);
    let layerfs_check = doctor_json["checks"]
        .as_array()
        .expect("checks array")
        .iter()
        .find(|c| c["id"] == "layerfs_backend")
        .expect("layerfs_backend check present");
    assert_eq!(layerfs_check["status"], "ok");
    assert_eq!(layerfs_check["details"]["optional"], true);

    let exit = guard.terminate_gracefully(Duration::from_secs(5));
    assert!(
        exit.success(),
        "expected graceful exit on SIGTERM for self-started server, got {exit}"
    );
}

#[test]
fn doctor_and_status_do_not_modify_db_and_redact_secrets() {
    let root = TempDir::new("secrets-ro");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    let project_dir = root.path().join("project");
    let bin_dir = root.path().join("bin");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    std::fs::create_dir_all(&project_dir).expect("create project");
    std::fs::create_dir_all(&bin_dir).expect("create bin");
    write_fake_executable(&bin_dir, "pi");
    write_fake_executable(&bin_dir, "codex");
    write_fake_executable(&bin_dir, "agy");

    let db_path = data_dir.join("cgear.db");
    let mut db = Database::open(&db_path).expect("open db");
    let meta = ProjectionStore::get_or_init_environment_meta(db.connection(), "Secret Redact Env")
        .expect("init env meta");

    // Seed project.
    db.connection()
        .execute(
            "INSERT INTO projects (id, title, workspace_root, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)",
            rusqlite::params![
                ProjectId::generate().as_str(),
                "Proj",
                project_dir.to_str().expect("project str"),
                IsoDateTime::now().as_str(),
            ],
        )
        .expect("insert project");

    // Seed pairing invite + exchanged session (token and hashes must never leak).
    let invite = create_invite(
        &mut db,
        Some("test-invite".to_owned()),
        default_scopes(),
        RuntimeMode::FullAccess,
        600,
    )
    .expect("create invite");
    let exchanged = exchange_invite(
        &mut db,
        &PairingExchangeRequest {
            code: invite.code.clone(),
            device_label: "test-device".to_owned(),
            device_os: None,
            device_type: None,
        },
        EnvironmentDescriptor {
            environment_id: meta.environment_id,
            name: meta.display_name,
            version: "0.1.0".to_owned(),
            protocol_version: 1,
            listen_addr: "127.0.0.1:0".to_owned(),
            requires_pairing: true,
            server_public_key: None,
            providers: Vec::new(),
        },
    )
    .expect("exchange invite");
    let stored_token_hash: String = db
        .connection()
        .query_row("SELECT token_hash FROM auth_sessions LIMIT 1", [], |row| {
            row.get(0)
        })
        .expect("read token hash");
    let stored_code_hash: String = db
        .connection()
        .query_row("SELECT code_hash FROM pairing_links LIMIT 1", [], |row| {
            row.get(0)
        })
        .expect("read code hash");

    // Seed peer link with token, hint, and URL containing credentials.
    let secret_peer_token = "SECRET_PEER_TOKEN_98765";
    let secret_peer_hint = "SECRET_PEER_HINT_54321";
    let secret_peer_url_pass = "SECRET_PEER_URL_PASS_88888";
    let secret_peer_query = "SECRET_PEER_QUERY_77777";
    db.connection()
        .execute(
            "INSERT INTO peer_links (id, peer_environment_id, peer_name, peer_base_url, max_runtime_mode, access_token_hint, peer_access_token, created_at)
             VALUES ('peer_1', 'env_remote', 'Remote', ?1, 'full-access', ?2, ?3, ?4)",
            rusqlite::params![
                format!("https://user:{secret_peer_url_pass}@peer.example:7319/?token={secret_peer_query}"),
                secret_peer_hint,
                secret_peer_token,
                IsoDateTime::now().as_str(),
            ],
        )
        .expect("insert peer link");

    // Seed MCP servers with env, args, URL userinfo/query, and Authorization header secrets.
    let secret_mcp_env = "SECRET_MCP_ENV_11111";
    let secret_mcp_arg = "SECRET_MCP_ARG_22222";
    let secret_mcp_header = "SECRET_MCP_HEADER_33333";
    let secret_mcp_http_pass = "SECRET_MCP_HTTP_PASS_44444";
    let secret_mcp_http_query = "SECRET_MCP_HTTP_QUERY_55555";
    let now = IsoDateTime::now();
    let mut env_map = BTreeMap::new();
    env_map.insert("API_KEY".to_owned(), secret_mcp_env.to_owned());
    SettingsStore::upsert_mcp_server(
        db.connection(),
        &McpServerConfig {
            id: "mcp_stdio".to_owned(),
            name: "Local Stdio".to_owned(),
            transport: McpTransport::Stdio {
                command: "/usr/bin/env".to_owned(),
                args: vec!["--token".to_owned(), secret_mcp_arg.to_owned()],
                env: env_map,
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
    )
    .expect("insert stdio mcp");
    let mut headers = BTreeMap::new();
    headers.insert(
        "Authorization".to_owned(),
        format!("Bearer {secret_mcp_header}"),
    );
    SettingsStore::upsert_mcp_server(
        db.connection(),
        &McpServerConfig {
            id: "mcp_http".to_owned(),
            name: "Remote HTTP".to_owned(),
            transport: McpTransport::Http {
                url: format!("https://svc:{secret_mcp_http_pass}@mcp.example/sse?key={secret_mcp_http_query}"),
                headers,
            },
            enabled: true,
            created_at: now.clone(),
            updated_at: now.clone(),
        },
    )
    .expect("insert http mcp");

    // Seed ServerSettings with private custom instructions.
    let secret_instructions = "SECRET_CUSTOM_INSTR_66666";
    SettingsStore::save_server_settings(
        db.connection(),
        &ServerSettings {
            default_runtime_mode: RuntimeMode::FullAccess,
            default_workspace_mode: WorkspaceMode::Shared,
            auto_title_enabled: true,
            custom_instructions: Some(secret_instructions.to_owned()),
            ..Default::default()
        },
    )
    .expect("save settings");

    checkpoint_and_close(db);

    let before_sha = sha256_file(&db_path);
    let before_entries = list_dir_names(&data_dir);
    let secret_env_val = "SECRET_ENV_VAR_99999";

    let forbidden: Vec<&str> = vec![
        &invite.code,
        &exchanged.access_token,
        &stored_token_hash,
        &stored_code_hash,
        secret_peer_token,
        secret_peer_hint,
        secret_peer_url_pass,
        secret_peer_query,
        secret_mcp_env,
        secret_mcp_arg,
        secret_mcp_header,
        secret_mcp_http_pass,
        secret_mcp_http_query,
        secret_instructions,
        secret_env_val,
    ];

    for args in [
        &["--data-dir", data_dir.to_str().unwrap(), "doctor"][..],
        &["--data-dir", data_dir.to_str().unwrap(), "doctor", "--json", "--strict"][..],
        &["--data-dir", data_dir.to_str().unwrap(), "status"][..],
        &["--data-dir", data_dir.to_str().unwrap(), "status", "--json"][..],
    ] {
        let out = base_cmd(&home)
            .args(args)
            .env("PATH", &bin_dir)
            .env("CGEAR_TEST_SECRET", secret_env_val)
            .env("OPENAI_API_KEY", secret_env_val)
            .output()
            .expect("run command");
        assert_eq!(
            out.status.code(),
            Some(0),
            "args={args:?}\nstdout={}\nstderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        for secret in &forbidden {
            assert!(
                !combined.contains(secret),
                "command {args:?} leaked secret marker `{secret}`:\n{combined}"
            );
        }
    }

    assert_eq!(sha256_file(&db_path), before_sha, "cgear.db bytes must not change");
    assert_eq!(
        list_dir_names(&data_dir),
        before_entries,
        "data_dir contents must not change"
    );

    // Corrupt settings + invalid MCP transport JSON containing secret markers:
    // doctor must fail cleanly without echoing either secret.
    let bad_settings_secret = "SECRET_BAD_SETTINGS_12345";
    let bad_mcp_secret = "SECRET_BAD_MCP_67890";
    let db = Database::open(&db_path).expect("reopen db");
    db.connection()
        .execute(
            "UPDATE server_settings SET value_json = ?1 WHERE key = 'server'",
            [format!("{{\"defaultRuntimeMode\": \"{bad_settings_secret}\"}}")],
        )
        .expect("corrupt settings");
    db.connection()
        .execute(
            "INSERT INTO mcp_servers (id, name, transport_json, enabled, created_at, updated_at)
             VALUES ('mcp_bad', 'Broken', ?1, 1, ?2, ?2)",
            rusqlite::params![format!("not-json-{bad_mcp_secret}"), now.as_str()],
        )
        .expect("insert invalid mcp");
    checkpoint_and_close(db);

    let bad_sha = sha256_file(&db_path);
    let doctor_bad = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "doctor",
            "--json",
        ],
        Some(&bin_dir),
    );
    assert_eq!(doctor_bad.status.code(), Some(1));
    let bad_text = String::from_utf8_lossy(&doctor_bad.stdout);
    assert!(!bad_text.contains(bad_settings_secret));
    assert!(!bad_text.contains(bad_mcp_secret));
    let bad_json = parse_json(&doctor_bad.stdout, "doctor --json corrupt config");
    assert_eq!(bad_json["ok"], false);
    assert_eq!(bad_json["status"], "fail");
    assert!(
        bad_json["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "settings_config" && c["status"] == "fail")
    );
    assert!(
        bad_json["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "mcp_servers" && c["status"] == "fail")
    );
    assert_eq!(sha256_file(&db_path), bad_sha, "doctor must not modify corrupt DB");
}

#[test]
fn doctor_detects_corrupt_db_empty_db_and_strict_warnings() {
    let root = TempDir::new("states");
    let home = root.path().join("home");
    let empty_bin = root.path().join("empty-bin");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&empty_bin).expect("create empty bin");

    // 1. Corrupt non-SQLite file.
    let corrupt_dir = root.path().join("corrupt");
    std::fs::create_dir_all(&corrupt_dir).expect("create corrupt dir");
    let corrupt_db = corrupt_dir.join("cgear.db");
    std::fs::write(&corrupt_db, b"this is definitely not a sqlite database").expect("write corrupt");
    let corrupt_sha = sha256_file(&corrupt_db);

    let out = run_cli(
        &home,
        &["--data-dir", corrupt_dir.to_str().unwrap(), "doctor", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(out.status.code(), Some(1));
    let doc = parse_json(&out.stdout, "doctor corrupt");
    assert_eq!(doc["status"], "fail");
    assert!(
        doc["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "database_file" && c["status"] == "fail")
    );
    assert_eq!(sha256_file(&corrupt_db), corrupt_sha);

    let status_out = run_cli(
        &home,
        &["--data-dir", corrupt_dir.to_str().unwrap(), "status", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(status_out.status.code(), Some(1));
    let status_doc = parse_json(&status_out.stdout, "status corrupt");
    assert_eq!(status_doc["error"]["code"], "database_unreadable");
    assert_eq!(sha256_file(&corrupt_db), corrupt_sha);

    // 2. Empty 0-byte file.
    let zero_dir = root.path().join("zero");
    std::fs::create_dir_all(&zero_dir).expect("create zero dir");
    let zero_db = zero_dir.join("cgear.db");
    std::fs::write(&zero_db, b"").expect("write empty file");

    let zero_doctor = run_cli(
        &home,
        &["--data-dir", zero_dir.to_str().unwrap(), "doctor", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(zero_doctor.status.code(), Some(1));
    let zero_doc = parse_json(&zero_doctor.stdout, "doctor zero");
    assert!(
        zero_doc["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "schema_tables" && c["status"] == "fail")
    );
    assert_eq!(std::fs::metadata(&zero_db).unwrap().len(), 0);

    let zero_status = run_cli(
        &home,
        &["--data-dir", zero_dir.to_str().unwrap(), "status", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(zero_status.status.code(), Some(1));
    let zero_status_doc = parse_json(&zero_status.stdout, "status zero");
    assert_eq!(zero_status_doc["error"]["code"], "schema_incomplete");

    // 3. Valid schema, uninitialized environment_meta, missing project path, missing providers.
    let warn_dir = root.path().join("warn");
    std::fs::create_dir_all(&warn_dir).expect("create warn dir");
    let warn_db_path = warn_dir.join("cgear.db");
    let db = Database::open(&warn_db_path).expect("open warn db");
    db.connection()
        .execute(
            "INSERT INTO projects (id, title, workspace_root, created_at, updated_at)
             VALUES (?1, 'Gone', ?2, ?3, ?3)",
            rusqlite::params![
                ProjectId::generate().as_str(),
                root.path().join("removed-workspace").to_str().unwrap(),
                IsoDateTime::now().as_str(),
            ],
        )
        .expect("insert stale project");
    checkpoint_and_close(db);
    let warn_sha = sha256_file(&warn_db_path);

    let warn_out = run_cli(
        &home,
        &["--data-dir", warn_dir.to_str().unwrap(), "doctor", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(warn_out.status.code(), Some(0));
    let warn_doc = parse_json(&warn_out.stdout, "doctor warn");
    assert_eq!(warn_doc["ok"], true);
    assert_eq!(warn_doc["status"], "warn");
    assert!(warn_doc["summary"]["warnings"].as_u64().unwrap() >= 3);
    assert_eq!(warn_doc["summary"]["failures"], 0);

    let strict_out = run_cli(
        &home,
        &[
            "--data-dir",
            warn_dir.to_str().unwrap(),
            "doctor",
            "--json",
            "--strict",
        ],
        Some(&empty_bin),
    );
    assert_eq!(strict_out.status.code(), Some(1));
    let strict_doc = parse_json(&strict_out.stdout, "doctor strict warn");
    assert_eq!(strict_doc["ok"], false);
    assert_eq!(strict_doc["status"], "warn");

    // status on uninitialized environment_meta succeeds without inserting rows.
    let uninit_status = run_cli(
        &home,
        &["--data-dir", warn_dir.to_str().unwrap(), "status", "--json"],
        Some(&empty_bin),
    );
    assert_eq!(uninit_status.status.code(), Some(0));
    let uninit_doc = parse_json(&uninit_status.stdout, "status uninit");
    assert_eq!(uninit_doc["environment"]["initialized"], false);
    assert!(uninit_doc["environment"]["environmentId"].is_null());
    assert_eq!(sha256_file(&warn_db_path), warn_sha, "status must not init environment_meta");
}

#[cfg(unix)]
#[test]
fn doctor_and_status_handle_readonly_db_and_directory() {
    use std::os::unix::fs::PermissionsExt as _;

    let root = TempDir::new("readonly-fs");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    let bin_dir = root.path().join("bin");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    std::fs::create_dir_all(&bin_dir).expect("create bin");
    write_fake_executable(&bin_dir, "pi");
    write_fake_executable(&bin_dir, "codex");
    write_fake_executable(&bin_dir, "agy");

    let db_path = data_dir.join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    ProjectionStore::get_or_init_environment_meta(db.connection(), "RO Env")
        .expect("init env meta");
    checkpoint_and_close(db);

    let before_sha = sha256_file(&db_path);
    std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o444)).expect("chmod db");
    std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod dir");

    let status_out = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "status", "--json"],
        Some(&bin_dir),
    );
    assert_eq!(
        status_out.status.code(),
        Some(0),
        "status on read-only dir failed: stdout={} stderr={}",
        String::from_utf8_lossy(&status_out.stdout),
        String::from_utf8_lossy(&status_out.stderr)
    );
    let status_doc = parse_json(&status_out.stdout, "status ro dir");
    assert_eq!(status_doc["environment"]["name"], "RO Env");

    let doctor_out = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "doctor", "--json"],
        Some(&bin_dir),
    );
    assert_eq!(
        doctor_out.status.code(),
        Some(0),
        "doctor on read-only dir failed: stdout={} stderr={}",
        String::from_utf8_lossy(&doctor_out.stdout),
        String::from_utf8_lossy(&doctor_out.stderr)
    );
    let doctor_doc = parse_json(&doctor_out.stdout, "doctor ro dir");
    assert_eq!(doctor_doc["ok"], true);
    assert_eq!(doctor_doc["readOnly"], true);
    assert_eq!(sha256_file(&db_path), before_sha);
}

#[test]
fn inspection_rejects_incomplete_wal_without_creating_sidecars() {
    let root = TempDir::new("partial-wal");
    let data = root.path().to_str().unwrap();
    checkpoint_and_close(Database::open(root.path().join("cgear.db")).unwrap());
    for name in ["cgear.db-wal", "cgear.db-shm"] {
        let path = root.path().join(name);
        std::fs::write(&path, [1; 32]).unwrap();
        let before = list_dir_names(root.path());
        for command in ["status", "doctor"] {
            let output = run_cli(root.path(), &["--data-dir", data, command, "--json"], None);
            assert_eq!(output.status.code(), Some(1));
            assert_eq!(parse_json(&output.stdout, command)["ok"], false);
            assert_eq!(list_dir_names(root.path()), before);
        }
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
fn invite_json_initializes_environment_meta_and_server_public_key() {
    let root = TempDir::new("invite-bootstrap");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");

    let out = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "invite",
            "--json",
            "--ttl-secs",
            "60",
            "--label",
            "c-gear Desktop",
        ],
        None,
    );
    assert_eq!(
        out.status.code(),
        Some(0),
        "invite --json failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let doc = parse_json(&out.stdout, "invite json");
    let env_id = doc["environmentId"].as_str().expect("environmentId string");
    let pub_key = doc["serverPublicKey"].as_str().expect("serverPublicKey string");
    assert!(!env_id.is_empty());
    assert!(!pub_key.is_empty());
    assert!(!pub_key.contains('='), "serverPublicKey must be unpadded base64url");
    assert!(doc["id"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(doc["code"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(doc["expiresAt"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(doc.get("host").is_none(), "offline invite without --host omits host");
    assert!(doc.get("port").is_none(), "offline invite without --host omits port");

    // A second invite against the same data_dir returns the same environmentId & serverPublicKey.
    let second = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "invite", "--json"],
        None,
    );
    assert_eq!(second.status.code(), Some(0));
    let second_doc = parse_json(&second.stdout, "second invite json");
    assert_eq!(second_doc["environmentId"].as_str(), Some(env_id));
    assert_eq!(second_doc["serverPublicKey"].as_str(), Some(pub_key));
}

#[test]
fn invite_explicit_host_port_tls_emits_paste_invite_link_and_json() {
    let root = TempDir::new("invite-endpoint");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");

    // Without --host or an active server lock, default output stays a bare code.
    let bare = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "invite"],
        None,
    );
    assert_eq!(bare.status.code(), Some(0));
    let bare_stdout = String::from_utf8_lossy(&bare.stdout);
    let bare_code = bare_stdout.trim();
    assert!(!bare_code.is_empty() && !bare_code.contains("://"), "got: {bare_code}");

    // With --host and --port, default output is a single-line pairing URL with key pinned.
    let link_out = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "invite",
            "--host",
            "192.0.2.10",
            "--port",
            "7319",
        ],
        None,
    );
    assert_eq!(link_out.status.code(), Some(0));
    let link_stdout = String::from_utf8_lossy(&link_out.stdout);
    let link = link_stdout.trim();
    assert!(!link.contains('\n'), "expected single line, got: {link}");
    assert!(link.starts_with("http://192.0.2.10:7319/?code="), "got: {link}");
    assert!(link.contains("&key="), "expected key param, got: {link}");

    // With --host (IPv6), --port, and --tls, brackets IPv6 and switches scheme to https.
    let v6_out = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "invite",
            "--host",
            "::1",
            "--port",
            "8443",
            "--tls",
        ],
        None,
    );
    assert_eq!(v6_out.status.code(), Some(0));
    let v6_stdout = String::from_utf8_lossy(&v6_out.stdout);
    let v6_link = v6_stdout.trim();
    assert!(v6_link.starts_with("https://[::1]:8443/?code="), "got: {v6_link}");
    assert!(v6_link.contains("&key="), "got: {v6_link}");

    // With --json, includes host, numeric port, and useTls matching Paste Invite schema.
    let json_out = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "invite",
            "--host",
            "192.0.2.10",
            "--port",
            "8443",
            "--tls",
            "--json",
        ],
        None,
    );
    assert_eq!(json_out.status.code(), Some(0));
    let doc = parse_json(&json_out.stdout, "invite endpoint json");
    assert_eq!(doc["host"].as_str(), Some("192.0.2.10"));
    assert_eq!(doc["port"].as_u64(), Some(8443));
    assert_eq!(doc["useTls"].as_bool(), Some(true));
    assert!(doc["code"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(doc["serverPublicKey"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(doc["environmentId"].as_str().is_some_and(|s| !s.is_empty()));
}

#[cfg(unix)]
#[test]
fn invite_against_wildcard_serve_never_emits_wildcard_and_inherits_port() {
    let root = TempDir::new("invite-wildcard");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");

    let port = pick_free_port();
    let child = base_cmd(&home)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "serve",
            "--host",
            "0.0.0.0",
            "--port",
            &port.to_string(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn wildcard cgear serve");
    let mut guard = ChildGuard::new(child);

    let env_doc = wait_for_environment_http(&mut guard, port, Duration::from_secs(15));

    // Without --host, never emit 0.0.0.0 or ::.
    let auto_json = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "invite", "--json"],
        None,
    );
    assert_eq!(auto_json.status.code(), Some(0));
    let auto_doc = parse_json(&auto_json.stdout, "wildcard auto invite json");
    if let Some(host) = auto_doc.get("host").and_then(Value::as_str) {
        assert_ne!(host, "0.0.0.0", "must never emit wildcard host");
        assert_ne!(host, "::", "must never emit wildcard host");
        assert_eq!(auto_doc["port"].as_u64(), Some(u64::from(port)));
    } else {
        let stderr = String::from_utf8_lossy(&auto_json.stderr);
        assert!(stderr.contains("--host"), "expected --host hint on stderr, got: {stderr}");
    }

    // With --host, inherits the active server port from cgear.lock.
    let explicit_link = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "invite",
            "--host",
            "192.0.2.10",
        ],
        None,
    );
    assert_eq!(explicit_link.status.code(), Some(0));
    let link_stdout = String::from_utf8_lossy(&explicit_link.stdout);
    let link = link_stdout.trim();
    assert!(
        link.starts_with(&format!("http://192.0.2.10:{port}/?code=")),
        "expected inherited port {port} in pairing link, got: {link}"
    );
    assert!(
        link.contains(&format!("&key={}", env_doc["serverPublicKey"].as_str().unwrap())),
        "expected pinned key in pairing link, got: {link}"
    );

    let explicit_json = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "invite",
            "--host",
            "192.0.2.10",
            "--json",
        ],
        None,
    );
    assert_eq!(explicit_json.status.code(), Some(0));
    let doc = parse_json(&explicit_json.stdout, "wildcard explicit invite json");
    assert_eq!(doc["host"].as_str(), Some("192.0.2.10"));
    assert_eq!(doc["port"].as_u64(), Some(u64::from(port)));
    assert_eq!(doc["useTls"].as_bool(), Some(false));

    let _ = guard.terminate_gracefully(Duration::from_secs(10));
}

#[cfg(unix)]
#[test]
fn serve_writes_private_lockfile_rejects_duplicate_and_allows_reacquire_after_sigterm() {
    use std::os::unix::fs::PermissionsExt as _;

    let root = TempDir::new("serve-lock");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");

    let port = pick_free_port();
    let other_port = pick_free_port();
    let child = base_cmd(&home)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn first cgear serve");
    let mut guard = ChildGuard::new(child);

    let env_doc = wait_for_environment_http(&mut guard, port, Duration::from_secs(15));
    let lock_path = data_dir.join(cgear_server::lock::LOCK_FILE_NAME);
    let db_path = data_dir.join("cgear.db");
    assert!(lock_path.is_file(), "cgear.lock must exist while server is running");
    assert_eq!(
        std::fs::symlink_metadata(&data_dir).expect("stat data_dir").permissions().mode() & 0o777,
        0o700,
        "data_dir must have mode 0o700"
    );
    assert_eq!(
        std::fs::symlink_metadata(&lock_path).expect("stat lock").permissions().mode() & 0o777,
        0o600,
        "cgear.lock must have mode 0o600"
    );
    assert_eq!(
        std::fs::symlink_metadata(&db_path).expect("stat db").permissions().mode() & 0o777,
        0o600,
        "cgear.db must have mode 0o600"
    );
    let lock_doc = parse_json(&std::fs::read(&lock_path).expect("read lock"), "lock json");
    assert_eq!(lock_doc["pid"].as_u64(), Some(u64::from(guard.id())));
    assert_eq!(lock_doc["host"].as_str(), Some("127.0.0.1"));
    assert_eq!(lock_doc["port"].as_u64(), Some(u64::from(port)));
    assert!(lock_doc["startedAt"].as_str().is_some_and(|s| !s.is_empty()));

    // Authoritative invite metadata matches the live server identity and includes bound endpoint.
    let invite_out = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "invite", "--json"],
        None,
    );
    assert_eq!(invite_out.status.code(), Some(0));
    let invite_doc = parse_json(&invite_out.stdout, "invite json");
    assert_eq!(invite_doc["environmentId"], env_doc["environmentId"]);
    assert_eq!(invite_doc["serverPublicKey"], env_doc["serverPublicKey"]);
    assert_eq!(invite_doc["host"].as_str(), Some("127.0.0.1"));
    assert_eq!(invite_doc["port"].as_u64(), Some(u64::from(port)));
    assert_eq!(invite_doc["useTls"].as_bool(), Some(false));

    // Default text output emits a single-line pairing link when the server lock is active.
    let link_out = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "invite"],
        None,
    );
    assert_eq!(link_out.status.code(), Some(0));
    let link_line = String::from_utf8_lossy(&link_out.stdout);
    let link = link_line.trim();
    assert!(!link.contains('\n'), "pairing link must be single-line: {link}");
    assert!(
        link.starts_with(&format!("http://127.0.0.1:{port}/?code=")),
        "unexpected pairing link: {link}"
    );
    assert!(
        link.contains(&format!("&key={}", env_doc["serverPublicKey"].as_str().unwrap())),
        "pairing link must pin serverPublicKey: {link}"
    );

    // Duplicate server against the same data_dir is refused even on a different port.
    let dup = run_cli(
        &home,
        &[
            "--data-dir",
            data_dir.to_str().unwrap(),
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            &other_port.to_string(),
        ],
        None,
    );
    assert_eq!(dup.status.code(), Some(1));
    let dup_stderr = String::from_utf8_lossy(&dup.stderr);
    assert!(
        dup_stderr.contains("already running"),
        "expected duplicate-server error, got: {dup_stderr}"
    );
    assert!(
        dup_stderr.contains(&guard.id().to_string()),
        "expected holder pid in error, got: {dup_stderr}"
    );

    let status = guard.terminate_gracefully(Duration::from_secs(10));
    assert!(status.success() || status.code() == Some(0), "unexpected exit status: {status:?}");
    assert!(
        lock_path.is_file(),
        "cgear.lock remains as a persistent flock file after shutdown"
    );

    // Kernel releases flock immediately on exit so a subsequent server can acquire right away.
    let restart_child = base_cmd(&home)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            &other_port.to_string(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn restarted cgear serve");
    let mut restart_guard = ChildGuard::new(restart_child);
    let restarted_env =
        wait_for_environment_http(&mut restart_guard, other_port, Duration::from_secs(15));
    assert_eq!(restarted_env["environmentId"], env_doc["environmentId"]);
    let restart_lock_doc =
        parse_json(&std::fs::read(&lock_path).expect("read restarted lock"), "lock json");
    assert_eq!(restart_lock_doc["pid"].as_u64(), Some(u64::from(restart_guard.id())));
    assert_eq!(restart_lock_doc["port"].as_u64(), Some(u64::from(other_port)));
    let restart_status = restart_guard.terminate_gracefully(Duration::from_secs(10));
    assert!(
        restart_status.success() || restart_status.code() == Some(0),
        "unexpected restarted exit status: {restart_status:?}"
    );
}

#[test]
fn serve_ready_json_emits_structured_event_and_healthz_endpoint() {
    use std::io::{BufRead as _, BufReader};
    use std::sync::mpsc;

    let root = TempDir::new("serve-ready-json");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");

    let mut child = base_cmd(&home)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--ready-json",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn cgear serve --ready-json");

    let stdout = child.stdout.take().expect("capture stdout");
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        if reader.read_line(&mut line).is_ok() {
            let _ = tx.send(line);
        }
    });

    let mut guard = ChildGuard::new(child);
    let ready_line = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("timed out waiting for --ready-json stdout line");
    let ready: Value = serde_json::from_str(ready_line.trim())
        .unwrap_or_else(|err| panic!("ready line was not valid JSON ({err}): {ready_line:?}"));

    assert_eq!(ready["type"].as_str(), Some("ready"));
    assert_eq!(ready["host"].as_str(), Some("127.0.0.1"));
    let port = ready["port"].as_u64().expect("ready port") as u16;
    assert!(port > 0, "expected ephemeral bound port > 0");
    let env_id = ready["environmentId"].as_str().expect("environmentId");
    assert!(!env_id.is_empty());
    let server_pub = ready["serverPublicKey"].as_str().expect("serverPublicKey");
    assert!(!server_pub.is_empty());
    let version = ready["version"].as_str().expect("version");
    assert!(!version.is_empty());

    let lock_path = data_dir.join(cgear_server::lock::LOCK_FILE_NAME);
    let lock_doc = parse_json(&std::fs::read(&lock_path).expect("read lock"), "lock json");
    assert_eq!(lock_doc["port"].as_u64(), Some(u64::from(port)));

    // Verify GET /healthz returns 200 with expected identity fields and matches ready event.
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect /healthz");
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .expect("set read timeout");
    let req = format!(
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).expect("send /healthz");
    let mut resp = String::new();
    stream.read_to_string(&mut resp).expect("read /healthz");
    assert!(resp.starts_with("HTTP/1.1 200"), "unexpected /healthz response: {resp}");
    let (_, body) = resp.split_once("\r\n\r\n").expect("split HTTP body");
    let health: Value = serde_json::from_str(body).expect("parse /healthz json");
    assert_eq!(health["ok"].as_bool(), Some(true));
    assert_eq!(health["environmentId"].as_str(), Some(env_id));
    assert_eq!(health["serverPublicKey"].as_str(), Some(server_pub));
    assert_eq!(health["version"].as_str(), Some(version));
    assert_eq!(
        health["protocolVersion"].as_u64(),
        Some(u64::from(cgear_contracts::PROTOCOL_VERSION))
    );
    assert!(health["name"].as_str().is_some_and(|s| !s.is_empty()));

    let status = guard.terminate_gracefully(Duration::from_secs(10));
    assert!(status.success() || status.code() == Some(0), "unexpected exit status: {status:?}");
}

#[test]
fn doctor_json_reports_acp_agents_availability_and_redacts_env() {
    let root = TempDir::new("doctor-acp");
    let home = root.path().join("home");
    let data_dir = root.path().join("data");
    let bin_dir = root.path().join("bin");
    std::fs::create_dir_all(&home).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    std::fs::create_dir_all(&bin_dir).expect("create bin_dir");

    let pi_bin = write_fake_executable(&bin_dir, "pi");
    let codex_bin = write_fake_executable(&bin_dir, "codex");
    let agy_bin = write_fake_executable(&bin_dir, "agy");
    let acp_ok_bin = write_fake_executable(&bin_dir, "fake-acp-agent");

    write_fake_executable(&bin_dir, "op");
    let mut env_secret = BTreeMap::new();
    env_secret.insert("OP_KEY".to_owned(), "op://Private/SecretItem/credential".to_owned());
    env_secret.insert("ACP_API_KEY".to_owned(), "super-secret-acp-doctor-value".to_owned());

    let mut providers = BTreeMap::new();
    providers.insert(
        "pi".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            command: Some(pi_bin.display().to_string()),
            env: env_secret.clone(),
            ..cgear_contracts::ProviderSettingsEntry::new(cgear_contracts::ProviderDriverKind::Pi)
        },
    );
    providers.insert(
        "codex".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            command: Some(codex_bin.display().to_string()),
            ..cgear_contracts::ProviderSettingsEntry::new(
                cgear_contracts::ProviderDriverKind::Codex,
            )
        },
    );
    providers.insert(
        "antigravity".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            command: Some(agy_bin.display().to_string()),
            ..cgear_contracts::ProviderSettingsEntry::new(
                cgear_contracts::ProviderDriverKind::Antigravity,
            )
        },
    );
    providers.insert(
        "acp-present".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            driver: cgear_contracts::ProviderDriverKind::Acp,
            enabled: true,
            display_name: Some("Present ACP".to_owned()),
            command: Some(acp_ok_bin.display().to_string()),
            args: vec!["--acp".to_owned()],
            env: env_secret.clone(),
            default_model: Some("model-1".to_owned()),
            options: Default::default(),
        },
    );
    providers.insert(
        "acp-disabled-missing".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            driver: cgear_contracts::ProviderDriverKind::Acp,
            enabled: false,
            display_name: Some("Disabled Missing".to_owned()),
            command: Some("/nonexistent/disabled-acp-cli".to_owned()),
            args: Vec::new(),
            env: env_secret.clone(),
            default_model: None,
            options: Default::default(),
        },
    );

    let db = Database::open(data_dir.join("cgear.db")).expect("open db");
    let mut settings = ServerSettings {
        providers,
        ..ServerSettings::default()
    };
    SettingsStore::save_server_settings(db.connection(), &settings).expect("save settings");
    checkpoint_and_close(db);

    let ok_out = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "doctor", "--json"],
        Some(&bin_dir),
    );
    assert_eq!(ok_out.status.code(), Some(0));
    let ok_raw = String::from_utf8_lossy(&ok_out.stdout);
    assert!(!ok_raw.contains("super-secret-acp-doctor-value"));
    assert!(!ok_raw.contains("ACP_API_KEY"));
    let ok_doc = parse_json(&ok_out.stdout, "doctor acp ok");
    assert!(!ok_raw.contains("SecretItem"));
    let managers = ok_doc["checks"].as_array().unwrap().iter()
        .find(|c| c["id"] == "secret_providers").unwrap();
    assert_eq!(managers["details"]["1password"], true);
    assert_eq!(managers["details"]["bitwarden"], false);
    let acp_ok = ok_doc["checks"]
        .as_array()
        .expect("checks array")
        .iter()
        .find(|c| c["id"] == "acp_agents")
        .expect("acp_agents check");
    assert_eq!(acp_ok["status"], "ok");
    let ok_items = acp_ok["details"]["acpAgents"].as_array().expect("acpAgents array");
    let present = ok_items.iter().find(|v| v["instanceId"] == "acp-present").expect("acp-present");
    let disabled = ok_items
        .iter()
        .find(|v| v["instanceId"] == "acp-disabled-missing")
        .expect("acp-disabled-missing");
    assert_eq!(present["found"], true);
    assert_eq!(present["resolvedPath"], acp_ok_bin.display().to_string());
    assert_eq!(disabled["found"], false);
    assert!(disabled.get("resolvedPath").is_none());

    // Add an enabled agent with a missing command; doctor must emit warn + strict exit 1.
    let db = Database::open(data_dir.join("cgear.db")).expect("reopen db");
    settings.providers.insert(
        "acp-enabled-missing".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            driver: cgear_contracts::ProviderDriverKind::Acp,
            enabled: true,
            display_name: Some("Missing Enabled".to_owned()),
            command: Some("/nonexistent/enabled-acp-cli".to_owned()),
            args: Vec::new(),
            env: env_secret,
            default_model: None,
            options: Default::default(),
        },
    );
    SettingsStore::save_server_settings(db.connection(), &settings).expect("save warn settings");
    checkpoint_and_close(db);

    let warn_out = run_cli(
        &home,
        &["--data-dir", data_dir.to_str().unwrap(), "doctor", "--json", "--strict"],
        Some(&bin_dir),
    );
    assert_eq!(warn_out.status.code(), Some(1));
    let warn_raw = String::from_utf8_lossy(&warn_out.stdout);
    assert!(!warn_raw.contains("super-secret-acp-doctor-value"));
    assert!(!warn_raw.contains("ACP_API_KEY"));
    let warn_doc = parse_json(&warn_out.stdout, "doctor acp warn");
    let acp_warn = warn_doc["checks"]
        .as_array()
        .expect("checks array")
        .iter()
        .find(|c| c["id"] == "acp_agents")
        .expect("acp_agents warn check");
    assert_eq!(acp_warn["status"], "warn");
    assert_eq!(acp_warn["details"]["missingEnabled"], 1);
    let warn_items = acp_warn["details"]["acpAgents"].as_array().expect("warn acpAgents");
    let missing = warn_items
        .iter()
        .find(|v| v["instanceId"] == "acp-enabled-missing")
        .expect("acp-enabled-missing");
    assert_eq!(missing["found"], false);
}

#[cfg(unix)]
#[test]
fn provider_launch_resolves_references_per_spawn_without_leaking_to_argv_or_errors() {
    use cgear_contracts::{
        ProviderDriverKind, ProviderInstanceId, ProviderSettingsEntry, ServerSettings,
    };
    use cgear_server::provider_config::{CodexLaunchSpec, resolve_codex_config};
    use std::os::unix::fs::PermissionsExt;
    let tmp = TempDir::new("provider-secret");
    let op = tmp.path().join("op");
    std::fs::write(
        &op,
        r#"#!/bin/sh
test "$*" = "read --no-newline op://Vault/Service/token" || exit 1
if test -f fail; then
  echo PRIVATE-MANAGER-OUTPUT >&2
  echo PRIVATE-MANAGER-OUTPUT
  exit 1
fi
if test -f rotate; then printf second; else printf first; fi
"#,
    )
    .unwrap();
    std::fs::set_permissions(&op, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut entry = ProviderSettingsEntry::new(ProviderDriverKind::Codex);
    entry.command = Some("/bin/sh".into());
    entry.env.insert(
        "SERVICE_TOKEN".into(),
        "secret://1password/Vault/Service/token".into(),
    );
    entry.env.insert("PLAIN".into(), "literal".into());
    let mut settings = ServerSettings::default();
    settings.providers.insert("codex".into(), entry);
    let spec = CodexLaunchSpec::from_startup(ProviderInstanceId::new("codex"), None);
    let config = resolve_codex_config(&spec, &settings).unwrap();
    assert_eq!(
        config.binary_path,
        std::env::current_exe().unwrap().to_string_lossy()
    );
    assert!(!config.env.contains_key("SERVICE_TOKEN"));
    let run = || {
        Command::new(env!("CARGO_BIN_EXE_cgear"))
            .current_dir(tmp.path())
            .env("PATH", tmp.path())
            .envs(&config.env)
            .args([
                "-c",
                r#"
test -z "$CGEAR_SECRET_LAUNCH" && test "$PLAIN" = literal || exit 1
if test -f rotate; then test "$SERVICE_TOKEN" = second; else test "$SERVICE_TOKEN" = first; fi
"#,
            ])
            .output()
            .unwrap()
    };
    assert!(run().status.success());
    std::fs::write(tmp.path().join("rotate"), "").unwrap();
    assert!(run().status.success());
    std::fs::write(tmp.path().join("fail"), "").unwrap();
    let failure = run();
    assert!(!failure.status.success());
    assert!(failure.stdout.is_empty());
    let error = String::from_utf8_lossy(&failure.stderr);
    assert!(!error.contains("PRIVATE-MANAGER-OUTPUT"));
    assert!(!error.contains("Vault"));
    assert_eq!(
        settings.providers["codex"].env["SERVICE_TOKEN"],
        "secret://1password/Vault/Service/token"
    );
}

#[test]
fn invalid_antigravity_settings_with_secret_leave_server_running_and_provider_disabled() {
    use cgear_contracts::{ProviderDriverKind, ProviderSettingsEntry};

    let root = TempDir::new("invalid-agy-settings");
    let data_dir = root.path();
    let file = data_dir.join("not-a-directory");
    std::fs::write(&file, "").unwrap();
    let mut entry = ProviderSettingsEntry::new(ProviderDriverKind::Antigravity);
    entry.enabled = false;
    entry.options.gemini_dir = Some(file.display().to_string());
    entry
        .env
        .insert("API_KEY".into(), "secret://keyring/private-item".into());
    let mut settings = ServerSettings::default();
    settings.providers.insert("antigravity".into(), entry);
    let db = Database::open(data_dir.join("cgear.db")).unwrap();
    SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    checkpoint_and_close(db);

    let port = pick_free_port();
    let log = data_dir.join("serve.log");
    let child = base_cmd(data_dir)
        .arg("--data-dir")
        .arg(data_dir)
        .args([
            "serve",
            "--port",
            &port.to_string(),
            "--allow-provider-path-refresh",
        ])
        .env("PATH", data_dir)
        .stdout(std::fs::File::create(&log).unwrap())
        .spawn()
        .unwrap();
    let mut server = ChildGuard::new(child);
    let descriptor = wait_for_environment_http(&mut server, port, Duration::from_secs(10));
    let providers = descriptor["providers"].as_array().unwrap();
    let agy = providers
        .iter()
        .find(|p| p["instanceId"] == "antigravity")
        .unwrap();
    assert_eq!(agy["enabled"], false);
    assert!(
        providers
            .iter()
            .any(|p| p["instanceId"] == "pi" && p["enabled"] == true)
    );
    let logs = std::fs::read_to_string(log).unwrap();
    assert!(logs.contains("not a directory"), "{logs}");
    assert!(!logs.contains("private-item"));
}

#[cfg(unix)]
#[test]
fn pi_secret_launch_finds_executable_only_available_through_mise_which() {
    use cgear_contracts::{ProviderDriverKind, ProviderInstanceId, ProviderSettingsEntry};
    use cgear_server::provider_config::{PiLaunchSpec, resolve_pi_config};

    let tmp = TempDir::new("pi-mise-secret");
    let bin = tmp.path();
    let mise = write_fake_executable(bin, "mise");
    std::fs::write(
        mise,
        r#"#!/bin/sh
test "$*" = "which pi" && test -z "$SERVICE_TOKEN" || exit 1
printf '%s\n' "$HOME/installed-pi"
"#,
    )
    .unwrap();
    let pi = write_fake_executable(bin, "installed-pi");
    std::fs::write(
        pi,
        r#"#!/bin/sh
test "$1" = "--version" && test "$SERVICE_TOKEN" = "resolved" && test -z "$CGEAR_SECRET_LAUNCH" || exit 1
printf installed-pi
"#,
    )
    .unwrap();
    let op = write_fake_executable(bin, "op");
    std::fs::write(op, "#!/bin/sh\nprintf resolved\n").unwrap();

    let mut entry = ProviderSettingsEntry::new(ProviderDriverKind::Pi);
    for key in ["PATH", "HOME", "MISE_DATA_DIR", "XDG_DATA_HOME"] {
        entry.env.insert(key.into(), bin.display().to_string());
    }
    entry
        .env
        .insert("SERVICE_TOKEN".into(), "op://Work/Pi/token".into());
    let mut settings = ServerSettings::default();
    settings.providers.insert("pi".into(), entry);
    let spec = PiLaunchSpec::from_startup(ProviderInstanceId::new("pi"), None, bin.join("ext"));
    let config = resolve_pi_config(&spec, &settings).unwrap();
    let output = Command::new(CGEAR_BIN)
        .envs(config.env)
        .env_remove("SERVICE_TOKEN")
        .arg("--version")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(output.stdout, b"installed-pi");
}
