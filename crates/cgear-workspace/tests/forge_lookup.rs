use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use cgear_contracts::{
    CiCheckStatus, ForgeKind, PullRequestReviewState, PullRequestState,
};
use cgear_workspace::forge::resolve_pull_request;
use uuid::Uuid;

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("cgear-forge-lookup-{label}-{}", Uuid::new_v4()));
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
    git(dir, &["config", "user.name", "Forge Lookup Test"]);
    git(dir, &["config", "user.email", "forge-lookup@example.test"]);
    fs::write(dir.join("README.md"), "synthetic lookup repo\n").expect("write readme");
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

const HEAD_SHA: &str = "abcdef0123456789abcdef0123456789abcdef01";
const FORGEJO_HEAD_SHA: &str = "0123456789abcdef0123456789abcdef01234567";

#[test]
fn github_lookup_accepts_number_hash_and_current_repo_url_only() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("github");
    let repo = temp.join("repo");
    init_repo(&repo, "unrelated", Some("git@github.com:acme/demo.git"));
    git(&repo, &["checkout", "--detach"]);

    let log = temp.join("gh.log");
    let fake_gh = temp.join("fake-gh.sh");
    write_executable(
        &fake_gh,
        &format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${{FAKE_GH_LOG:?}}"
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  case "$3" in
    42)
      cat <<'EOF'
{{"number":42,"title":"Lookup PR","url":"https://github.com/acme/demo/pull/42","state":"OPEN","isDraft":false,"headRefName":"feature/lookup","headRefOid":"{HEAD_SHA}","isCrossRepository":true,"headRepository":{{"nameWithOwner":"dev/demo"}},"headRepositoryOwner":{{"login":"dev"}},"baseRefName":"main","reviewDecision":"APPROVED","statusCheckRollup":[{{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS","detailsUrl":"https://github.com/acme/demo/actions/runs/555/job/1"}}],"updatedAt":"2026-12-23T04:00:00Z"}}
EOF
      ;;
    43)
      cat <<'EOF'
{{"number":42,"title":"Wrong number","url":"https://github.com/acme/demo/pull/42","state":"OPEN","headRefName":"feature/lookup","baseRefName":"main"}}
EOF
      ;;
    44)
      cat <<'EOF'
{{"number":44,"title":"Other repo","url":"https://github.com/other/thing/pull/44","state":"OPEN","headRefName":"feature/lookup","baseRefName":"main"}}
EOF
      ;;
    45)
      cat <<'EOF'
{{"number":45,"title":"Wrong port","url":"https://github.com:8443/acme/demo/pull/45","state":"OPEN","headRefName":"feature/lookup","baseRefName":"main"}}
EOF
      ;;
    999)
      echo "no pull requests found for branch" >&2
      exit 1
      ;;
    *)
      echo "unexpected requested number $3" >&2
      exit 1
      ;;
  esac
  exit 0
