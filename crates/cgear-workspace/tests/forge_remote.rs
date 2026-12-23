use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use cgear_contracts::{
    CiCheckStatus, ForgeKind, PullRequestCreateRequest, PullRequestReviewState, PullRequestState,
};
use cgear_workspace::{
    create_pull_request, detect_forge_remote, fetch_ci_logs, get_branch_pull_request,
    parse_forge_remote, rerun_ci,
};
use uuid::Uuid;

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-forge-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn join(&self, relative: &str) -> PathBuf {
        self.path.join(relative)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, value: Option<&str>) -> Self {
        let previous = std::env::var(key).ok();
        unsafe {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        unsafe {
            match self.previous.as_deref() {
                Some(value) => std::env::set_var(self.key, value),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

fn isolate_forge_env() -> Vec<EnvGuard> {
    vec![
        EnvGuard::set("CGEAR_GITHUB_HOST", None),
        EnvGuard::set("CGEAR_FORGEJO_URL", None),
        EnvGuard::set("FORGEJO_URL", None),
        EnvGuard::set("CGEAR_FORGEJO_API_BASE", None),
        EnvGuard::set("CGEAR_FORGEJO_TOKEN", None),
        EnvGuard::set("FORGEJO_TOKEN", None),
        EnvGuard::set("GITEA_TOKEN", None),
        EnvGuard::set("CGEAR_GH_BIN", None),
    ]
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap_or_else(|error| panic!("failed to run git {args:?}: {error}"));
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_repo(dir: &Path, branch: &str, remote: Option<&str>) {
    fs::create_dir_all(dir).expect("create repo dir");
    git(dir, &["init", "-q", "-b", branch]);
    git(dir, &["config", "user.name", "Forge Test"]);
    git(dir, &["config", "user.email", "forge-test@example.test"]);
    fs::write(dir.join("README.md"), "synthetic test repo\n").expect("write readme");
    git(dir, &["add", "README.md"]);
    git(dir, &["commit", "-qm", "initial"]);
    if let Some(url) = remote {
        git(dir, &["remote", "add", "origin", url]);
    }
}

fn write_executable(path: &Path, content: &str) {
    fs::write(path, content).unwrap_or_else(|error| panic!("write {}: {error}", path.display()));
    let mut permissions = fs::metadata(path).expect("script metadata").permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(path, permissions).expect("chmod script");
}

#[test]
fn remote_host_ownership_matches_upstream_definitions() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();

    for url in [
        "git@github.com:Acme/Demo.git",
        "https://github.com/Acme/Demo",
        "git://github.com/Acme/Demo.git",
        "https://acme.ghe.com/Acme/Demo.git",
        "git@acme.ghe.com:Acme/Demo.git",
        "https://github.example.com:8443/Acme/Demo.git",
        "git@code.github.example.com:Acme/Demo.git",
        "https://user@github.com/Acme/Demo.git",
    ] {
        let remote = parse_forge_remote(url).unwrap_or_else(|| panic!("expected GitHub: {url}"));
        assert_eq!(remote.forge, ForgeKind::Github, "{url}");
        assert_eq!(remote.slug(), "Acme/Demo", "{url}");
    }

    for url in [
        "https://codeberg.org/team/app.git",
        "git@codeberg.org:team/app.git",
        "https://forgejo.example.test/team/app.git",
        "ssh://git@forgejo.example.test:2222/team/app.git",
        "https://gitea.example.test/team/app.git",
        "git@gitea.example.test:team/app.git",
    ] {
        let remote = parse_forge_remote(url).unwrap_or_else(|| panic!("expected Forgejo: {url}"));
        assert_eq!(remote.forge, ForgeKind::Forgejo, "{url}");
        assert_eq!(remote.slug(), "team/app", "{url}");
    }
    let ssh = parse_forge_remote("ssh://git@forgejo.example.test:2222/team/app.git").unwrap();
    assert_eq!(ssh.host, "forgejo.example.test");
    assert_eq!(ssh.scheme, "https");

    // Other providers and unknown hosts are not misidentified as Forgejo.
    for url in [
        "https://git.example.test/team/app.git",
        "https://gitlab.com/team/app.git",
        "https://gitlab.example.test/group/sub/app.git",
        "git@bitbucket.org:workspace/app.git",
        "https://bitbucket.example.test/workspace/app.git",
        "git@ssh.dev.azure.com:v3/org/project/app",
        "https://dev.azure.com/org/project/_git/app",
        "https://org.visualstudio.com/project/_git/app",
        "https://git.cafe/team/app.git",
        "https://staging.git.cafe/team/app.git",
        "https://source.tanstack.com/@team/app.git",
        "git@origin.cursor.com:team/app.git",
        "https://notgithub.example.test/team/app.git",
        "https://githubish.example.test/team/app.git",
        "https://myforgejo.example.test/team/app.git",
        "https://gitgitea.example.test/team/app.git",
        "file:///tmp/team/app.git",
        "/tmp/team/app.git",
        "https://github.com/only-owner",
        "https://github.com/team/app/extra.git",
        "https://github.com/team//app.git",
        "https://github.com/team/..",
        "https://github.com/team/%2e.git",
        "not a url",
    ] {
        assert!(parse_forge_remote(url).is_none(), "unexpected parse: {url}");
    }

    // Explicit GitHub self-hosted host, including port-scoped HTTP matching.
    {
        let _github = EnvGuard::set("CGEAR_GITHUB_HOST", Some("https://code.example.test:8443"));
        let remote = parse_forge_remote("https://code.example.test:8443/acme/demo.git").unwrap();
        assert_eq!(remote.forge, ForgeKind::Github);
        assert_eq!(remote.host, "code.example.test:8443");
        assert!(parse_forge_remote("https://code.example.test:9443/acme/demo.git").is_none());
        assert_eq!(
            parse_forge_remote("git@code.example.test:acme/demo.git").map(|remote| remote.forge),
            Some(ForgeKind::Github)
        );
    }

    // Explicit Forgejo self-hosted hosts and API/base URL fallbacks.
    {
        let _forgejo = EnvGuard::set(
            "CGEAR_FORGEJO_URL",
            Some("https://forge.corp.example.test:8443/"),
        );
        let remote =
            parse_forge_remote("https://forge.corp.example.test:8443/team/app.git").unwrap();
        assert_eq!(remote.forge, ForgeKind::Forgejo);
        assert_eq!(remote.host, "forge.corp.example.test:8443");
        assert_eq!(
            remote.api_base(),
            "https://forge.corp.example.test:8443/api/v1"
        );
        assert!(parse_forge_remote("https://forge.corp.example.test:9443/team/app.git").is_none());
        assert_eq!(
            parse_forge_remote("git@forge.corp.example.test:team/app.git")
                .map(|remote| remote.forge),
            Some(ForgeKind::Forgejo)
        );
    }
    {
        let _empty = EnvGuard::set("CGEAR_FORGEJO_URL", Some("   "));
        let _legacy = EnvGuard::set("FORGEJO_URL", Some("http://legacy.corp.example.test:3001"));
        let remote =
            parse_forge_remote("http://legacy.corp.example.test:3001/team/app.git").unwrap();
        assert_eq!(remote.forge, ForgeKind::Forgejo);
        assert_eq!(
            remote.api_base(),
            "http://legacy.corp.example.test:3001/api/v1"
        );
    }
    {
        let _url = EnvGuard::set(
            "CGEAR_FORGEJO_URL",
            Some("https://forge.corp.example.test/api/v1/"),
        );
        let remote = parse_forge_remote("git@forge.corp.example.test:team/app.git").unwrap();
        assert_eq!(remote.api_base(), "https://forge.corp.example.test/api/v1");
    }
    {
        let _api = EnvGuard::set(
            "CGEAR_FORGEJO_API_BASE",
            Some("https://api.corp.example.test/custom/api/v1/"),
        );
        let remote = parse_forge_remote("git@api.corp.example.test:team/app.git").unwrap();
        assert_eq!(remote.forge, ForgeKind::Forgejo);
        assert_eq!(
            remote.api_base(),
            "https://api.corp.example.test/custom/api/v1"
        );
    }
}

#[test]
fn forgejo_web_mount_is_scoped_to_the_configured_host() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let _url = EnvGuard::set(
        "CGEAR_FORGEJO_URL",
        Some("https://scm.example.test/forgejo/api/v1/"),
    );
    for url in [
        "https://scm.example.test/forgejo/team/app.git",
        "git@scm.example.test:team/app.git",
    ] {
        let remote = parse_forge_remote(url).unwrap();
        assert_eq!(remote.slug(), "team/app");
        assert_eq!(remote.api_base(), "https://scm.example.test/forgejo/api/v1");
    }
    for url in [
        "https://scm.example.test/forgejo2/team/app.git",
        "https://scm.example.test/team/app.git",
        "https://codeberg.org/forgejo/team/app.git",
    ] {
        assert!(parse_forge_remote(url).is_none());
    }
}

#[test]
fn detect_forge_remote_uses_temp_repos_and_supported_remotes() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("detect");

    let github_repo = temp.join("github");
    init_repo(
        &github_repo,
        "feat/test",
        Some("git@github.com:acme/demo.git"),
    );
    let remote = detect_forge_remote(&github_repo).expect("github remote");
    assert_eq!(remote.forge, ForgeKind::Github);
    assert_eq!(remote.slug(), "acme/demo");
    assert_eq!(remote.host, "github.com");

    let mixed_repo = temp.join("mixed");
    init_repo(
        &mixed_repo,
        "feat/test",
        Some("https://gitlab.example.test/team/app.git"),
    );
    assert!(detect_forge_remote(&mixed_repo).is_none());
    git(
        &mixed_repo,
        &[
            "remote",
            "add",
            "upstream",
            "git@codeberg.org:team/upstream.git",
        ],
    );
    let fallback = detect_forge_remote(&mixed_repo).expect("supported fallback remote");
    assert_eq!(fallback.forge, ForgeKind::Forgejo);
    assert_eq!(fallback.slug(), "team/upstream");
    assert_eq!(fallback.host, "codeberg.org");

    let arbitrary_repo = temp.join("arbitrary");
    init_repo(
        &arbitrary_repo,
        "feat/test",
        Some("https://scm.example.test:3000/team/app.git"),
    );
    assert!(detect_forge_remote(&arbitrary_repo).is_none());
    {
        let _url = EnvGuard::set("CGEAR_FORGEJO_URL", Some("https://scm.example.test:3000"));
        let explicit = detect_forge_remote(&arbitrary_repo).expect("explicit forgejo host");
        assert_eq!(explicit.forge, ForgeKind::Forgejo);
        assert_eq!(explicit.host, "scm.example.test:3000");
    }

    let no_remote_repo = temp.join("no-remote");
    init_repo(&no_remote_repo, "feat/test", None);
    assert!(detect_forge_remote(&no_remote_repo).is_none());
    assert!(detect_forge_remote(temp.join("missing")).is_none());
}

#[test]
fn unsupported_remote_operations_fail_explicitly_without_tool_calls() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("unsupported");
    let repo = temp.join("repo");
    init_repo(
        &repo,
        "feat/unsupported",
        Some("https://gitlab.example.test/team/app.git"),
    );

    let bin = temp.join("bin");
    fs::create_dir_all(&bin).expect("bin dir");
    let gh_marker = temp.join("gh-called");
    let curl_marker = temp.join("curl-called");
    let fake_gh = bin.join("fake-gh.sh");
    write_executable(
        &fake_gh,
        &format!(
            "#!/usr/bin/env bash\ntouch '{}'\nexit 99\n",
            gh_marker.display()
        ),
    );
    let fake_curl = bin.join("curl");
    write_executable(
        &fake_curl,
        &format!(
            "#!/usr/bin/env bash\ntouch '{}'\nexit 99\n",
            curl_marker.display()
        ),
    );
    let _gh_bin = EnvGuard::set("CGEAR_GH_BIN", Some(fake_gh.to_str().unwrap()));
    let original_path = std::env::var("PATH").unwrap_or_default();
    let scoped_path = format!("{}:{original_path}", bin.display());
    let _path = EnvGuard::set("PATH", Some(&scoped_path));

    let unsupported = [
        (
            "https://gitlab.example.test/team/app.git",
            "gitlab.example.test",
        ),
        (
            "https://bitbucket.example.test/workspace/app.git",
            "bitbucket.example.test",
        ),
        (
            "https://dev.azure.com/org/project/_git/app",
            "dev.azure.com",
        ),
        ("https://git.cafe/team/app.git", "git.cafe"),
        (
            "https://source.tanstack.com/@team/app.git",
            "source.tanstack.com",
        ),
        ("git@origin.cursor.com:team/app.git", "origin.cursor.com"),
        ("https://git.example.test/team/app.git", "git.example.test"),
    ];
    for (remote_url, host) in unsupported {
        git(&repo, &["remote", "set-url", "origin", remote_url]);
        let snapshot = get_branch_pull_request(&repo, None);
        assert_eq!(snapshot.branch.as_deref(), Some("feat/unsupported"));
        assert!(snapshot.forge.is_none(), "{remote_url}");
        assert!(snapshot.repo.is_none(), "{remote_url}");
        assert!(snapshot.pull_request.is_none(), "{remote_url}");
        let error = snapshot
            .error
            .unwrap_or_else(|| panic!("missing error for {remote_url}"));
        assert!(error.contains("Unsupported git remote host"), "{error}");
        assert!(error.contains(host), "{error}");
        assert!(
            error.contains("Only GitHub and Forgejo remotes are supported"),
            "{error}"
        );

        let create_error = create_pull_request(
            &repo,
            &PullRequestCreateRequest {
                title: "Unsupported host PR".to_owned(),
                body: None,
                base: None,
                head: None,
                draft: false,
            },
        )
        .expect_err("create must reject unsupported host");
        assert!(create_error.to_string().contains(host), "{create_error}");

        let logs_error =
            fetch_ci_logs(&repo, None, None, 4096).expect_err("logs must reject unsupported host");
        assert!(logs_error.to_string().contains(host), "{logs_error}");

        let rerun_error =
            rerun_ci(&repo, None, true).expect_err("rerun must reject unsupported host");
        assert!(rerun_error.to_string().contains(host), "{rerun_error}");
    }

    assert!(
        !gh_marker.exists(),
        "gh must not be spawned for unsupported hosts"
    );
    assert!(
        !curl_marker.exists(),
        "curl must not be spawned for unsupported hosts"
    );

    // A repository without any remote keeps the quiet empty snapshot but rejects writes.
    let no_remote = temp.join("no-remote");
    init_repo(&no_remote, "feat/no-remote", None);
    let snapshot = get_branch_pull_request(&no_remote, None);
    assert!(snapshot.forge.is_none());
    assert!(snapshot.repo.is_none());
    assert!(snapshot.error.is_none());
    let create_error = create_pull_request(
        &no_remote,
        &PullRequestCreateRequest {
            title: "No remote PR".to_owned(),
            body: None,
            base: None,
            head: None,
            draft: false,
        },
    )
    .expect_err("create must reject missing remote");
    assert!(
        create_error
            .to_string()
            .contains("No GitHub or Forgejo git remote detected"),
        "{create_error}"
    );
    assert!(fetch_ci_logs(&no_remote, None, None, 4096).is_err());
    assert!(rerun_ci(&no_remote, None, true).is_err());
}

#[test]
fn forgejo_fake_curl_roundtrip_with_explicit_self_hosted_config() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("forgejo");
    let repo = temp.join("repo");
    init_repo(
        &repo,
        "feat/forge-e2e",
        Some("http://scm.example.test:3000/team/app.git"),
    );

    let bin = temp.join("bin");
    fs::create_dir_all(&bin).expect("bin dir");
    let curl_log = temp.join("curl.log");
    let fake_curl = bin.join("curl");
    write_executable(
        &fake_curl,
        r#"#!/usr/bin/env bash
set -euo pipefail
log="${FAKE_CURL_LOG:?}"
url="${!#}"
method="GET"
prev=""
data=""
for arg in "$@"; do
  if [[ "$prev" == "-X" ]]; then method="$arg"; fi
  if [[ "$prev" == "-d" ]]; then data="$arg"; fi
  prev="$arg"
done
printf '%s %s\n' "$method" "$url" >> "$log"
if [[ -n "$data" ]]; then printf 'BODY %s\n' "$data" >> "$log"; fi
base="http://scm.example.test:3000/api/v1/repos/team/app"
case "$method $url" in
  "GET $base/pulls?state=all&limit=50")
    cat <<'EOF'
[{"number":12,"title":"Demo Forgejo PR","html_url":"http://scm.example.test:3000/team/app/pulls/12","state":"open","draft":false,"merged":false,"head":{"repo":{"full_name":"dev/fork","owner":{"login":"dev"}},"ref":"feat/forge-e2e","sha":"abc12345abc12345abc12345abc12345abc12345"},"base":{"ref":"main"},"updated_at":"2026-12-23T04:00:00Z"}]
EOF
    ;;
  "GET $base/commits/abc12345abc12345abc12345abc12345abc12345/status")
    cat <<'EOF'
{"statuses":[{"context":"ci/test","status":"success","target_url":"http://scm.example.test:3000/team/app/actions/runs/77","id":911}]}
EOF
    ;;
  "GET $base/pulls/12")
    echo '{"number":12,"head":{"ref":"feat/forge-e2e"},"html_url":"http://scm.example.test:3000/team/app/pulls/12"}'
    ;;
  "GET $base/issues/12/comments?page=2&limit=30")
    echo '[{"id":11,"user":{"login":"casey"},"body":"review note"}]'
    ;;
  "GET $base/pulls/12/reviews")
    echo '[{"state":"APPROVED"}]'
    ;;
  "GET $base/pulls/13")
    echo '{"number":13,"head":{"ref":"feat/forge-e2e","repo":{"full_name":"team/app"}},"html_url":"http://scm.example.test:3000/team/app/pulls/13","base":{"ref":"main"},"title":"WIP: Demo Forgejo PR"}'
    ;;
  "POST $base/pulls")
    echo '{"number":13}'
    ;;
  "GET $base/actions/jobs/run-42/logs")
    printf 'line one\nline two\n'
    ;;
  "GET $base/actions/jobs/run-long/logs")
    printf '0123456789%.0s' {1..150}
    ;;
  "GET $base/actions/tasks")
    echo '{"tasks":[{"id":"run-42","state":"failure"}]}'
    ;;
  "POST $base/actions/runs/run-42/rerun")
    echo '{}'
    ;;
  *)
    echo "unexpected fake curl request: $method $url" >&2
    exit 22
    ;;
