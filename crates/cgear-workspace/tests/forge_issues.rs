use std::io::{Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use cgear_contracts::{ForgeKind, IssueState};
use cgear_workspace::forge::{ForgeRemote, detect_forge_remote};
use cgear_workspace::forge_issues::{
    CreateIssueInput, IssueListState, UpdateIssueInput, comment_issue, create_issue, list_issues,
    parse_issue_reference, read_issue, update_issue,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);
// Serialize tests that mutate process-wide env vars like CGEAR_GH_BIN / CGEAR_FORGEJO_*.
static ENV_LOCK: Mutex<()> = Mutex::new(());

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{id}", std::process::id()));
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

struct EnvGuard {
    key: &'static str,
    prev: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, val: &str) -> Self {
        let prev = std::env::var(key).ok();
        unsafe { std::env::set_var(key, val) };
        Self { key, prev }
    }

    fn remove(key: &'static str) -> Self {
        let prev = std::env::var(key).ok();
        unsafe { std::env::remove_var(key) };
        Self { key, prev }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        unsafe {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

fn init_git_repo(dir: &Path, remote_url: &str) {
    for args in [
        &["init", "-b", "main"][..],
        &["remote", "add", "origin", remote_url][..],
        &["config", "user.email", "dev@example.com"][..],
        &["config", "user.name", "Dev"][..],
    ] {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("run git");
        assert!(out.status.success(), "git {:?} failed", args);
    }
}

fn write_fake_gh(dir: &Path, script: &str) -> PathBuf {
    let path = dir.join("fake-gh");
    std::fs::write(&path, script).expect("write fake gh");
    let mut perms = std::fs::metadata(&path).expect("metadata").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).expect("chmod");
    path
}

#[test]
fn parse_issue_reference_supports_urls_shorthand_and_rejects_pr_urls() {
    let gh_remote = ForgeRemote {
        forge: ForgeKind::Github,
        host: "github.com".to_owned(),
        scheme: "https".to_owned(),
        owner: "acme".to_owned(),
        repo: "studio".to_owned(),
    };

    let full = parse_issue_reference("https://github.com/other/repo/issues/42", Some(&gh_remote))
        .expect("full GitHub URL");
    assert_eq!(full.forge, ForgeKind::Github);
    assert_eq!(full.host, "github.com");
    assert_eq!(full.repository, "other/repo");
    assert_eq!(full.number, 42);
    assert_eq!(full.display_key, "#42");
    assert_eq!(full.url, "https://github.com/other/repo/issues/42");

    let fj = parse_issue_reference("https://codeberg.org/team/app/issues/7", None)
        .expect("full Forgejo URL");
    assert_eq!(fj.forge, ForgeKind::Forgejo);
    assert_eq!(fj.host, "codeberg.org");
    assert_eq!(fj.repository, "team/app");
    assert_eq!(fj.number, 7);

    let cross = parse_issue_reference("octo/widgets#99", Some(&gh_remote)).expect("owner/repo#n");
    assert_eq!(cross.repository, "octo/widgets");
    assert_eq!(cross.number, 99);
    assert_eq!(cross.url, "https://github.com/octo/widgets/issues/99");

    let hash = parse_issue_reference("#12", Some(&gh_remote)).expect("#n");
    assert_eq!(hash.repository, "acme/studio");
    assert_eq!(hash.number, 12);

    let bare = parse_issue_reference("12", Some(&gh_remote)).expect("bare n");
    assert_eq!(bare.repository, "acme/studio");
    assert_eq!(bare.number, 12);

    // Reject PR URLs, unsafe schemes, leading zeros, and malformed strings.
    for bad in [
        "https://github.com/acme/studio/pull/12",
        "https://codeberg.org/acme/studio/pulls/12",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "https://user:pass@github.com/acme/studio/issues/12",
        "0",
        "007",
        "",
        "acme/studio#0",
        "https://unknown-host.example/acme/studio/issues/5",
    ] {
        assert!(
            parse_issue_reference(bad, Some(&gh_remote)).is_err(),
            "expected error for `{bad}`"
        );
    }
}

#[test]
fn github_issue_read_list_comment_and_pr_rejection() {
    let _guard = ENV_LOCK.lock().expect("env lock");
    let temp = TempDir::new("cgear-gh-issues");
    init_git_repo(temp.path(), "git@github.com:acme/studio.git");
    let comment_log = temp.path().join("comment-payload.json");

    let script = format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "api" && "${{2:-}}" == "-X" && "$3" == "POST" ]]; then
  cat > "{comment_log}"
  echo '{{"id":501,"user":{{"login":"bot"}},"body":"Thanks for reporting","created_at":"2026-12-25T02:00:00Z","html_url":"https://github.com/acme/studio/issues/12#issuecomment-501"}}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == "repos/acme/studio/issues/12" ]]; then
  echo '{{"number":12,"title":"Fix focus ring","state":"open","html_url":"https://github.com/acme/studio/issues/12","user":{{"login":"alice"}},"labels":[{{"name":"bug"}},{{"name":"ui"}}],"assignees":[{{"login":"bob"}}],"body":"Details here","created_at":"2026-12-24T01:00:00Z","updated_at":"2026-12-25T01:00:00Z","closed_at":null,"comments":1}}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == repos/acme/studio/issues/12/comments* ]]; then
  echo '[{{"id":99,"user":{{"login":"bob"}},"body":"On it","created_at":"2026-12-24T02:00:00Z","html_url":"https://github.com/acme/studio/issues/12#issuecomment-99"}}]'
  exit 0
fi
if [[ "$1" == "api" && "$2" == "repos/acme/studio/issues/77" ]]; then
  echo '{{"number":77,"title":"Actually a PR","state":"open","pull_request":{{"url":"https://api.github.com/repos/acme/studio/pulls/77"}}}}'
  exit 0
fi
if [[ "$1" == "issue" && "$2" == "list" ]]; then
  echo '[{{"number":12,"title":"Fix focus ring","state":"OPEN","url":"https://github.com/acme/studio/issues/12","author":{{"login":"alice"}},"assignees":[{{"login":"bob"}}],"labels":[{{"name":"bug"}}],"updatedAt":"2026-12-25T01:00:00Z","comments":[]}}]'
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
"#,
        comment_log = comment_log.display()
    );
    let fake_gh = write_fake_gh(temp.path(), &script);
    let _gh_env = EnvGuard::set("CGEAR_GH_BIN", fake_gh.to_str().unwrap());

    let detail = read_issue(temp.path(), None, 12).expect("read issue #12");
    assert_eq!(detail.forge, ForgeKind::Github);
    assert_eq!(detail.number, 12);
    assert_eq!(detail.state, IssueState::Open);
    assert_eq!(detail.title, "Fix focus ring");
    assert_eq!(detail.labels, vec!["bug", "ui"]);
    assert_eq!(detail.assignees, vec!["bob"]);
    assert_eq!(detail.author.as_deref(), Some("alice"));
    assert_eq!(detail.comments.len(), 1);
    assert_eq!(detail.comments[0].author.as_deref(), Some("bob"));
    assert!(detail.writable);

    // PR returned by GitHub issues endpoint must be rejected.
    let err = read_issue(temp.path(), None, 77).expect_err("PR should be rejected");
    assert!(err.to_string().contains("pull request"), "unexpected err: {err}");

    let list = list_issues(temp.path(), IssueListState::Open, Some("focus"), 20)
        .expect("list issues");
    assert_eq!(list.forge, ForgeKind::Github);
    assert_eq!(list.issues.len(), 1);
    assert_eq!(list.issues[0].number, 12);

    let comment = comment_issue(temp.path(), None, 12, "Thanks for reporting")
        .expect("comment issue");
    assert_eq!(comment.id, "501");
    let sent: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&comment_log).expect("read log"))
            .expect("json");
    assert_eq!(sent["body"], "Thanks for reporting");

    // Cross-repo comment must be refused.
    let other_remote = ForgeRemote {
        forge: ForgeKind::Github,
        host: "github.com".to_owned(),
        scheme: "https".to_owned(),
        owner: "external".to_owned(),
        repo: "other".to_owned(),
    };
    let ro_err = comment_issue(temp.path(), Some(&other_remote), 5, "Nope")
        .expect_err("cross-repo comment must fail");
    assert!(ro_err.to_string().contains("outside the project's repository"));
}