fi
exit 1
"#
        ),
    );
    let _log_env = EnvGuard::set("FAKE_GH_LOG", Some(log.to_str().unwrap()));
    let _gh_bin = EnvGuard::set("CGEAR_GH_BIN", Some(fake_gh.to_str().unwrap()));

    for reference in [
        "42",
        " #42 ",
        "https://github.com/acme/demo/pull/42",
        "https://github.com/Acme/Demo/pull/42/files?marker=user-url#discussion",
    ] {
        let pr = resolve_pull_request(&repo, reference)
            .unwrap_or_else(|error| panic!("expected lookup success for {reference}: {error:#}"));
        assert_eq!(pr.forge, ForgeKind::Github);
        assert_eq!(pr.repo, "acme/demo");
        assert_eq!(pr.number, 42);
        assert_eq!(pr.title, "Lookup PR");
        assert_eq!(pr.url, "https://github.com/acme/demo/pull/42");
        assert_eq!(pr.state, PullRequestState::Open);
        assert_eq!(pr.head_branch, "feature/lookup");
        assert_eq!(pr.head_sha.as_deref(), Some(HEAD_SHA));
        assert_eq!(pr.is_cross_repository, Some(true));
        assert_eq!(pr.head_repository_name_with_owner.as_deref(), Some("dev/demo"));
        assert_eq!(pr.head_repository_owner_login.as_deref(), Some("dev"));
        assert_eq!(pr.base_branch, "main");
        assert_eq!(pr.review_state, PullRequestReviewState::Approved);
        assert_eq!(pr.ci_status, CiCheckStatus::Passing);
        assert_eq!(pr.checks.len(), 1);
        assert_eq!(pr.checks_passed, 1);
        assert_eq!(pr.checks[0].run_id.as_deref(), Some("555"));
        assert_eq!(pr.updated_at.as_deref(), Some("2026-12-23T04:00:00Z"));
    }

    let log_text = fs::read_to_string(&log).expect("gh log");
    let lines: Vec<&str> = log_text.lines().collect();
    assert_eq!(lines.len(), 4, "{log_text}");
    for line in &lines {
        assert!(line.starts_with("pr view 42 --json "), "{line}");
        assert!(!line.contains("https://"), "{line}");
        assert!(!line.contains("user-url"), "{line}");
    }
    assert_eq!(
        git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]),
        "HEAD",
        "lookup must not depend on or change a detached checkout"
    );

    let rejected_before_cli = [
        "",
        "0",
        "#0",
        "042",
        "#042",
        "-1",
        "#42x",
        "feature/lookup",
        "github.com/acme/demo/pull/42",
        "git@github.com:acme/demo.git",
        "https://github.com/acme/demo/pull/0",
        "https://github.com/acme/demo/pull/042",
        "https://github.com/acme/demo/pulls/42",
        "https://github.com/acme/demo/issues/42",
        "https://github.com/other/demo/pull/42",
        "https://gitlab.com/acme/demo/pull/42",
        "https://github.com:8443/acme/demo/pull/42",
        "http://github.com/acme/demo/pull/42",
        "https://user@github.com/acme/demo/pull/42",
        "https://github.com/acme/demo/pull/42/../43",
        "https://github.com/acme//demo/pull/42",
    ];
    for reference in rejected_before_cli {
        let error = resolve_pull_request(&repo, reference)
            .expect_err(&format!("expected rejection for {reference}"));
        let _ = error;
    }
    let unchanged = fs::read_to_string(&log).expect("gh log");
    assert_eq!(unchanged, log_text, "invalid references must not spawn gh");

    let wrong_repo = resolve_pull_request(&repo, "https://github.com/other/thing/pull/42")
        .expect_err("other repository URL must fail");
    assert!(
        format!("{wrong_repo:#}").contains("not the current repository `acme/demo`"),
        "{wrong_repo:#}"
    );
    let wrong_host = resolve_pull_request(&repo, "https://gitlab.com/acme/demo/pull/42")
        .expect_err("unsupported host URL must fail");
    assert!(
        format!("{wrong_host:#}").contains("Unsupported pull request URL host"),
        "{wrong_host:#}"
    );

    let number_mismatch =
        resolve_pull_request(&repo, "43").expect_err("response number mismatch must fail");
    assert!(
        format!("{number_mismatch:#}").contains("instead of #43"),
        "{number_mismatch:#}"
    );
    let response_repo = resolve_pull_request(&repo, "44")
        .expect_err("response repository mismatch must fail");
    assert!(
        format!("{response_repo:#}").contains("not the current repository"),
        "{response_repo:#}"
    );
    let response_port =
        resolve_pull_request(&repo, "45").expect_err("response port mismatch must fail");
    assert!(
        format!("{response_port:#}").contains("Unsupported pull request URL host"),
        "{response_port:#}"
    );
    let missing = resolve_pull_request(&repo, "999").expect_err("missing PR must fail");
    assert!(
        format!("{missing:#}").contains("gh pr view #999 failed"),
        "{missing:#}"
    );
}

#[test]
fn github_self_hosted_host_port_and_scheme_are_strict() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("github-self-hosted");
    let repo = temp.join("repo");
    init_repo(
        &repo,
        "main",
        Some("https://code.example.test:8443/acme/demo.git"),
    );
    let _github_host = EnvGuard::set(
        "CGEAR_GITHUB_HOST",
        Some("https://code.example.test:8443"),
    );

    let log = temp.join("gh.log");
    let fake_gh = temp.join("fake-gh.sh");
    write_executable(
        &fake_gh,
        &format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${{FAKE_GH_LOG:?}}"
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  case "$3" in
    9)
      cat <<'EOF'
{{"number":9,"title":"Self hosted","url":"https://code.example.test:8443/acme/demo/pull/9","state":"OPEN","headRefName":"topic","baseRefName":"main"}}
EOF
      ;;
    10)
      cat <<'EOF'
{{"number":10,"title":"Missing port","url":"https://code.example.test/acme/demo/pull/10","state":"OPEN","headRefName":"topic","baseRefName":"main"}}
EOF
      ;;
    11)
      cat <<'EOF'
{{"number":11,"title":"Wrong scheme","url":"http://code.example.test:8443/acme/demo/pull/11","state":"OPEN","headRefName":"topic","baseRefName":"main"}}
EOF
      ;;
    *)
      echo "unexpected requested number $3" >&2
      exit 1
      ;;
  esac
  exit 0