esac
"#,
    );
    let _curl_log_env = EnvGuard::set("FAKE_CURL_LOG", Some(curl_log.to_str().unwrap()));
    let _forgejo_url = EnvGuard::set("CGEAR_FORGEJO_URL", Some("http://scm.example.test:3000"));
    let original_path = std::env::var("PATH").unwrap_or_default();
    let scoped_path = format!("{}:{original_path}", bin.display());
    let _path = EnvGuard::set("PATH", Some(&scoped_path));

    let snapshot = get_branch_pull_request(&repo, None);
    assert_eq!(snapshot.branch.as_deref(), Some("feat/forge-e2e"));
    assert_eq!(snapshot.forge, Some(ForgeKind::Forgejo));
    assert_eq!(snapshot.repo.as_deref(), Some("team/app"));
    assert!(snapshot.error.is_none(), "{:?}", snapshot.error);
    let pr = snapshot.pull_request.expect("expected Forgejo PR");
    assert_eq!(pr.forge, ForgeKind::Forgejo);
    assert_eq!(pr.number, 12);
    assert_eq!(pr.title, "Demo Forgejo PR");
    let activity = cgear_workspace::forge::fetch_pull_request_activity(
        &repo, 12, &pr.url, &pr.head_branch, cgear_contracts::PullRequestActivityKind::Comments, 2, None,
    ).unwrap();
    assert_eq!(activity.entries[0].text, "review note");
    assert_eq!(activity.entries[0].author, "casey");
    assert_eq!(pr.url, "http://scm.example.test:3000/team/app/pulls/12");
    assert_eq!(pr.state, PullRequestState::Open);
    assert_eq!(pr.head_branch, "feat/forge-e2e");
    assert_eq!(pr.is_cross_repository, Some(true));
    assert_eq!(pr.head_repository_name_with_owner.as_deref(), Some("dev/fork"));
    assert_eq!(pr.head_repository_owner_login.as_deref(), Some("dev"));
    assert_eq!(pr.head_sha.as_deref(), Some("abc12345abc12345abc12345abc12345abc12345"));
    assert_eq!(pr.base_branch, "main");
    assert_eq!(pr.review_state, PullRequestReviewState::Approved);
    assert_eq!(pr.ci_status, CiCheckStatus::Passing);
    assert_eq!(pr.checks_passed, 1);
    assert_eq!(pr.checks_failed, 0);
    assert_eq!(pr.checks_pending, 0);
    assert_eq!(pr.checks.len(), 1);
    assert_eq!(pr.checks[0].name, "ci/test");
    assert_eq!(pr.checks[0].run_id, None);
    assert_eq!(pr.checks[0].details_url.as_deref(), Some("http://scm.example.test:3000/team/app/actions/runs/77"));
    assert_eq!(pr.updated_at.as_deref(), Some("2026-12-23T04:00:00Z"));

    let created = create_pull_request(
        &repo,
        &PullRequestCreateRequest {
            title: "Demo Forgejo PR".to_owned(),
            body: Some("Body".to_owned()),
            base: None,
            head: None,
            draft: true,
        },
    )
    .expect("create Forgejo PR");
    assert_eq!(created.number, 13);
    assert_eq!(created.is_cross_repository, Some(false));
    assert_eq!(created.forge, ForgeKind::Forgejo);
    let log_text = fs::read_to_string(&curl_log).expect("curl log");
    assert!(
        log_text.contains("POST http://scm.example.test:3000/api/v1/repos/team/app/pulls"),
        "{log_text}"
    );
    assert!(
        log_text.contains("\"title\":\"WIP: Demo Forgejo PR\""),
        "{log_text}"
    );
    assert!(
        log_text.contains("\"head\":\"feat/forge-e2e\""),
        "{log_text}"
    );
    assert!(log_text.contains("\"base\":\"main\""), "{log_text}");
    assert!(log_text.contains("\"body\":\"Body\""), "{log_text}");

    let logs = fetch_ci_logs(&repo, Some("run-42"), Some("ci/test"), 4096)
        .expect("fetch Forgejo job logs");
    assert_eq!(logs.forge, ForgeKind::Forgejo);
    assert_eq!(logs.repo, "team/app");
    assert_eq!(logs.run_id.as_deref(), Some("run-42"));
    assert_eq!(logs.check_name.as_deref(), Some("ci/test"));
    assert_eq!(logs.logs, "line one\nline two\n");
    assert!(!logs.truncated);

    let tasks = fetch_ci_logs(&repo, None, None, 4096).expect("fetch Forgejo tasks");
    assert_eq!(tasks.forge, ForgeKind::Forgejo);
    assert_eq!(tasks.repo, "team/app");
    assert!(tasks.run_id.is_none());
    assert!(tasks.logs.contains("\"id\": \"run-42\""), "{}", tasks.logs);
    assert!(
        tasks.logs.contains("\"state\": \"failure\""),
        "{}",
        tasks.logs
    );

    let truncated =
        fetch_ci_logs(&repo, Some("run-long"), None, 10).expect("fetch truncated Forgejo logs");
    assert!(truncated.truncated);
    assert_eq!(truncated.logs.len(), 1024);

    let rerun = rerun_ci(&repo, Some("run-42"), true).expect("rerun Forgejo CI");
    assert_eq!(rerun.forge, ForgeKind::Forgejo);
    assert_eq!(rerun.repo, "team/app");
    assert_eq!(rerun.run_id.as_deref(), Some("run-42"));
    assert!(rerun.triggered);
    assert!(rerun.message.contains("run-42"));

    let missing_run = rerun_ci(&repo, None, true).expect_err("Forgejo rerun needs run id");
    assert!(
        missing_run
            .to_string()
            .contains("requires an explicit `runId`"),
        "{missing_run}"
    );

    let final_log = fs::read_to_string(&curl_log).expect("final curl log");
    assert!(
        final_log.contains(
            "GET http://scm.example.test:3000/api/v1/repos/team/app/pulls?state=all&limit=50"
        ),
        "{final_log}"
    );
    assert!(
        final_log.contains(
            "GET http://scm.example.test:3000/api/v1/repos/team/app/commits/abc12345abc12345abc12345abc12345abc12345/status"
        ),
        "{final_log}"
    );
    assert!(
        final_log
            .contains("GET http://scm.example.test:3000/api/v1/repos/team/app/pulls/12/reviews"),
        "{final_log}"
    );
    assert!(
        final_log.contains(
            "GET http://scm.example.test:3000/api/v1/repos/team/app/actions/jobs/run-42/logs"
        ),
        "{final_log}"
    );
    assert!(
        final_log.contains("GET http://scm.example.test:3000/api/v1/repos/team/app/actions/tasks"),
        "{final_log}"
    );
    assert!(
        final_log.contains(
            "POST http://scm.example.test:3000/api/v1/repos/team/app/actions/runs/run-42/rerun"
        ),
        "{final_log}"
    );
}