#[test]
fn forgejo_issue_read_list_comment_via_local_mock_http() {
    let _guard = ENV_LOCK.lock().expect("env lock");
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock forgejo");
    let addr = listener.local_addr().expect("addr");
    let base_url = format!("http://{addr}");
    let seen_requests: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_requests);

    let server = thread::spawn(move || {
        for stream in listener.incoming().take(4) {
            let mut stream = match stream {
                Ok(s) => s,
                Err(_) => break,
            };
            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let first_line = req.lines().next().unwrap_or("").to_owned();
            seen_clone.lock().unwrap().push(first_line.clone());

            let (status, body) = if first_line.starts_with("GET /api/v1/repos/acme/app/issues/5 ") {
                (
                    "200 OK",
                    r#"{"number":5,"title":"Forgejo bug","state":"closed","html_url":"http://host/acme/app/issues/5","user":{"login":"carol"},"labels":[{"name":"triage"}],"assignees":[{"login":"dave"}],"body":"Steps to repro","created_at":"2026-12-20T00:00:00Z","updated_at":"2026-12-22T00:00:00Z","closed_at":"2026-12-22T00:00:00Z","comments":1}"#,
                )
            } else if first_line.starts_with("GET /api/v1/repos/acme/app/issues/5/comments") {
                (
                    "200 OK",
                    r#"[{"id":11,"user":{"login":"dave"},"body":"Fixed in main","created_at":"2026-12-22T00:00:00Z"}]"#,
                )
            } else if first_line.starts_with("GET /api/v1/repos/acme/app/issues?type=issues") {
                (
                    "200 OK",
                    r#"[{"number":5,"title":"Forgejo bug","state":"closed","html_url":"http://host/acme/app/issues/5","user":{"login":"carol"},"labels":[],"assignees":[],"comments":1,"updated_at":"2026-12-22T00:00:00Z"},{"number":9,"title":"Hidden PR","state":"open","pull_request":{"merged":false}}]"#,
                )
            } else if first_line.starts_with("POST /api/v1/repos/acme/app/issues/5/comments") {
                (
                    "201 Created",
                    r#"{"id":22,"user":{"login":"bot"},"body":"Verified fix","created_at":"2026-12-25T05:00:00Z"}"#,
                )
            } else {
                ("404 Not Found", r#"{"message":"not found"}"#)
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let _fj_url = EnvGuard::set("CGEAR_FORGEJO_URL", &base_url);
    let _fj_api = EnvGuard::remove("CGEAR_FORGEJO_API_BASE");
    let _fj_tok = EnvGuard::set("CGEAR_FORGEJO_TOKEN", "test-token");
    let temp = TempDir::new("cgear-fj-issues");
    init_git_repo(temp.path(), &format!("{base_url}/acme/app.git"));
    assert_eq!(
        detect_forge_remote(temp.path()).map(|r| r.forge),
        Some(ForgeKind::Forgejo)
    );

    let detail = read_issue(temp.path(), None, 5).expect("read Forgejo issue");
    assert_eq!(detail.forge, ForgeKind::Forgejo);
    assert_eq!(detail.state, IssueState::Closed);
    assert_eq!(detail.closed_at.as_ref().map(|t| t.as_str()), Some("2026-12-22T00:00:00Z"));
    assert_eq!(detail.comments.len(), 1);

    let list = list_issues(temp.path(), IssueListState::All, Some("bug"), 10)
        .expect("list Forgejo issues");
    // Item #9 with pull_request field must be filtered out.
    assert_eq!(list.issues.len(), 1);
    assert_eq!(list.issues[0].number, 5);

    let comment = comment_issue(temp.path(), None, 5, "Verified fix")
        .expect("comment Forgejo issue");
    assert_eq!(comment.id, "22");

    let _ = server.join();
    assert!(seen_requests.lock().unwrap().len() >= 4);
}

#[test]
fn github_issue_create_and_update_with_cross_repo_guard() {
    let _guard = ENV_LOCK.lock().expect("env lock");
    let temp = TempDir::new("cgear-gh-issue-write");
    init_git_repo(temp.path(), "git@github.com:acme/studio.git");
    let create_log = temp.path().join("create-payload.json");
    let update_log = temp.path().join("update-payload.json");

    let script = format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "api" && "$2" == "repos/acme/studio/issues/88" ]]; then
  echo '{{"number":88,"title":"Relax lead tools","state":"open","html_url":"https://github.com/acme/studio/issues/88"}}'
  exit 0
fi
if [[ "$1" == "api" && "$2" == "repos/acme/studio/issues/77" ]]; then
  echo '{{"number":77,"title":"Actually a PR","state":"open","pull_request":{{"url":"https://api.github.com/repos/acme/studio/pulls/77"}}}}'
  exit 0
fi
if [[ "$1" == "api" && "${{2:-}}" == "-X" && "$3" == "POST" && "$4" == "repos/acme/studio/issues" ]]; then
  cat > "{create_log}"
  echo '{{"number":88,"title":"Relax lead tools","state":"open","html_url":"https://github.com/acme/studio/issues/88","user":{{"login":"bot"}},"labels":[{{"name":"enhancement"}}],"assignees":[],"body":"Details","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T01:00:00Z","closed_at":null,"comments":0}}'
  exit 0
fi
if [[ "$1" == "api" && "${{2:-}}" == "-X" && "$3" == "PATCH" && "$4" == "repos/acme/studio/issues/88" ]]; then
  cat > "{update_log}"
  echo '{{"number":88,"title":"Relax lead tools (done)","state":"closed","html_url":"https://github.com/acme/studio/issues/88","user":{{"login":"bot"}},"labels":[{{"name":"done"}}],"assignees":[],"body":"Updated","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T02:00:00Z","closed_at":"2026-12-30T02:00:00Z","comments":0}}'
  exit 0
fi
if [[ "$1" == "api" && "${{2:-}}" == "-X" && "$3" == "PATCH" && "$4" == "repos/acme/studio/issues/77" ]]; then
  echo "MUST_NOT_PATCH_PR" > "{update_log}"
  exit 1
fi
echo "unexpected gh args: $*" >&2
exit 1
"#,
        create_log = create_log.display(),
        update_log = update_log.display(),
    );
    let fake_gh = write_fake_gh(temp.path(), &script);
    let _gh_env = EnvGuard::set("CGEAR_GH_BIN", fake_gh.to_str().unwrap());

    let created = create_issue(
        temp.path(),
        None,
        &CreateIssueInput {
            title: "Relax lead tools".to_owned(),
            body: Some("Details".to_owned()),
            labels: vec!["enhancement".to_owned(), "ENHANCEMENT".to_owned()],
        },
    )
    .expect("create github issue");
    assert_eq!(created.number, 88);
    assert_eq!(created.state, IssueState::Open);
    assert_eq!(created.labels, vec!["enhancement"]);
    let sent_create: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&create_log).unwrap()).unwrap();
    assert_eq!(sent_create["title"], "Relax lead tools");
    assert_eq!(sent_create["labels"], serde_json::json!(["enhancement"]));

    let updated = update_issue(
        temp.path(),
        None,
        88,
        &UpdateIssueInput {
            title: Some("Relax lead tools (done)".to_owned()),
            body: Some("Updated".to_owned()),
            state: Some(IssueState::Closed),
            labels: Some(vec!["done".to_owned()]),
        },
    )
    .expect("update github issue");
    assert_eq!(updated.title, "Relax lead tools (done)");
    assert_eq!(updated.state, IssueState::Closed);
    let sent_update: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&update_log).unwrap()).unwrap();
    assert_eq!(sent_update["state"], "closed");
    assert_eq!(sent_update["labels"], serde_json::json!(["done"]));

    // Updating a PR number must fail BEFORE issuing PATCH.
    let _ = std::fs::remove_file(&update_log);
    let pr_err = update_issue(
        temp.path(),
        None,
        77,
        &UpdateIssueInput {
            state: Some(IssueState::Closed),
            ..Default::default()
        },
    )
    .expect_err("updating a PR must fail");
    assert!(pr_err.to_string().contains("pull request"), "unexpected err: {pr_err}");
    assert!(!update_log.exists(), "PATCH must not run for a pull request");

    let other_remote = ForgeRemote {
        forge: ForgeKind::Github,
        host: "github.com".to_owned(),
        scheme: "https".to_owned(),
        owner: "external".to_owned(),
        repo: "other".to_owned(),
    };
    assert!(
        create_issue(
            temp.path(),
            Some(&other_remote),
            &CreateIssueInput {
                title: "Nope".to_owned(),
                ..Default::default()
            },
        )
        .is_err()
    );
    assert!(
        update_issue(
            temp.path(),
            Some(&other_remote),
            88,
            &UpdateIssueInput {
                state: Some(IssueState::Closed),
                ..Default::default()
            },
        )
        .is_err()
    );
}