fi
exit 1
"#
        ),
    );
    let _log_env = EnvGuard::set("FAKE_GH_LOG", Some(log.to_str().unwrap()));
    let _gh_bin = EnvGuard::set("CGEAR_GH_BIN", Some(fake_gh.to_str().unwrap()));

    for reference in [
        "9",
        "#9",
        "https://code.example.test:8443/acme/demo/pull/9",
    ] {
        let pr = resolve_pull_request(&repo, reference)
            .unwrap_or_else(|error| panic!("expected success for {reference}: {error:#}"));
        assert_eq!(pr.number, 9);
        assert_eq!(pr.url, "https://code.example.test:8443/acme/demo/pull/9");
    }
    let before = fs::read_to_string(&log).expect("gh log");
    for reference in [
        "https://code.example.test:9443/acme/demo/pull/9",
        "https://code.example.test/acme/demo/pull/9",
        "http://code.example.test:8443/acme/demo/pull/9",
        "https://code.example.test:8443/forgejo/acme/demo/pull/9",
    ] {
        assert!(
            resolve_pull_request(&repo, reference).is_err(),
            "expected rejection for {reference}"
        );
    }
    assert_eq!(
        fs::read_to_string(&log).expect("gh log"),
        before,
        "invalid self-hosted references must not spawn gh"
    );
    for (reference, expected) in [
        ("10", "Unsupported pull request URL host"),
        ("11", "does not match the current repository scheme"),
    ] {
        let error = resolve_pull_request(&repo, reference)
            .expect_err("response URL mismatch must fail");
        assert!(
            format!("{error:#}").contains(expected),
            "{reference}: {error:#}"
        );
    }

    git(
        &repo,
        &[
            "remote",
            "set-url",
            "origin",
            "git@code.example.test:acme/demo.git",
        ],
    );
    assert!(resolve_pull_request(&repo, "https://code.example.test:8443/acme/demo/pull/9").is_ok());
    assert!(resolve_pull_request(&repo, "https://code.example.test/acme/demo/pull/9").is_err());
}

#[test]
fn forgejo_lookup_reads_exact_detail_endpoint_and_checks_mount() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("forgejo");
    let repo = temp.join("repo");
    init_repo(
        &repo,
        "unrelated",
        Some("http://scm.example.test:3000/forgejo/team/app.git"),
    );
    let bin = temp.join("bin");
    fs::create_dir_all(&bin).expect("bin dir");
    let log = temp.join("curl.log");
    let fake_curl = bin.join("curl");
    write_executable(
        &fake_curl,
        &format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
log="${{FAKE_CURL_LOG:?}}"
url="${{!#}}"
method="GET"
prev=""
for arg in "$@"; do
  if [[ "$prev" == "-X" ]]; then method="$arg"; fi
  prev="$arg"
done
printf '%s %s\n' "$method" "$url" >> "$log"
base="http://scm.example.test:3000/forgejo/api/v1/repos/team/app"
case "$method $url" in
  "GET $base/pulls/12")
    cat <<'EOF'
{{"number":12,"title":"Forgejo lookup","html_url":"http://scm.example.test:3000/forgejo/team/app/pulls/12","state":"open","merged":false,"draft":false,"head":{{"ref":"feature/forgejo","sha":"{FORGEJO_HEAD_SHA}","repo":{{"full_name":"dev/fork","owner":{{"login":"dev"}}}}}},"base":{{"ref":"main","repo":{{"full_name":"team/app"}}}},"updated_at":"2026-12-23T04:00:00Z"}}
EOF
    ;;
  "GET $base/pulls/13")
    cat <<'EOF'
{{"number":12,"title":"Wrong number","html_url":"http://scm.example.test:3000/forgejo/team/app/pulls/12","state":"open","head":{{"ref":"feature/forgejo"}},"base":{{"ref":"main"}}}}
EOF
    ;;
  "GET $base/pulls/14")
    cat <<'EOF'
{{"number":14,"title":"Wrong repo","html_url":"http://scm.example.test:3000/forgejo/other/app/pulls/14","state":"open","head":{{"ref":"feature/forgejo"}},"base":{{"ref":"main"}}}}
EOF
    ;;
  "GET $base/pulls/15")
    cat <<'EOF'
{{"number":15,"title":"Missing mount","html_url":"http://scm.example.test:3000/team/app/pulls/15","state":"open","head":{{"ref":"feature/forgejo"}},"base":{{"ref":"main"}}}}
EOF
    ;;
  *)
    echo "unexpected fake curl request: $method $url" >&2
    exit 22
    ;;