#[test]
fn github_self_hosted_explicit_config_fake_cli() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("github-self-hosted");
    let repo = temp.join("repo");
    init_repo(
        &repo,
        "feat/gh-e2e",
        Some("git@code.example.test:acme/demo.git"),
    );

    let fake_gh = temp.join("fake-gh.sh");
    write_executable(
        &fake_gh,
        r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  cat <<'EOF'
{"number":9,"title":"Self-hosted GitHub PR","url":"https://code.example.test/acme/demo/pull/9","state":"OPEN","isDraft":false,"headRefName":"feat/gh-e2e","baseRefName":"main","reviewDecision":"REVIEW_REQUIRED","statusCheckRollup":[],"updatedAt":"2026-12-23T05:00:00Z"}
EOF
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  echo "https://code.example.test/acme/demo/pull/9"
  exit 0
fi
exit 1
"#,
    );
    let _gh_bin = EnvGuard::set("CGEAR_GH_BIN", Some(fake_gh.to_str().unwrap()));
    let _github_host = EnvGuard::set("CGEAR_GITHUB_HOST", Some("code.example.test"));

    assert!(parse_forge_remote("git@code.example.test:acme/demo.git").is_some());
    let snapshot = get_branch_pull_request(&repo, None);
    assert_eq!(snapshot.forge, Some(ForgeKind::Github));
    assert_eq!(snapshot.repo.as_deref(), Some("acme/demo"));
    assert!(snapshot.error.is_none(), "{:?}", snapshot.error);
    let pr = snapshot.pull_request.expect("self-hosted GitHub PR");
    assert_eq!(pr.number, 9);
    assert_eq!(pr.title, "Self-hosted GitHub PR");
    assert_eq!(pr.ci_status, CiCheckStatus::None);

    let created = create_pull_request(
        &repo,
        &PullRequestCreateRequest {
            title: "Self-hosted GitHub PR".to_owned(),
            body: Some("Body".to_owned()),
            base: Some("main".to_owned()),
            head: None,
            draft: false,
        },
    )
    .expect("create self-hosted GitHub PR");
    assert_eq!(created.number, 9);
}