#[test]
fn forgejo_issue_create_and_update_resolve_label_ids() {
    let _guard = ENV_LOCK.lock().expect("env lock");
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock forgejo");
    let addr = listener.local_addr().expect("addr");
    let base_url = format!("http://{addr}");
    let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen);

    let server = thread::spawn(move || {
        for stream in listener.incoming().take(11) {
            let mut stream = match stream {
                Ok(s) => s,
                Err(_) => break,
            };
            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let first_line = req.lines().next().unwrap_or("").to_owned();
            let req_body = req.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default();
            seen_clone.lock().unwrap().push((first_line.clone(), req_body));

            let (status, body) = if first_line.starts_with("GET /api/v1/repos/acme/app/labels?limit=50&page=1 ") {
                let mut page1: Vec<String> = (1..=50)
                    .map(|i| format!(r#"{{"id":{i},"name":"lbl-{i}"}}"#))
                    .collect();
                page1[2] = r#"{"id":3,"name":"bug"}"#.to_owned();
                ("200 OK", format!("[{}]", page1.join(",")))
            } else if first_line.starts_with("GET /api/v1/repos/acme/app/labels?limit=50&page=2 ") {
                (
                    "200 OK",
                    r#"[{"id":77,"name":"enhancement"}]"#.to_owned(),
                )
            } else if first_line.starts_with("POST /api/v1/repos/acme/app/issues ") {
                (
                    "201 Created",
                    r#"{"number":15,"title":"New Forgejo issue","state":"open","html_url":"http://host/acme/app/issues/15","user":{"login":"bot"},"labels":[{"name":"enhancement"}],"assignees":[],"body":"Body","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T01:00:00Z","comments":0}"#.to_owned(),
                )
            } else if first_line.starts_with("GET /api/v1/repos/acme/app/issues/15 ") {
                (
                    "200 OK",
                    r#"{"number":15,"title":"Edited Forgejo issue","state":"closed","html_url":"http://host/acme/app/issues/15","user":{"login":"bot"},"labels":[{"name":"bug"}],"assignees":[],"body":"Body","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T02:00:00Z","comments":0}"#.to_owned(),
                )
            } else if first_line.starts_with("PATCH /api/v1/repos/acme/app/issues/15 ") {
                (
                    "200 OK",
                    r#"{"number":15,"title":"Edited Forgejo issue","state":"closed","html_url":"http://host/acme/app/issues/15","user":{"login":"bot"},"labels":[{"name":"enhancement"}],"assignees":[],"body":"Body","created_at":"2026-12-30T01:00:00Z","updated_at":"2026-12-30T02:00:00Z","comments":0}"#.to_owned(),
                )
            } else if first_line.starts_with("PUT /api/v1/repos/acme/app/issues/15/labels ") {
                ("200 OK", r#"[{"id":3,"name":"bug"}]"#.to_owned())
            } else {
                ("404 Not Found", r#"{"message":"not found"}"#.to_owned())
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let _fj_url = EnvGuard::set("CGEAR_FORGEJO_URL", &base_url);
    let _fj_api = EnvGuard::remove("CGEAR_FORGEJO_API_BASE");
    let _fj_tok = EnvGuard::set("CGEAR_FORGEJO_TOKEN", "test-token");
    let temp = TempDir::new("cgear-fj-issue-write");
    init_git_repo(temp.path(), &format!("{base_url}/acme/app.git"));

    let created = create_issue(
        temp.path(),
        None,
        &CreateIssueInput {
            title: "New Forgejo issue".to_owned(),
            body: Some("Body".to_owned()),
            labels: vec!["enhancement".to_owned()],
        },
    )
    .expect("create forgejo issue");
    assert_eq!(created.number, 15);
    assert_eq!(created.labels, vec!["enhancement"]);

    let updated = update_issue(
        temp.path(),
        None,
        15,
        &UpdateIssueInput {
            title: Some("Edited Forgejo issue".to_owned()),
            state: Some(IssueState::Closed),
            labels: Some(vec!["bug".to_owned()]),
            body: None,
        },
    )
    .expect("update forgejo issue");
    assert_eq!(updated.state, IssueState::Closed);
    assert_eq!(updated.labels, vec!["bug"]);

    // Mixed title+unknown-label update must fail BEFORE issuing PATCH.
    let bad_label_err = update_issue(
        temp.path(),
        None,
        15,
        &UpdateIssueInput {
            title: Some("Should not apply".to_owned()),
            labels: Some(vec!["does-not-exist".to_owned()]),
            ..Default::default()
        },
    )
    .expect_err("unknown label must fail");
    assert!(bad_label_err.to_string().contains("does-not-exist"));

    let _ = server.join();
    let reqs = seen.lock().unwrap();
    let post_body = reqs
        .iter()
        .find(|(line, _)| line.starts_with("POST /api/v1/repos/acme/app/issues "))
        .map(|(_, body)| serde_json::from_str::<serde_json::Value>(body).unwrap())
        .expect("saw POST /issues");
    assert_eq!(post_body["labels"], serde_json::json!([77]));
    let put_body = reqs
        .iter()
        .find(|(line, _)| line.starts_with("PUT /api/v1/repos/acme/app/issues/15/labels "))
        .map(|(_, body)| serde_json::from_str::<serde_json::Value>(body).unwrap())
        .expect("saw PUT /issues/15/labels");
    assert_eq!(put_body["labels"], serde_json::json!([3]));
    let patch_count = reqs
        .iter()
        .filter(|(line, _)| line.starts_with("PATCH /api/v1/repos/acme/app/issues/15 "))
        .count();
    assert_eq!(patch_count, 1, "PATCH must not fire when label validation fails: {reqs:?}");
}