esac
"#
        ),
    );
    let _curl_log_env = EnvGuard::set("FAKE_CURL_LOG", Some(log.to_str().unwrap()));
    let _forgejo_url = EnvGuard::set(
        "CGEAR_FORGEJO_URL",
        Some("http://scm.example.test:3000/forgejo/api/v1/"),
    );
    let original_path = std::env::var("PATH").unwrap_or_default();
    let scoped_path = format!("{}:{original_path}", bin.display());
    let _path = EnvGuard::set("PATH", Some(&scoped_path));

    for reference in [
        "12",
        "#12",
        "http://scm.example.test:3000/forgejo/team/app/pulls/12",
        "http://scm.example.test:3000/forgejo/team/app/pulls/12/files?marker=user-url",
    ] {
        let pr = resolve_pull_request(&repo, reference)
            .unwrap_or_else(|error| panic!("expected success for {reference}: {error:#}"));
        assert_eq!(pr.forge, ForgeKind::Forgejo);
        assert_eq!(pr.repo, "team/app");
        assert_eq!(pr.number, 12);
        assert_eq!(pr.title, "Forgejo lookup");
        assert_eq!(pr.url, "http://scm.example.test:3000/forgejo/team/app/pulls/12");
        assert_eq!(pr.state, PullRequestState::Open);
        assert_eq!(pr.head_branch, "feature/forgejo");
        assert_eq!(pr.head_sha.as_deref(), Some(FORGEJO_HEAD_SHA));
        assert_eq!(pr.is_cross_repository, Some(true));
        assert_eq!(pr.head_repository_name_with_owner.as_deref(), Some("dev/fork"));
        assert_eq!(pr.head_repository_owner_login.as_deref(), Some("dev"));
        assert_eq!(pr.base_branch, "main");
        assert_eq!(pr.review_state, PullRequestReviewState::None);
        assert_eq!(pr.ci_status, CiCheckStatus::None);
        assert!(pr.checks.is_empty());
        assert_eq!(pr.updated_at.as_deref(), Some("2026-12-23T04:00:00Z"));
    }
    let log_text = fs::read_to_string(&log).expect("curl log");
    let expected_line = "GET http://scm.example.test:3000/forgejo/api/v1/repos/team/app/pulls/12";
    let lines: Vec<&str> = log_text.lines().collect();
    assert_eq!(lines.len(), 4, "{log_text}");
    assert!(
        lines.iter().all(|line| *line == expected_line),
        "{log_text}"
    );
    assert!(!log_text.contains("user-url"), "{log_text}");

    let rejected_before_cli = [
        "feature/forgejo",
        "0",
        "#012",
        "https://scm.example.test:3000/forgejo/team/app/pulls/12",
        "http://scm.example.test:3001/forgejo/team/app/pulls/12",
        "http://scm.example.test:3000/team/app/pulls/12",
        "http://scm.example.test:3000/forgejo2/team/app/pulls/12",
        "http://scm.example.test:3000/forgejo/other/app/pulls/12",
        "http://scm.example.test:3000/forgejo/team/app/pull/12",
        "http://scm.example.test:3000/forgejo/team/app/pulls/0",
        "http://scm.example.test:3000/forgejo/team/app/pulls/012",
        "http://user@scm.example.test:3000/forgejo/team/app/pulls/12",
        "https://github.com/team/app/pull/12",
        "https://gitlab.com/team/app/-/merge_requests/12",
    ];
    for reference in rejected_before_cli {
        assert!(
            resolve_pull_request(&repo, reference).is_err(),
            "expected rejection for {reference}"
        );
    }
    assert_eq!(
        fs::read_to_string(&log).expect("curl log"),
        log_text,
        "invalid references must not spawn curl"
    );
    let wrong_repo = resolve_pull_request(
        &repo,
        "http://scm.example.test:3000/forgejo/other/app/pulls/12",
    )
    .expect_err("other repo URL must fail");
    assert!(
        format!("{wrong_repo:#}").contains("not the current repository `team/app`"),
        "{wrong_repo:#}"
    );
    let missing_mount =
        resolve_pull_request(&repo, "http://scm.example.test:3000/team/app/pulls/12")
            .expect_err("missing mount must fail");
    assert!(
        format!("{missing_mount:#}").contains("Forgejo subpath"),
        "{missing_mount:#}"
    );

    for (reference, expected) in [
        ("13", "different pull request number"),
        ("14", "not the current repository"),
        ("15", "Forgejo subpath"),
    ] {
        let error = resolve_pull_request(&repo, reference)
            .expect_err("response URL or number mismatch must fail");
        assert!(
            format!("{error:#}").contains(expected),
            "{reference}: {error:#}"
        );
    }
}

#[test]
fn forgejo_public_repository_rejects_extra_mount_path() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("forgejo-public");
    let repo = temp.join("repo");
    init_repo(
        &repo,
        "main",
        Some("https://codeberg.org/team/app.git"),
    );
    let bin = temp.join("bin");
    fs::create_dir_all(&bin).expect("bin dir");
    let log = temp.join("curl.log");
    let fake_curl = bin.join("curl");
    write_executable(
        &fake_curl,
        &format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
log="${{FAKE_CURL_LOG:?}}"
url="${{!#}}"
printf 'GET %s\n' "$url" >> "$log"
if [[ "$url" == "https://codeberg.org/api/v1/repos/team/app/pulls/5" ]]; then
  cat <<'EOF'
{{"number":5,"title":"Codeberg","html_url":"https://codeberg.org/team/app/pulls/5","state":"open","merged":false,"head":{{"ref":"topic","sha":"{FORGEJO_HEAD_SHA}","repo":{{"full_name":"team/app","owner":{{"login":"team"}}}}}},"base":{{"ref":"main","repo":{{"full_name":"team/app"}}}}}}
EOF
  exit 0
fi
echo "unexpected fake curl request: $url" >&2
exit 22
"#
        ),
    );
    let _curl_log_env = EnvGuard::set("FAKE_CURL_LOG", Some(log.to_str().unwrap()));
    let original_path = std::env::var("PATH").unwrap_or_default();
    let scoped_path = format!("{}:{original_path}", bin.display());
    let _path = EnvGuard::set("PATH", Some(&scoped_path));

    let pr = resolve_pull_request(&repo, "https://codeberg.org/team/app/pulls/5")
        .expect("public Forgejo URL");
    assert_eq!(pr.number, 5);
    assert_eq!(pr.is_cross_repository, Some(false));
    assert!(!repo.join(".git/FETCH_HEAD").exists());

    for reference in [
        "https://codeberg.org/forgejo/team/app/pulls/5",
        "https://codeberg.org/team/app/pull/5",
        "https://codeberg.org/other/app/pulls/5",
        "https://codeberg.org:8443/team/app/pulls/5",
        "http://codeberg.org/team/app/pulls/5",
    ] {
        assert!(
            resolve_pull_request(&repo, reference).is_err(),
            "expected rejection for {reference}"
        );
    }
    let log_text = fs::read_to_string(&log).expect("curl log");
    assert_eq!(
        log_text,
        "GET https://codeberg.org/api/v1/repos/team/app/pulls/5\n"
    );
}

#[test]
fn unsupported_or_missing_remote_never_spawns_forge_tools() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let _env = isolate_forge_env();
    let temp = TempDir::new("unsupported");
    let repo = temp.join("repo");
    init_repo(
        &repo,
        "main",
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

    for reference in [
        "42",
        "#42",
        "https://gitlab.example.test/team/app/-/merge_requests/42",
        "https://github.com/team/app/pull/42",
    ] {
        let error = resolve_pull_request(&repo, reference)
            .expect_err("unsupported remote must fail");
        let text = format!("{error:#}");
        assert!(
            text.contains("Unsupported git remote host")
                && text.contains("gitlab.example.test")
                && text.contains("Only GitHub and Forgejo remotes are supported"),
            "{reference}: {text}"
        );
    }
    assert!(!gh_marker.exists(), "gh must not run for unsupported hosts");
    assert!(!curl_marker.exists(), "curl must not run for unsupported hosts");

    let no_remote = temp.join("no-remote");
    init_repo(&no_remote, "main", None);
    let error = resolve_pull_request(&no_remote, "42").expect_err("missing remote must fail");
    assert!(
        format!("{error:#}").contains("No GitHub or Forgejo git remote detected"),
        "{error:#}"
    );
    assert!(!gh_marker.exists());
    assert!(!curl_marker.exists());
}
