//! Forge & Pull Request integration for GitHub (`gh` CLI) and Forgejo (REST API via `curl`).
//!
//! Detects supported hosts from the workspace's Git remote using the same ownership rules as
//! upstream source-control definitions: GitHub claims `github.com`, `*.ghe.com`, and hosts with
//! a `github` label; Forgejo claims `codeberg.org` and hosts with a `forgejo` or `gitea` label.
//! Arbitrary self-hosted hosts opt in explicitly through `CGEAR_GITHUB_HOST` or
//! `CGEAR_FORGEJO_URL` / `FORGEJO_URL` / `CGEAR_FORGEJO_API_BASE`. Unknown hosts are reported as
//! unsupported rather than misidentified as Forgejo.
//!
//! Resolves the pull request associated with the current branch, creates PRs, fetches CI check
//! logs, and triggers CI reruns.

use std::path::Path;
use std::process::Command;

use anyhow::{Context, Result, anyhow, bail, ensure};
use cgear_contracts::{
    CiCheckStatus, CiLogsResult, CiRerunResult, ForgeKind, GlobalPullRequestListState,
    IsoDateTime, PullRequestCheck, PullRequestCreateRequest, PullRequestDiffFile,
    PullRequestDiffFileStatus, PullRequestDiffResponse, PullRequestInfo, PullRequestReviewState,
    PullRequestState, ThreadPullRequestSnapshot,
};
use serde_json::{Value, json};

pub const DEFAULT_MAX_CI_LOG_BYTES: usize = 64 * 1024;
pub const DEFAULT_PR_LIST_LIMIT: usize = 30;
pub const MAX_PR_LIST_LIMIT: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForgeRemote {
    pub forge: ForgeKind,
    pub host: String,
    pub scheme: String,
    pub owner: String,
    pub repo: String,
}

fn nonempty_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

impl ForgeRemote {
    pub fn slug(&self) -> String {
        format!("{}/{}", self.owner, self.repo)
    }

    pub fn api_base(&self) -> String {
        if let Some(override_base) = nonempty_env("CGEAR_FORGEJO_API_BASE") {
            return override_base.trim_end_matches('/').to_owned();
        }
        if let Some(url) = nonempty_env("CGEAR_FORGEJO_URL").or_else(|| nonempty_env("FORGEJO_URL"))
        {
            let trimmed = url.trim_end_matches('/');
            if trimmed.ends_with("/api/v1") {
                return trimmed.to_owned();
            }
            return format!("{trimmed}/api/v1");
        }
        format!("{}://{}/api/v1", self.scheme, self.host)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedRemoteUrl {
    scheme: String,
    /// Lower-case host, keeping an HTTP/HTTPS port when the remote names one.
    host: String,
    /// Lower-case host without a port.
    hostname: String,
    path: String,
    is_http: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ConfiguredHost {
    pub(crate) scheme: Option<String>,
    pub(crate) mount: String,
    pub(crate) host: String,
    pub(crate) hostname: String,
}

/// Splits `[userinfo@]host[:port]` and returns `(host, hostname)` in lower case.
fn split_authority(authority: &str) -> Option<(String, String)> {
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if host_port.is_empty()
        || host_port
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        return None;
    }
    if let Some(rest) = host_port.strip_prefix('[') {
        let close = rest.find(']')?;
        let inside = &rest[..close];
        if inside.is_empty() {
            return None;
        }
        let tail = &rest[close + 1..];
        let host = if tail.is_empty() {
            format!("[{inside}]")
        } else {
            let port = tail.strip_prefix(':')?;
            if port.is_empty() || !port.chars().all(|character| character.is_ascii_digit()) {
                return None;
            }
            format!("[{inside}]:{port}")
        };
        return Some((host.to_ascii_lowercase(), inside.to_ascii_lowercase()));
    }
    if let Some((host, port)) = host_port.rsplit_once(':') {
        if host.is_empty()
            || host.contains(':')
            || port.is_empty()
            || !port.chars().all(|character| character.is_ascii_digit())
        {
            return None;
        }
        return Some((
            format!("{host}:{port}").to_ascii_lowercase(),
            host.to_ascii_lowercase(),
        ));
    }
    let host = host_port.to_ascii_lowercase();
    Some((host.clone(), host))
}

fn parse_remote_url(raw_url: &str) -> Option<ParsedRemoteUrl> {
    let url = raw_url.trim();
    if url.is_empty()
        || url.starts_with('/')
        || url.starts_with('.')
        || url.starts_with('~')
        || url.starts_with('-')
    {
        return None;
    }

    let (scheme, host, hostname, path, is_http) =
        if let Some((raw_scheme, rest)) = url.split_once("://") {
            let scheme = raw_scheme.to_ascii_lowercase();
            if !matches!(scheme.as_str(), "http" | "https" | "ssh" | "git") {
                return None;
            }
            let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            let authority = &rest[..authority_end];
            let (host_with_port, hostname) = split_authority(authority)?;
            let path_rest = &rest[authority_end..];
            let path_segment = if path_rest.starts_with('/') {
                path_rest.split(['?', '#']).next().unwrap_or("")
            } else {
                ""
            };
            let path = path_segment.trim_start_matches('/').to_owned();
            let is_http = scheme == "http" || scheme == "https";
            let web_scheme = if scheme == "http" {
                "http".to_owned()
            } else {
                "https".to_owned()
            };
            let host = if is_http {
                host_with_port
            } else {
                // SSH and git URLs do not name the web origin; drop any transport port.
                hostname.clone()
            };
            (web_scheme, host, hostname, path, is_http)
        } else {
            // SCP-like syntax: `git@github.com:owner/repo.git` or `github.com:owner/repo.git`.
            let colon = url.find(':')?;
            let left = &url[..colon];
            let right = &url[colon + 1..];
            if left.is_empty()
                || left.contains('/')
                || left.contains('\\')
                || left.starts_with('-')
                || right.starts_with('-')
            {
                return None;
            }
            let (host_with_port, hostname) = split_authority(left)?;
            if host_with_port != hostname {
                // SCP-like syntax has no port component.
                return None;
            }
            (
                "https".to_owned(),
                hostname.clone(),
                hostname,
                right.trim_start_matches('/').to_owned(),
                false,
            )
        };

    if host.is_empty() || hostname.is_empty() {
        return None;
    }
    Some(ParsedRemoteUrl {
        scheme,
        host,
        hostname,
        path,
        is_http,
    })
}

fn split_owner_repo(path: &str) -> Option<(String, String)> {
    let clean_path = path.trim_start_matches('/').trim_end_matches('/');
    let clean_path = clean_path.strip_suffix(".git").unwrap_or(clean_path);
    let mut segments = clean_path.split('/');
    let owner = segments.next()?.to_owned();
    let repo = segments.next()?.to_owned();
    if segments.next().is_some()
        || [&owner, &repo].iter().any(|s| {
            matches!(s.as_str(), "" | "." | "..")
                || s.chars()
                    .any(|c| c.is_control() || c.is_whitespace() || "%?#\\".contains(c))
        })
    {
        return None;
    }
    Some((owner, repo))
}

fn parse_configured_host(raw: &str) -> Option<ConfiguredHost> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, without_scheme) = trimmed
        .split_once("://")
        .map(|(scheme, rest)| (Some(scheme.to_ascii_lowercase()), rest))
        .unwrap_or((None, trimmed));
    let authority_end = without_scheme
        .find(['/', '?', '#'])
        .unwrap_or(without_scheme.len());
    let authority = &without_scheme[..authority_end];
    if authority.is_empty() {
        return None;
    }
    let (host, hostname) = split_authority(authority)?;
    let path = without_scheme[authority_end..]
        .split(['?', '#'])
        .next()?
        .trim_end_matches('/');
    let mount = path
        .strip_suffix("/api/v1")
        .unwrap_or(path)
        .trim_matches('/')
        .to_owned();
    Some(ConfiguredHost {
        scheme,
        host,
        hostname,
        mount,
    })
}

pub(crate) fn configured_github_host() -> Option<ConfiguredHost> {
    nonempty_env("CGEAR_GITHUB_HOST").and_then(|value| parse_configured_host(&value))
}

pub(crate) fn configured_forgejo_hosts() -> Vec<ConfiguredHost> {
    ["CGEAR_FORGEJO_API_BASE", "CGEAR_FORGEJO_URL", "FORGEJO_URL"]
        .into_iter()
        .filter_map(nonempty_env)
        .filter_map(|value| parse_configured_host(&value))
        .collect()
}

fn configured_host_matches(remote: &ParsedRemoteUrl, configured: &ConfiguredHost) -> bool {
    if remote.is_http {
        remote.host == configured.host
    } else {
        remote.hostname == configured.hostname
    }
}

/// Matches upstream `isGitHubHost`: `github.com`, `*.ghe.com`, or a `github` host label.
pub(crate) fn is_github_hostname(hostname: &str) -> bool {
    let hostname = hostname.to_ascii_lowercase();
    hostname == "github.com"
        || hostname.ends_with(".ghe.com")
        || hostname.split('.').any(|label| label == "github")
}

/// Matches upstream `isForgejoHost`: Codeberg, or a `forgejo`/`gitea` host label.
pub(crate) fn is_forgejo_hostname(hostname: &str) -> bool {
    let hostname = hostname.to_ascii_lowercase();
    hostname == "codeberg.org"
        || hostname
            .split('.')
            .any(|label| label == "forgejo" || label == "gitea")
}

/// Parses a supported Git remote URL (SSH or HTTP/HTTPS) into a `ForgeRemote`.
///
/// Unknown hosts return `None`; explicit self-hosted host configuration is honored.
pub fn parse_forge_remote(raw_url: &str) -> Option<ForgeRemote> {
    let parsed = parse_remote_url(raw_url)?;
    let configured = configured_forgejo_hosts()
        .into_iter()
        .find(|c| configured_host_matches(&parsed, c));

    let forge = if is_github_hostname(&parsed.hostname)
        || configured_github_host()
            .is_some_and(|configured| configured_host_matches(&parsed, &configured))
    {
        ForgeKind::Github
    } else if is_forgejo_hostname(&parsed.hostname) || configured.is_some() {
        ForgeKind::Forgejo
    } else {
        return None;
    };

    // HTTP paths include the web mount. SSH normally uses just owner/repo.
    let mut path = parsed.path.as_str();
    if forge == ForgeKind::Forgejo && parsed.is_http {
        if let Some(config) = configured.filter(|c| !c.mount.is_empty()) {
            path = path.strip_prefix(&config.mount)?.strip_prefix('/')?;
        }
    }
    let (owner, repo) = split_owner_repo(path)?;
    if forge == ForgeKind::Github
        && !owner
            .chars()
            .chain(repo.chars())
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return None;
    }
    Some(ForgeRemote {
        forge,
        host: parsed.host,
        scheme: parsed.scheme,
        owner,
        repo,
    })
}

fn run_git(root: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .with_context(|| format!("failed to invoke git {:?}", args))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        bail!("git {:?} failed: {}", args, stderr);
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub fn current_branch(root: impl AsRef<Path>) -> Option<String> {
    let branch = run_git(root.as_ref(), &["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
    if branch.is_empty() || branch == "HEAD" {
        None
    } else {
        Some(branch)
    }
}

#[derive(Debug)]
enum RemoteDetection {
    Supported(ForgeRemote),
    Unsupported { host: String },
    None,
}

fn inspect_remote_url(url: &str, first_unsupported: &mut Option<String>) -> Option<ForgeRemote> {
    if let Some(remote) = parse_forge_remote(url) {
        return Some(remote);
    }
    if first_unsupported.is_none() {
        if let Some(parsed) = parse_remote_url(url) {
            if parsed.path.contains('/') {
                *first_unsupported = Some(parsed.host);
            }
        }
    }
    None
}

fn detect_forge_remote_state(root: &Path) -> RemoteDetection {
    let mut first_unsupported = None;
    if let Ok(url) = run_git(root, &["remote", "get-url", "origin"]) {
        if let Some(remote) = inspect_remote_url(&url, &mut first_unsupported) {
            return RemoteDetection::Supported(remote);
        }
    }
    if let Ok(remotes) = run_git(root, &["remote"]) {
        for name in remotes.lines().map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(url) = run_git(root, &["remote", "get-url", name]) {
                if let Some(remote) = inspect_remote_url(&url, &mut first_unsupported) {
                    return RemoteDetection::Supported(remote);
                }
            }
        }
    }
    match first_unsupported {
        Some(host) => RemoteDetection::Unsupported { host },
        None => RemoteDetection::None,
    }
}

fn remote_detection_error(detection: RemoteDetection) -> anyhow::Error {
    match detection {
        RemoteDetection::Unsupported { host } => anyhow!(
            "Unsupported git remote host `{host}`. Only GitHub and Forgejo remotes are supported."
        ),
        RemoteDetection::Supported(_) | RemoteDetection::None => {
            anyhow!("No GitHub or Forgejo git remote detected in workspace.")
        }
    }
}

pub(crate) fn require_forge_remote(root: &Path) -> Result<ForgeRemote> {
    match detect_forge_remote_state(root) {
        RemoteDetection::Supported(remote) => Ok(remote),
        other => Err(remote_detection_error(other)),
    }
}

pub fn detect_forge_remote(root: impl AsRef<Path>) -> Option<ForgeRemote> {
    match detect_forge_remote_state(root.as_ref()) {
        RemoteDetection::Supported(remote) => Some(remote),
        RemoteDetection::Unsupported { .. } | RemoteDetection::None => None,
    }
}

fn gh_bin() -> String {
    std::env::var("CGEAR_GH_BIN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "gh".to_owned())
}

pub(crate) fn forgejo_token() -> Option<String> {
    for key in ["CGEAR_FORGEJO_TOKEN", "FORGEJO_TOKEN", "GITEA_TOKEN"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

pub(crate) fn run_gh(root: &Path, args: &[&str]) -> Result<(bool, String, String)> {
    let bin = gh_bin();
    let output = Command::new(&bin)
        .args(args)
        .current_dir(root)
        .output()
        .with_context(|| format!("failed to run `{bin}`"))?;
    Ok((
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

pub(crate) fn run_gh_with_stdin(root: &Path, args: &[&str], stdin_bytes: &[u8]) -> Result<(bool, String, String)> {
    use std::io::Write;
    use std::process::Stdio;
    let bin = gh_bin();
    let mut child = Command::new(&bin)
        .args(args)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("failed to run `{bin}`"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(stdin_bytes)
            .with_context(|| format!("failed to write stdin to `{bin}`"))?;
    }
    let output = child
        .wait_with_output()
        .with_context(|| format!("failed waiting for `{bin}`"))?;
    Ok((
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

pub(crate) fn run_curl_json(method: &str, url: &str, token: Option<&str>, body: Option<&Value>) -> Result<Value> {
    let mut cmd = Command::new("curl");
    cmd.args(["-sS", "-f", "-X", method, "--max-time", "15"]);
    cmd.args(["-H", "Accept: application/json"]);
    if let Some(tok) = token {
        cmd.args(["-H", &format!("Authorization: token {tok}")]);
    }
    if let Some(payload) = body {
        cmd.args(["-H", "Content-Type: application/json"]);
        cmd.args(["-d", &payload.to_string()]);
    }
    cmd.arg(url);
    let output = cmd.output().context("failed to run curl for Forgejo API")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        bail!(
            "Forgejo API {method} {url} failed: {}",
            if !stderr.is_empty() { stderr } else { stdout }
        );
    }
    let text = String::from_utf8_lossy(&output.stdout);
    if text.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&text).context("invalid JSON from Forgejo API")
}

fn run_curl_text(url: &str, token: Option<&str>) -> Result<String> {
    let mut cmd = Command::new("curl");
    cmd.args(["-sS", "-f", "--max-time", "20"]);
    if let Some(tok) = token {
        cmd.args(["-H", &format!("Authorization: token {tok}")]);
    }
    cmd.arg(url);
    let output = cmd.output().context("failed to run curl for Forgejo API")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        bail!("Forgejo API GET {url} failed: {stderr}");
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn summarize_checks(checks: &[PullRequestCheck]) -> (CiCheckStatus, u32, u32, u32) {
    let mut passed = 0u32;
    let mut failed = 0u32;
    let mut pending = 0u32;
    for check in checks {
        match check.status {
            CiCheckStatus::Passing => passed += 1,
            CiCheckStatus::Failing => failed += 1,
            CiCheckStatus::Pending => pending += 1,
            CiCheckStatus::Neutral | CiCheckStatus::None => {}
        }
    }
    let overall = if checks.is_empty() {
        CiCheckStatus::None
    } else if failed > 0 {
        CiCheckStatus::Failing
    } else if pending > 0 {
        CiCheckStatus::Pending
    } else if passed > 0 {
        CiCheckStatus::Passing
    } else {
        CiCheckStatus::Neutral
    };
    (overall, passed, failed, pending)
}

fn extract_gh_run_id_from_url(url: &str) -> Option<String> {
    // e.g. https://github.com/owner/repo/actions/runs/123456789/job/987654
    let after = url.split("/actions/runs/").nth(1)?;
    let id = after.split('/').next()?.trim();
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) {
        Some(id.to_owned())
    } else {
        None
    }
}

#[derive(Debug)]
struct PrSource {
    cross_repo: Option<bool>,
    full_name: Option<String>,
    owner: Option<String>,
}

fn source_component(name: &str) -> Option<&str> {
    let name = name.trim();
    (!matches!(name, "" | "." | "..")
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || "-_.".contains(ch)))
    .then_some(name)
}

// A missing source object can mean a deleted fork. It is never evidence of a local branch.
fn pr_source(pr: &Value, base: &str, forge: ForgeKind) -> PrSource {
    let (repo, owner, declared) = match forge {
        ForgeKind::Github => (
            pr.get("headRepository"),
            pr.pointer("/headRepositoryOwner/login"),
            pr.get("isCrossRepository").and_then(Value::as_bool),
        ),
        ForgeKind::Forgejo => (
            pr.pointer("/head/repo"),
            pr.pointer("/head/repo/owner/login"),
            None,
        ),
    };
    let owner = owner.and_then(Value::as_str).and_then(source_component);
    let full = repo
        .and_then(|r| {
            r.get(match forge {
                ForgeKind::Github => "nameWithOwner",
                ForgeKind::Forgejo => "full_name",
            })
        })
        .and_then(Value::as_str);
    let parts = match full {
        Some(name) => name
            .split_once('/')
            .and_then(|(o, n)| Some((source_component(o)?, source_component(n)?))),
        None => owner.zip(
            repo.and_then(|r| r.get("name"))
                .and_then(Value::as_str)
                .and_then(source_component),
        ),
    };
    let full_name = parts.map(|(o, n)| format!("{o}/{n}"));
    let different = full_name
        .as_ref()
        .map(|name| !name.eq_ignore_ascii_case(base));
    let deleted_fork = matches!(forge, ForgeKind::Forgejo)
        && repo.is_some_and(Value::is_null)
        && pr.pointer("/base/repo").is_some_and(Value::is_object);
    let cross_repo = if declared == Some(true) || different == Some(true) || deleted_fork {
        Some(true)
    } else {
        different.or(declared)
    };
    PrSource {
        cross_repo,
        full_name,
        owner: parts.map(|(o, _)| o).or(owner).map(str::to_owned),
    }
}

// A hosting service can omit the tip. Never infer it from the local tracking ref.
fn pr_head_sha(value: Option<&Value>) -> Option<String> {
    let sha = value?.as_str()?.trim();
    (matches!(sha.len(), 40 | 64)
        && sha.bytes().all(|b| b.is_ascii_hexdigit())
        && sha.bytes().any(|b| b != b'0'))
        .then(|| sha.to_ascii_lowercase())
}

/// Parses `gh pr view --json ...` output into a `PullRequestInfo`.
pub fn parse_github_pr_json(repo: &str, value: &Value) -> Result<PullRequestInfo> {
    let number = value
        .get("number")
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow!("missing PR number in gh output"))?;
    let title = value
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let url = value
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let head_branch = value
        .get("headRefName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let base_branch = value
        .get("baseRefName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let is_draft = value
        .get("isDraft")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let raw_state = value
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("OPEN")
        .to_ascii_uppercase();
    let state = match raw_state.as_str() {
        "MERGED" => PullRequestState::Merged,
        "CLOSED" => PullRequestState::Closed,
        _ if is_draft => PullRequestState::Draft,
        _ => PullRequestState::Open,
    };
    let review_state = match value
        .get("reviewDecision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "APPROVED" => PullRequestReviewState::Approved,
        "CHANGES_REQUESTED" => PullRequestReviewState::ChangesRequested,
        "REVIEW_REQUIRED" => PullRequestReviewState::ReviewRequired,
        "COMMENTED" => PullRequestReviewState::Commented,
        _ => PullRequestReviewState::None,
    };

    let mut checks = Vec::new();
    if let Some(arr) = value.get("statusCheckRollup").and_then(Value::as_array) {
        for item in arr {
            let name = item
                .get("name")
                .or_else(|| item.get("context"))
                .and_then(Value::as_str)
                .unwrap_or("check")
                .to_owned();
            let details_url = item
                .get("detailsUrl")
                .or_else(|| item.get("targetUrl"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let run_id = details_url.as_deref().and_then(extract_gh_run_id_from_url);
            let conclusion_raw = item
                .get("conclusion")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let state_raw = item
                .get("state")
                .or_else(|| item.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let normalized = conclusion_raw.unwrap_or(state_raw).to_ascii_uppercase();
            let status = match normalized.as_str() {
                "SUCCESS" => CiCheckStatus::Passing,
                "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED"
                | "STARTUP_FAILURE" => CiCheckStatus::Failing,
                "PENDING" | "IN_PROGRESS" | "QUEUED" | "EXPECTED" | "WAITING" | "REQUESTED" => {
                    CiCheckStatus::Pending
                }
                "NEUTRAL" | "SKIPPED" | "STALE" => CiCheckStatus::Neutral,
                _ => CiCheckStatus::None,
            };
            checks.push(PullRequestCheck {
                name,
                status,
                conclusion: conclusion_raw.map(|s| s.to_ascii_lowercase()),
                details_url,
                run_id,
            });
        }
    }

    let (ci_status, checks_passed, checks_failed, checks_pending) = summarize_checks(&checks);
    let updated_at = value
        .get("updatedAt")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let body = value.get("body").and_then(Value::as_str).map(str::to_owned);
    let author = value
        .pointer("/author/login")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let additions = value
        .get("additions")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let deletions = value
        .get("deletions")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let changed_files = value
        .get("changedFiles")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());

    let source = pr_source(value, repo, ForgeKind::Github);
    Ok(PullRequestInfo {
        forge: ForgeKind::Github,
        repo: repo.to_owned(),
        number,
        title,
        url,
        state,
        head_branch,
        is_cross_repository: source.cross_repo,
        head_repository_name_with_owner: source.full_name,
        head_repository_owner_login: source.owner,
        head_sha: pr_head_sha(value.get("headRefOid")),
        base_branch,
        review_state,
        ci_status,
        checks,
        checks_passed,
        checks_failed,
        checks_pending,
        updated_at,
        body,
        author,
        additions,
        deletions,
        changed_files,
    })
}

const GITHUB_PR_VIEW_JSON_FIELDS: &str = "number,title,url,state,isDraft,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner,baseRefName,reviewDecision,statusCheckRollup,updatedAt,body,author,additions,deletions,changedFiles,mergeable";
const GITHUB_PR_LIST_JSON_FIELDS: &str = "number,title,url,state,isDraft,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner,baseRefName,reviewDecision,statusCheckRollup,updatedAt,author,additions,deletions,changedFiles";

fn pr_matches_query(pr: &PullRequestInfo, query: &str) -> bool {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return true;
    }
    let haystack = format!(
        "#{} {} {} {} {} {}",
        pr.number,
        pr.title,
        pr.repo,
        pr.head_branch,
        pr.base_branch,
        pr.author.as_deref().unwrap_or("")
    )
    .to_ascii_lowercase();
    q.split_whitespace().all(|term| haystack.contains(term))
}

/// Lists pull requests with review/CI/diff metadata in the workspace's GitHub or Forgejo repository.
/// Returns `(pull_requests, truncated)`.
pub fn list_pull_requests_with_details(
    cwd: impl AsRef<Path>,
    state: GlobalPullRequestListState,
    query: Option<&str>,
    limit: usize,
) -> Result<(Vec<PullRequestInfo>, bool)> {
    let root = cwd.as_ref();
    let remote = require_forge_remote(root)?;
    let limit = limit.clamp(1, MAX_PR_LIST_LIMIT);
    let query = query.map(str::trim).filter(|s| !s.is_empty());

    match remote.forge {
        ForgeKind::Github => {
            let limit_str = limit.to_string();
            let mut args = vec![
                "pr".to_owned(),
                "list".to_owned(),
                "--state".to_owned(),
                state.as_str().to_owned(),
                "--limit".to_owned(),
                limit_str,
                "--json".to_owned(),
                GITHUB_PR_LIST_JSON_FIELDS.to_owned(),
            ];
            if let Some(q) = query {
                args.push("--search".to_owned());
                args.push(q.to_owned());
            }
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let (ok, stdout, stderr) = run_gh(root, &arg_refs)?;
            if !ok {
                bail!("gh pr list failed: {}", stderr.trim());
            }
            let rows: Vec<Value> =
                serde_json::from_str(&stdout).context("invalid JSON from gh pr list")?;
            let slug = remote.slug();
            let mut prs = Vec::with_capacity(rows.len());
            for row in rows {
                if let Ok(pr) = parse_github_pr_json(&slug, &row) {
                    prs.push(pr);
                }
            }
            let truncated = prs.len() >= limit;
            Ok((prs, truncated))
        }
        ForgeKind::Forgejo => {
            let base = remote.api_base();
            let token = forgejo_token();
            let api_state = match state {
                GlobalPullRequestListState::Open => "open",
                GlobalPullRequestListState::Closed | GlobalPullRequestListState::Merged => "closed",
                GlobalPullRequestListState::All => "all",
            };
            // Fetch extra rows when filtering client-side by merged/closed or query.
            let fetch_limit = match state {
                GlobalPullRequestListState::Merged | GlobalPullRequestListState::Closed => {
                    (limit.saturating_mul(2)).min(MAX_PR_LIST_LIMIT)
                }
                _ if query.is_some() => (limit.saturating_mul(2)).min(MAX_PR_LIST_LIMIT),
                _ => limit,
            };
            let url = format!(
                "{base}/repos/{}/{}/pulls?state={api_state}&limit={fetch_limit}",
                remote.owner, remote.repo
            );
            let val = run_curl_json("GET", &url, token.as_deref(), None)?;
            let rows = val
                .as_array()
                .context("expected JSON array from Forgejo pulls list")?;
            let mut prs = Vec::new();
            for row in rows {
                let Ok(pr) = parse_forgejo_pr_detail(&remote, row) else {
                    continue;
                };
                let state_ok = match state {
                    GlobalPullRequestListState::Open => {
                        matches!(pr.state, PullRequestState::Open | PullRequestState::Draft)
                    }
                    GlobalPullRequestListState::Merged => pr.state == PullRequestState::Merged,
                    GlobalPullRequestListState::Closed => pr.state == PullRequestState::Closed,
                    GlobalPullRequestListState::All => true,
                };
                if !state_ok {
                    continue;
                }
                if let Some(q) = query
                    && !pr_matches_query(&pr, q)
                {
                    continue;
                }
                prs.push(pr);
                if prs.len() >= limit {
                    break;
                }
            }
            let truncated = rows.len() >= fetch_limit;
            Ok((prs, truncated))
        }
    }
}

/// Raw mergeability returned by `gh pr view --json mergeable`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PullRequestMergeableState {
    Mergeable,
    Conflicting,
    Unknown,
}

/// Parses a GitHub/Forgejo mergeability field into a normalized state.
pub fn parse_pr_mergeable_state(raw: Option<&str>) -> PullRequestMergeableState {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "MERGEABLE" | "CLEAN" => PullRequestMergeableState::Mergeable,
        "CONFLICTING" | "DIRTY" => PullRequestMergeableState::Conflicting,
        _ => PullRequestMergeableState::Unknown,
    }
}

/// Lightweight watch read combining `PullRequestInfo`, mergeability, and optional merged metadata.
#[derive(Debug, Clone)]
pub struct PullRequestWatchRead {
    pub info: PullRequestInfo,
    pub mergeable: PullRequestMergeableState,
    pub merge_commit_sha: Option<String>,
    pub merged_by: Option<String>,
}

/// Fetches a PR by URL or number for watch polling, preserving mergeability when reported.
pub fn fetch_pull_request_for_watch(
    root: &Path,
    reference: &str,
) -> Result<PullRequestWatchRead> {
    let remote = require_forge_remote(root)?;
    let number = if let Ok(parsed) = forge_lookup::parse_pull_request_url(reference) {
        parsed.number
    } else {
        reference
            .trim()
            .trim_start_matches('#')
            .parse::<u64>()
            .context("invalid PR reference for watch")?
    };
    match remote.forge {
        ForgeKind::Github => {
            let num_str = number.to_string();
            let (ok, stdout, stderr) = run_gh(
                root,
                &[
                    "pr",
                    "view",
                    &num_str,
                    "--json",
                    "number,title,url,state,isDraft,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner,baseRefName,reviewDecision,statusCheckRollup,updatedAt,body,author,additions,deletions,changedFiles,mergeable,mergeCommit,mergedBy",
                ],
            )?;
            if !ok {
                bail!("gh pr view #{number} failed: {}", stderr.trim());
            }
            let value: Value = serde_json::from_str(&stdout)
                .context("invalid JSON from gh pr view for watch")?;
            let info = parse_github_pr_json(&remote.slug(), &value)?;
            let mergeable =
                parse_pr_mergeable_state(value.get("mergeable").and_then(Value::as_str));
            let merge_commit_sha = value
                .pointer("/mergeCommit/oid")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let merged_by = value
                .pointer("/mergedBy/login")
                .and_then(Value::as_str)
                .map(str::to_owned);
            Ok(PullRequestWatchRead {
                info,
                mergeable,
                merge_commit_sha,
                merged_by,
            })
        }
        ForgeKind::Forgejo => {
            let url = format!(
                "{}/repos/{}/{}/pulls/{number}",
                remote.api_base(),
                remote.owner,
                remote.repo
            );
            let pr = run_curl_json("GET", &url, forgejo_token().as_deref(), None)?;
            let info = parse_forgejo_pr(&remote, &pr, "")?;
            let mergeable = match pr.get("mergeable").and_then(Value::as_bool) {
                Some(true) => PullRequestMergeableState::Mergeable,
                Some(false) => PullRequestMergeableState::Conflicting,
                None => PullRequestMergeableState::Unknown,
            };
            let merge_commit_sha = pr
                .get("merge_commit_sha")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let merged_by = pr
                .pointer("/merged_by/login")
                .and_then(Value::as_str)
                .map(str::to_owned);
            Ok(PullRequestWatchRead {
                info,
                mergeable,
                merge_commit_sha,
                merged_by,
            })
        }
    }
}

fn fetch_github_pr(
    root: &Path,
    remote: &ForgeRemote,
    branch: &str,
    created_url: Option<&str>,
) -> Result<Option<PullRequestInfo>> {
    let number = created_url
        .map(|url| {
            url.rsplit_once("/pull/")
                .and_then(|(_, id)| id.parse::<u64>().ok())
                .filter(|id| *id != 0)
                .context("PR created but gh returned no usable pull request number")
        })
        .transpose()?;
    let reference = number.map(|id| id.to_string());
    let (ok, stdout, stderr) = run_gh(
        root,
        &[
            "pr",
            "view",
            reference.as_deref().unwrap_or(branch),
            "--json",
            GITHUB_PR_VIEW_JSON_FIELDS,
        ],
    )?;
    if !ok {
        let lower = stderr.to_ascii_lowercase();
        if lower.contains("no pull requests found")
            || lower.contains("could not resolve to a pullrequest")
            || lower.contains("not found")
        {
            return Ok(None);
        }
        bail!("gh pr view failed: {}", stderr.trim());
    }
    let value: Value = serde_json::from_str(&stdout).context("invalid JSON from gh pr view")?;
    let pr = parse_github_pr_json(&remote.slug(), &value)?;
    // gh also accepts PR numbers, so a numeric branch can resolve to another head.
    Ok((pr.head_branch == branch
        && number.is_none_or(|id| pr.number == id)
        && created_url.is_none_or(|url| pr.url == url))
    .then_some(pr))
}

fn fetch_forgejo_pr(remote: &ForgeRemote, branch: &str) -> Result<Option<PullRequestInfo>> {
    let base = remote.api_base();
    let token = forgejo_token();
    let list_url = format!(
        "{base}/repos/{}/{}/pulls?state=all&limit=50",
        remote.owner, remote.repo
    );
    let pulls = run_curl_json("GET", &list_url, token.as_deref(), None)?;
    let Some(arr) = pulls.as_array() else {
        return Ok(None);
    };
    let Some(pr) = arr.iter().find(|item| {
        item.pointer("/head/ref")
            .and_then(Value::as_str)
            .is_some_and(|head| head == branch)
    }) else {
        return Ok(None);
    };

    parse_forgejo_pr(remote, pr, branch).map(Some)
}

fn parse_forgejo_pr(remote: &ForgeRemote, pr: &Value, branch: &str) -> Result<PullRequestInfo> {
    parse_forgejo_pr_with_details(remote, pr, branch, true)
}

fn parse_forgejo_pr_detail(remote: &ForgeRemote, pr: &Value) -> Result<PullRequestInfo> {
    parse_forgejo_pr_with_details(remote, pr, "", false)
}

fn parse_forgejo_pr_with_details(
    remote: &ForgeRemote,
    pr: &Value,
    branch: &str,
    fetch_details: bool,
) -> Result<PullRequestInfo> {
    let base = remote.api_base();
    let token = forgejo_token();
    let number = pr.get("number").and_then(Value::as_u64).unwrap_or(0);
    let title = pr.get("title").and_then(Value::as_str).unwrap_or("").to_owned();
    let url = pr.get("html_url").and_then(Value::as_str).unwrap_or("").to_owned();
    let head_branch = pr
        .pointer("/head/ref")
        .and_then(Value::as_str)
        .unwrap_or(branch)
        .to_owned();
    let base_branch = pr
        .pointer("/base/ref")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let merged = pr.get("merged").and_then(Value::as_bool).unwrap_or(false);
    let draft = pr.get("draft").and_then(Value::as_bool).unwrap_or(false)
        || title.starts_with("WIP:");
    let raw_state = pr.get("state").and_then(Value::as_str).unwrap_or("open");
    let state = if merged {
        PullRequestState::Merged
    } else if raw_state.eq_ignore_ascii_case("closed") {
        PullRequestState::Closed
    } else if draft {
        PullRequestState::Draft
    } else {
        PullRequestState::Open
    };

    // Fetch commit statuses if head SHA is present.
    let mut checks = Vec::new();
    let head_sha = pr_head_sha(pr.pointer("/head/sha"));
    if fetch_details && let Some(sha) = &head_sha {
        let status_url = format!(
            "{base}/repos/{}/{}/commits/{sha}/status",
            remote.owner, remote.repo
        );
        if let Ok(status_json) = run_curl_json("GET", &status_url, token.as_deref(), None) {
            if let Some(statuses) = status_json.get("statuses").and_then(Value::as_array) {
                for item in statuses {
                    let name = item
                        .get("context")
                        .and_then(Value::as_str)
                        .unwrap_or("status")
                        .to_owned();
                    let raw = item
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let status = match raw.as_str() {
                        "success" => CiCheckStatus::Passing,
                        "failure" | "error" => CiCheckStatus::Failing,
                        "pending" => CiCheckStatus::Pending,
                        _ => CiCheckStatus::Neutral,
                    };
                    let details_url = item
                        .get("target_url")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    // A commit status ID identifies neither an Actions run nor a job.
                    checks.push(PullRequestCheck {
                        name,
                        status,
                        conclusion: Some(raw),
                        details_url,
                        run_id: None,
                    });
                }
            }
        }
    }

    // Fetch reviews to derive review_state.
    let mut review_state = PullRequestReviewState::None;
    if fetch_details && number > 0 {
        let reviews_url = format!(
            "{base}/repos/{}/{}/pulls/{number}/reviews",
            remote.owner, remote.repo
        );
        if let Ok(reviews_json) = run_curl_json("GET", &reviews_url, token.as_deref(), None) {
            if let Some(reviews) = reviews_json.as_array() {
                for rev in reviews {
                    let st = rev
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_ascii_uppercase();
                    match st.as_str() {
                        "REQUEST_CHANGES" | "CHANGES_REQUESTED" => {
                            review_state = PullRequestReviewState::ChangesRequested;
                        }
                        "APPROVED" => {
                            if review_state != PullRequestReviewState::ChangesRequested {
                                review_state = PullRequestReviewState::Approved;
                            }
                        }
                        "COMMENT" | "COMMENTED" => {
                            if review_state == PullRequestReviewState::None {
                                review_state = PullRequestReviewState::Commented;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    let (ci_status, checks_passed, checks_failed, checks_pending) = summarize_checks(&checks);
    let updated_at = pr
        .get("updated_at")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let body = pr.get("body").and_then(Value::as_str).map(str::to_owned);
    let author = pr
        .pointer("/user/login")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let additions = pr
        .get("additions")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let deletions = pr
        .get("deletions")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let changed_files = pr
        .get("changed_files")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());

    let source = pr_source(pr, &remote.slug(), ForgeKind::Forgejo);
    Ok(PullRequestInfo {
        forge: ForgeKind::Forgejo,
        repo: remote.slug(),
        number,
        title,
        url,
        state,
        head_branch,
        is_cross_repository: source.cross_repo,
        head_repository_name_with_owner: source.full_name,
        head_repository_owner_login: source.owner,
        head_sha,
        base_branch,
        review_state,
        ci_status,
        checks,
        checks_passed,
        checks_failed,
        checks_pending,
        updated_at,
        body,
        author,
        additions,
        deletions,
        changed_files,
    })
}

pub(crate) fn review_branch_key(branch: &str) -> String {
    format!("branch.{branch}.cgear-pull-request")
}

pub(crate) fn review_url(root: &Path, branch: &str) -> Option<String> {
    run_git(root, &["config", "--local", "--get", &review_branch_key(branch)]).ok()
}

// A named local review branch need not share the fork's head branch name.
// Callers also check the host response's URL, number and source branch.
fn activity_checkout(root: &Path, head: &str, url: &str) -> Option<String> {
    let local = current_branch(root)?;
    let matches = match review_url(root, &local) {
        Some(marked) => marked == url,
        None => local == head,
    };
    matches.then_some(local)
}

/// Resolves the current branch's pull request snapshot for a workspace directory.
pub fn get_branch_pull_request(
    workspace_root: impl AsRef<Path>,
    branch_override: Option<&str>,
) -> ThreadPullRequestSnapshot {
    let root = workspace_root.as_ref();
    let fetched_at = IsoDateTime::now();
    let branch = branch_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| current_branch(root));
    let remote = match detect_forge_remote_state(root) {
        RemoteDetection::Supported(remote) => remote,
        RemoteDetection::Unsupported { host } => {
            return ThreadPullRequestSnapshot {
                review_local_sha: None,
                branch,
                forge: None,
                repo: None,
                pull_request: None,
                error: Some(format!(
                    "Unsupported git remote host `{host}`. Only GitHub and Forgejo remotes are supported."
                )),
                fetched_at,
            };
        }
        RemoteDetection::None => {
            return ThreadPullRequestSnapshot {
                review_local_sha: None,
                branch,
                forge: None,
                repo: None,
                pull_request: None,
                error: None,
                fetched_at,
            };
        }
    };

    let Some(ref branch_name) = branch else {
        return ThreadPullRequestSnapshot {
            review_local_sha: None,
            branch: None,
            forge: Some(remote.forge),
            repo: Some(remote.slug()),
            pull_request: None,
            error: None,
            fetched_at,
        };
    };

    let marked = review_url(root, branch_name);
    let result = if let Some(url) = marked.as_deref() {
        forge_lookup::resolve_review_branch(root, &remote, url).map(Some)
    } else {
        match remote.forge {
            ForgeKind::Github => fetch_github_pr(root, &remote, branch_name, None),
            ForgeKind::Forgejo => fetch_forgejo_pr(&remote, branch_name),
        }
    };

    match result {
        Ok(pull_request) => ThreadPullRequestSnapshot {
            review_local_sha: marked.and_then(|_| {
                if current_branch(root).as_ref() != branch.as_ref() {
                    return None;
                }
                run_git(root, &["rev-parse", "--verify", "HEAD"]).ok()
            }),
            branch,
            forge: Some(remote.forge),
            repo: Some(remote.slug()),
            pull_request,
            error: None,
            fetched_at,
        },
        Err(err) => ThreadPullRequestSnapshot {
            review_local_sha: None,
            branch,
            forge: Some(remote.forge),
            repo: Some(remote.slug()),
            pull_request: None,
            error: Some(err.to_string()),
            fetched_at,
        },
    }
}

/// Creates a pull request on GitHub or Forgejo for the workspace.
pub fn create_pull_request(
    workspace_root: impl AsRef<Path>,
    req: &PullRequestCreateRequest,
) -> Result<PullRequestInfo> {
    let root = workspace_root.as_ref();
    let title = req.title.trim();
    if title.is_empty() {
        bail!("Pull request title cannot be empty.");
    }
    let remote = require_forge_remote(root)?;
    let head_branch = req
        .head
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| current_branch(root))
        .ok_or_else(|| anyhow!("Cannot determine head branch (detached HEAD)."))?;

    match remote.forge {
        ForgeKind::Github => {
            let mut args = vec!["pr", "create", "--title", title];
            let body = req.body.as_deref().unwrap_or("");
            args.extend(["--body", body]);
            if let Some(base) = req.base.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                args.extend(["--base", base]);
            }
            args.extend(["--head", &head_branch]);
            if req.draft {
                args.push("--draft");
            }
            let (ok, stdout, stderr) = run_gh(root, &args)?;
            if !ok {
                bail!("gh pr create failed: {}", stderr.trim());
            }
            let created_url = stdout.trim().lines().last().unwrap_or("").trim();
            fetch_github_pr(root, &remote, &head_branch, Some(created_url))?
                .ok_or_else(|| anyhow!("PR created but could not be loaded via gh pr view."))
        }
        ForgeKind::Forgejo => {
            let base_branch = req
                .base
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("main");
            let effective_title = if req.draft && !title.starts_with("WIP:") {
                format!("WIP: {title}")
            } else {
                title.to_owned()
            };
            let url = format!(
                "{}/repos/{}/{}/pulls",
                remote.api_base(),
                remote.owner,
                remote.repo
            );
            let token = forgejo_token();
            let payload = json!({
                "title": effective_title,
                "body": req.body.as_deref().unwrap_or(""),
                "head": head_branch,
                "base": base_branch,
            });
            let created = run_curl_json("POST", &url, token.as_deref(), Some(&payload))?;
            let number = created["number"].as_u64().filter(|id| *id > 0)
                .context("PR created on Forgejo but the response omitted its number")?;
            let pr = run_curl_json("GET", &format!("{url}/{number}"), token.as_deref(), None)
                .context("PR created on Forgejo but could not be loaded")?;
            if pr["number"].as_u64() != Some(number)
                || pr.pointer("/head/ref").and_then(Value::as_str) != Some(head_branch.as_str())
                || pr["html_url"].as_str().is_none_or(|url| url.is_empty())
            {
                bail!("PR created on Forgejo but its identity could not be confirmed");
            }
            parse_forgejo_pr(&remote, &pr, &head_branch)
        }
    }
}

fn truncate_logs(raw: String, max_bytes: usize) -> (String, bool) {
    if raw.len() <= max_bytes {
        return (raw, false);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (raw[..end].to_owned(), true)
}

fn truncate_tail_lines(raw: String, tail_lines: usize) -> (String, bool) {
    let tail_lines = tail_lines.clamp(MIN_CI_LOG_TAIL_LINES, MAX_CI_LOG_TAIL_LINES);
    let lines: Vec<&str> = raw.lines().collect();
    if lines.len() <= tail_lines {
        return (raw, false);
    }
    let start = lines.len() - tail_lines;
    (lines[start..].join("\n"), true)
}

/// Fetches CI logs for a run ID, PR number, or the latest failing/active run on the branch.
pub fn fetch_ci_logs(
    workspace_root: impl AsRef<Path>,
    run_id: Option<&str>,
    check_name: Option<&str>,
    max_bytes: usize,
) -> Result<CiLogsResult> {
    fetch_ci_logs_with_options(workspace_root, run_id, None, check_name, None, max_bytes)
}

/// Fetches CI logs with optional PR number and `tail_lines` (`1..=2000`, default 200).
pub fn fetch_ci_logs_with_options(
    workspace_root: impl AsRef<Path>,
    run_id: Option<&str>,
    pr_number: Option<u64>,
    check_name: Option<&str>,
    tail_lines: Option<usize>,
    max_bytes: usize,
) -> Result<CiLogsResult> {
    let root = workspace_root.as_ref();
    let max_bytes = max_bytes.clamp(1024, 512 * 1024);
    let remote = require_forge_remote(root)?;
    let branch = current_branch(root);

    match remote.forge {
        ForgeKind::Github => {
            let mut resolved_run_id = run_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let mut resolved_check = check_name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            if resolved_run_id.is_none() {
                let pr_opt = if let Some(number) = pr_number {
                    let num_str = number.to_string();
                    let (ok, stdout, _) = run_gh(
                        root,
                        &["pr", "view", &num_str, "--json", GITHUB_PR_VIEW_JSON_FIELDS],
                    )?;
                    if ok {
                        serde_json::from_str::<Value>(&stdout)
                            .ok()
                            .and_then(|v| parse_github_pr_json(&remote.slug(), &v).ok())
                    } else {
                        None
                    }
                } else if let Some(ref b) = branch {
                    fetch_github_pr(root, &remote, b, None).ok().flatten()
                } else {
                    None
                };
                if let Some(pr) = pr_opt {
                    let picked = if let Some(ref wanted) = resolved_check {
                        let needle = wanted.to_ascii_lowercase();
                        pr.checks
                            .iter()
                            .find(|c| c.name.to_ascii_lowercase().contains(&needle))
                    } else {
                        pr.checks
                            .iter()
                            .find(|c| c.status == CiCheckStatus::Failing && c.run_id.is_some())
                            .or_else(|| pr.checks.iter().find(|c| c.run_id.is_some()))
                    };
                    if let Some(check) = picked {
                        resolved_run_id = check.run_id.clone();
                        if resolved_check.is_none() {
                            resolved_check = Some(check.name.clone());
                        }
                    }
                }
            }

            if resolved_run_id.is_none() {
                let mut list_args = vec![
                    "run",
                    "list",
                    "--limit",
                    "5",
                    "--json",
                    "databaseId,conclusion,status,name",
                ];
                if let Some(ref b) = branch {
                    list_args.extend(["--branch", b.as_str()]);
                }
                let (ok, stdout, _) = run_gh(root, &list_args)?;
                if ok {
                    if let Ok(Value::Array(runs)) = serde_json::from_str::<Value>(&stdout) {
                        let picked = runs
                            .iter()
                            .find(|r| {
                                r.get("conclusion")
                                    .and_then(Value::as_str)
                                    .is_some_and(|c| c.eq_ignore_ascii_case("failure"))
                            })
                            .or_else(|| runs.first());
                        if let Some(run) = picked {
                            resolved_run_id = run
                                .get("databaseId")
                                .and_then(Value::as_u64)
                                .map(|n| n.to_string());
                            if resolved_check.is_none() {
                                resolved_check =
                                    run.get("name").and_then(Value::as_str).map(str::to_owned);
                            }
                        }
                    }
                }
            }

            let target_run_id = resolved_run_id
                .ok_or_else(|| anyhow!("No GitHub Actions run found for this branch."))?;
            let (ok, stdout, stderr) =
                run_gh(root, &["run", "view", &target_run_id, "--log-failed"])?;
            let raw_logs = if ok && !stdout.trim().is_empty() {
                stdout
            } else {
                let (ok2, stdout2, stderr2) =
                    run_gh(root, &["run", "view", &target_run_id, "--log"])?;
                if !ok2 {
                    bail!(
                        "gh run view failed: {}",
                        if !stderr2.trim().is_empty() {
                            stderr2.trim()
                        } else {
                            stderr.trim()
                        }
                    );
                }
                stdout2
            };
            let (tailed, line_truncated) = match tail_lines {
                Some(lines) => truncate_tail_lines(raw_logs, lines),
                None => (raw_logs, false),
            };
            let (logs, byte_truncated) = truncate_logs(tailed, max_bytes);
            Ok(CiLogsResult {
                forge: ForgeKind::Github,
                repo: remote.slug(),
                run_id: Some(target_run_id),
                check_name: resolved_check,
                logs,
                truncated: line_truncated || byte_truncated,
            })
        }
        ForgeKind::Forgejo => {
            let token = forgejo_token();
            let base = remote.api_base();
            let target_run_id = run_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if let Some(id) = target_run_id {
                let url = format!(
                    "{base}/repos/{}/{}/actions/jobs/{id}/logs",
                    remote.owner, remote.repo
                );
                let raw = run_curl_text(&url, token.as_deref())?;
                let (tailed, line_truncated) = match tail_lines {
                    Some(lines) => truncate_tail_lines(raw, lines),
                    None => (raw, false),
                };
                let (logs, byte_truncated) = truncate_logs(tailed, max_bytes);
                return Ok(CiLogsResult {
                    forge: ForgeKind::Forgejo,
                    repo: remote.slug(),
                    run_id: Some(id),
                    check_name: check_name.map(str::to_owned),
                    logs,
                    truncated: line_truncated || byte_truncated,
                });
            }
            let url = format!(
                "{base}/repos/{}/{}/actions/tasks",
                remote.owner, remote.repo
            );
            let tasks = run_curl_json("GET", &url, token.as_deref(), None)?;
            let summary = serde_json::to_string_pretty(&tasks).unwrap_or_default();
            let (tailed, line_truncated) = match tail_lines {
                Some(lines) => truncate_tail_lines(summary, lines),
                None => (summary, false),
            };
            let (logs, byte_truncated) = truncate_logs(tailed, max_bytes);
            Ok(CiLogsResult {
                forge: ForgeKind::Forgejo,
                repo: remote.slug(),
                run_id: None,
                check_name: check_name.map(str::to_owned),
                logs,
                truncated: line_truncated || byte_truncated,
            })
        }
    }
}

/// Reruns a CI workflow run on GitHub or Forgejo.
pub fn rerun_ci(
    workspace_root: impl AsRef<Path>,
    run_id: Option<&str>,
    failed_only: bool,
) -> Result<CiRerunResult> {
    rerun_ci_with_options(workspace_root, run_id, None, None, failed_only)
}

/// Reruns a CI workflow run with optional PR number and check name filter.
pub fn rerun_ci_with_options(
    workspace_root: impl AsRef<Path>,
    run_id: Option<&str>,
    pr_number: Option<u64>,
    check_name: Option<&str>,
    failed_only: bool,
) -> Result<CiRerunResult> {
    let root = workspace_root.as_ref();
    let remote = require_forge_remote(root)?;
    let branch = current_branch(root);

    match remote.forge {
        ForgeKind::Github => {
            let mut resolved_run_id = run_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if resolved_run_id.is_none() {
                let pr_opt = if let Some(number) = pr_number {
                    let num_str = number.to_string();
                    let (ok, stdout, _) = run_gh(
                        root,
                        &["pr", "view", &num_str, "--json", GITHUB_PR_VIEW_JSON_FIELDS],
                    )?;
                    if ok {
                        serde_json::from_str::<Value>(&stdout)
                            .ok()
                            .and_then(|v| parse_github_pr_json(&remote.slug(), &v).ok())
                    } else {
                        None
                    }
                } else if let Some(ref b) = branch {
                    fetch_github_pr(root, &remote, b, None).ok().flatten()
                } else {
                    None
                };
                if let Some(pr) = pr_opt {
                    let wanted = check_name
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_ascii_lowercase());
                    let picked = if let Some(ref needle) = wanted {
                        pr.checks
                            .iter()
                            .find(|c| c.name.to_ascii_lowercase().contains(needle) && c.run_id.is_some())
                    } else {
                        pr.checks
                            .iter()
                            .find(|c| c.status == CiCheckStatus::Failing && c.run_id.is_some())
                            .or_else(|| pr.checks.iter().find(|c| c.run_id.is_some()))
                    };
                    resolved_run_id = picked.and_then(|c| c.run_id.clone());
                }
            }
            let target_run_id = resolved_run_id
                .ok_or_else(|| anyhow!("No GitHub Actions run found to rerun."))?;
            let mut args = vec!["run", "rerun", &target_run_id];
            if failed_only {
                args.push("--failed");
            }
            let (ok, stdout, stderr) = run_gh(root, &args)?;
            if !ok {
                bail!("gh run rerun failed: {}", stderr.trim());
            }
            let message = if !stdout.trim().is_empty() {
                stdout.trim().to_owned()
            } else {
                format!("Triggered rerun for GitHub Actions run {target_run_id}.")
            };
            Ok(CiRerunResult {
                forge: ForgeKind::Github,
                repo: remote.slug(),
                run_id: Some(target_run_id),
                triggered: true,
                message,
            })
        }
        ForgeKind::Forgejo => {
            let target_run_id = run_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| anyhow!("Forgejo CI rerun requires an explicit `runId`."))?;
            let token = forgejo_token();
            let url = format!(
                "{}/repos/{}/{}/actions/runs/{target_run_id}/rerun",
                remote.api_base(),
                remote.owner,
                remote.repo
            );
            let _ = run_curl_json("POST", &url, token.as_deref(), Some(&json!({})))?;
            Ok(CiRerunResult {
                forge: ForgeKind::Forgejo,
                repo: remote.slug(),
                run_id: Some(target_run_id.clone()),
                triggered: true,
                message: format!("Triggered rerun for Forgejo run {target_run_id}."),
            })
        }
    }
}

const PR_DIFF_FILE_LIMIT: usize = 100;

fn parse_pr_diff_files(
    forge: ForgeKind,
    repo: &str,
    number: u64,
    head_sha: Option<&str>,
    value: &Value,
) -> Result<PullRequestDiffResponse> {
    let rows = value
        .as_array()
        .context("expected JSON array for pull request diff files")?;
    let mut files = Vec::with_capacity(rows.len());
    let mut total_additions = 0u32;
    let mut total_deletions = 0u32;
    for item in rows {
        let path = item
            .get("filename")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .context("missing filename in pull request diff file")?
            .to_owned();
        let previous_path = item
            .get("previous_filename")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let raw_status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("changed");
        let status = match raw_status.to_ascii_lowercase().as_str() {
            "added" => PullRequestDiffFileStatus::Added,
            "modified" => PullRequestDiffFileStatus::Modified,
            "removed" | "deleted" => PullRequestDiffFileStatus::Removed,
            "renamed" => PullRequestDiffFileStatus::Renamed,
            "copied" => PullRequestDiffFileStatus::Copied,
            _ => PullRequestDiffFileStatus::Changed,
        };
        let additions = item
            .get("additions")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(0);
        let deletions = item
            .get("deletions")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(0);
        let patch = item
            .get("patch")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let patch_omitted = (patch.is_none()
            && (additions > 0 || deletions > 0 || status != PullRequestDiffFileStatus::Modified))
            .then_some(true);
        total_additions = total_additions.saturating_add(additions);
        total_deletions = total_deletions.saturating_add(deletions);
        files.push(PullRequestDiffFile {
            path,
            previous_path,
            status,
            additions,
            deletions,
            patch,
            patch_omitted,
        });
    }
    let truncated = (files.len() >= PR_DIFF_FILE_LIMIT).then_some(true);
    let head_sha = head_sha
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Ok(PullRequestDiffResponse {
        forge,
        repo: repo.to_owned(),
        number,
        head_sha,
        files,
        total_additions,
        total_deletions,
        truncated,
    })
}

/// Fetches changed files and patches for a pull request on GitHub or Forgejo.
pub fn fetch_pull_request_diff(
    root: &Path,
    forge: ForgeKind,
    repo: &str,
    number: u64,
    head_sha: Option<&str>,
) -> Result<PullRequestDiffResponse> {
    ensure!(number > 0, "Invalid PR number");
    let (owner, repo_name) = split_owner_repo(repo)
        .filter(|(o, r)| format!("{o}/{r}") == repo)
        .ok_or_else(|| anyhow!("Invalid repository `{repo}`; expected `owner/repo`."))?;
    let remote = detect_forge_remote(root)
        .ok_or_else(|| anyhow!("No GitHub or Forgejo git remote detected in workspace."))?;
    ensure!(
        remote.forge == forge,
        "Requested forge does not match workspace remote."
    );
    ensure!(
        remote.slug().eq_ignore_ascii_case(repo),
        "Requested repository `{repo}` does not match workspace remote `{}`.",
        remote.slug()
    );
    let value = match forge {
        ForgeKind::Github => {
            let path = format!("repos/{owner}/{repo_name}/pulls/{number}/files?per_page=100");
            let (ok, stdout, stderr) = if remote.host == "github.com" {
                run_gh(root, &["api", &path])?
            } else {
                run_gh(root, &["api", "--hostname", &remote.host, &path])?
            };
            if !ok {
                let detail = stderr.trim();
                if detail.is_empty() {
                    bail!("GitHub PR diff unavailable for {owner}/{repo_name}#{number}.");
                }
                bail!("gh api {path} failed: {detail}");
            }
            serde_json::from_str(&stdout).context("invalid JSON from GitHub PR files API")?
        }
        ForgeKind::Forgejo => {
            let url = format!(
                "{}/repos/{owner}/{repo_name}/pulls/{number}/files?limit=100",
                remote.api_base()
            );
            run_curl_json("GET", &url, forgejo_token().as_deref(), None)
                .context("Forgejo PR diff unavailable. Check repository access and retry.")?
        }
    };
    parse_pr_diff_files(forge, repo, number, head_sha, &value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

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

    #[test]
    fn parses_github_and_forgejo_remotes() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let _github_host = EnvGuard::set("CGEAR_GITHUB_HOST", None);
        let _legacy_url = EnvGuard::set("FORGEJO_URL", None);
        let _api_base = EnvGuard::set("CGEAR_FORGEJO_API_BASE", None);
        let _configured_url = EnvGuard::set("CGEAR_FORGEJO_URL", None);

        let gh_ssh = parse_forge_remote("git@github.com:octocat/hello-world.git").unwrap();
        assert_eq!(gh_ssh.forge, ForgeKind::Github);
        assert_eq!(gh_ssh.slug(), "octocat/hello-world");

        let gh_https = parse_forge_remote("https://github.com/octocat/hello-world").unwrap();
        assert_eq!(gh_https.forge, ForgeKind::Github);
        assert_eq!(gh_https.slug(), "octocat/hello-world");

        // Unknown hosts are not assumed to be Forgejo.
        assert!(parse_forge_remote("ssh://git@git.example.com:2222/team/cgear.git").is_none());
        assert!(parse_forge_remote("http://127.0.0.1:3000/org/app.git").is_none());

        // Explicit self-hosted configuration still claims the same arbitrary hosts.
        {
            let _url = EnvGuard::set("CGEAR_FORGEJO_URL", Some("https://git.example.com"));
            let fj_ssh =
                parse_forge_remote("ssh://git@git.example.com:2222/team/cgear.git").unwrap();
            assert_eq!(fj_ssh.forge, ForgeKind::Forgejo);
            assert_eq!(fj_ssh.host, "git.example.com");
            assert_eq!(fj_ssh.slug(), "team/cgear");
        }
        {
            let _url = EnvGuard::set("CGEAR_FORGEJO_URL", Some("http://127.0.0.1:3000"));
            let fj_http = parse_forge_remote("http://127.0.0.1:3000/org/app.git").unwrap();
            assert_eq!(fj_http.forge, ForgeKind::Forgejo);
            assert_eq!(fj_http.scheme, "http");
            assert_eq!(fj_http.host, "127.0.0.1:3000");
            assert_eq!(fj_http.slug(), "org/app");
        }
    }

    #[test]
    fn pr_source_distinguishes_forks_from_same_or_missing_repositories() {
        let github = |value: Value| pr_source(&value, "team/app", ForgeKind::Github);
        let local = github(json!({"headRepository":{"nameWithOwner":"TEAM/App"}}));
        assert_eq!(local.cross_repo, Some(false));
        assert_eq!(local.owner.as_deref(), Some("TEAM"));
        let fork = github(
            json!({"headRepositoryOwner":{"login":"dev"}, "headRepository":{"name":"renamed"}}),
        );
        assert_eq!(fork.full_name.as_deref(), Some("dev/renamed"));
        assert_eq!(fork.cross_repo, Some(true));
        assert_eq!(github(json!({})).cross_repo, None);
        assert_eq!(
            github(json!({"headRepository":{"nameWithOwner":"../repo"}})).full_name,
            None
        );
        assert_eq!(
            github(json!({"isCrossRepository":true})).cross_repo,
            Some(true)
        );
        assert_eq!(github(json!({"headRepository":null})).cross_repo, None);
        let deleted = pr_source(
            &json!({"head":{"repo":null}, "base":{"repo":{"full_name":"team/app"}}}),
            "team/app",
            ForgeKind::Forgejo,
        );
        assert_eq!(deleted.cross_repo, Some(true));
        assert_eq!(deleted.full_name, None);
    }

    #[test]
    fn pr_heads_require_a_complete_nonzero_object_id() {
        for raw in [
            json!(null),
            json!(""),
            json!("abc1234"),
            json!("0".repeat(40)),
            json!("g".repeat(40)),
            json!("a".repeat(41)),
            json!(17),
        ] {
            assert_eq!(pr_head_sha(Some(&raw)), None);
        }
        for length in [40, 64] {
            assert_eq!(
                pr_head_sha(Some(&json!("A".repeat(length)))),
                Some("a".repeat(length))
            );
        }
    }

    #[test]
    fn parses_github_pr_json_with_checks_and_review() {
        let raw = json!({
            "number": 42,
            "title": "Add forge integration",
            "url": "https://github.com/octocat/mmq/pull/42",
            "state": "OPEN",
            "isDraft": false,
            "headRefName": "feat/forge",
            "baseRefName": "main",
            "reviewDecision": "APPROVED",
            "updatedAt": "2026-12-23T04:00:00Z",
            "statusCheckRollup": [
                {
                    "name": "cargo test",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "detailsUrl": "https://github.com/octocat/mmq/actions/runs/987654/job/1"
                },
                {
                    "name": "nsh check",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "detailsUrl": "https://github.com/octocat/mmq/actions/runs/987654/job/2"
                }
            ]
        });
        let info = parse_github_pr_json("octocat/mmq", &raw).unwrap();
        assert_eq!(info.number, 42);
        assert_eq!(info.head_sha, None);
        assert_eq!(info.state, PullRequestState::Open);
        assert_eq!(info.review_state, PullRequestReviewState::Approved);
        assert_eq!(info.ci_status, CiCheckStatus::Failing);
        assert_eq!(info.checks_passed, 1);
        assert_eq!(info.checks_failed, 1);
        assert_eq!(info.checks_pending, 0);
        assert_eq!(info.checks[0].run_id.as_deref(), Some("987654"));
    }

    #[test]
    fn github_fake_cli_roundtrip() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let tmp = std::env::temp_dir().join(format!("cgear-forge-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        Command::new("git")
            .args(["init", "-b", "feat/pr-test"])
            .current_dir(&tmp)
            .output()
            .unwrap();
        Command::new("git")
            .args(["remote", "add", "origin", "git@github.com:acme/demo.git"])
            .current_dir(&tmp)
            .output()
            .unwrap();
        Command::new("git")
            .args(["config", "user.email", "test@example.com"])
            .current_dir(&tmp)
            .output()
            .unwrap();
        Command::new("git")
            .args(["config", "user.name", "Test"])
            .current_dir(&tmp)
            .output()
            .unwrap();
        fs::write(tmp.join("README.md"), "hi\n").unwrap();
        Command::new("git")
            .args(["add", "."])
            .current_dir(&tmp)
            .output()
            .unwrap();
        Command::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&tmp)
            .output()
            .unwrap();

        let fake_gh = tmp.join("fake-gh.sh");
        fs::write(
            &fake_gh,
            r#"#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  cat <<'EOF'
{"number":7,"title":"Demo PR","url":"https://github.com/acme/demo/pull/7","state":"OPEN","isDraft":false,"headRefName":"feat/pr-test","baseRefName":"main","reviewDecision":"REVIEW_REQUIRED","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/demo/actions/runs/555/job/1"}],"updatedAt":"2026-12-23T04:00:00Z"}
EOF
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  echo "https://github.com/acme/demo/pull/7"
  exit 0
fi
if [[ "$1" == "run" && "$2" == "view" ]]; then
  echo "ERROR: assertion failed in test_widget"
  exit 0
fi
if [[ "$1" == "run" && "$2" == "rerun" ]]; then
  echo "Requested rerun of run $3"
  exit 0
fi
exit 1
"#,
        )
        .unwrap();
        let mut perms = fs::metadata(&fake_gh).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_gh, perms).unwrap();

        let _gh_guard = EnvGuard::set("CGEAR_GH_BIN", Some(fake_gh.to_str().unwrap()));
        let snap = get_branch_pull_request(&tmp, None);
        assert_eq!(snap.forge, Some(ForgeKind::Github));
        assert_eq!(snap.repo.as_deref(), Some("acme/demo"));
        let pr = snap.pull_request.expect("expected PR");
        assert_eq!(pr.number, 7);
        assert_eq!(pr.ci_status, CiCheckStatus::Failing);

        let created = create_pull_request(
            &tmp,
            &PullRequestCreateRequest {
                title: "Demo PR".to_owned(),
                body: Some("Body".to_owned()),
                base: Some("main".to_owned()),
                head: None,
                draft: false,
            },
        )
        .unwrap();
        assert_eq!(created.number, 7);

        let logs = fetch_ci_logs(&tmp, None, None, 4096).unwrap();
        assert_eq!(logs.run_id.as_deref(), Some("555"));
        assert!(logs.logs.contains("assertion failed"));

        let rerun = rerun_ci(&tmp, None, true).unwrap();
        assert!(rerun.triggered);
        assert_eq!(rerun.run_id.as_deref(), Some("555"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_github_pr_metadata_fields() {
        let raw = json!({
            "number": 99,
            "title": "Improve diff tab",
            "url": "https://github.com/octocat/mmq/pull/99",
            "state": "OPEN",
            "isDraft": false,
            "headRefName": "feat/pr-diff",
            "baseRefName": "main",
            "reviewDecision": "APPROVED",
            "body": "Adds diff summary and code tab.",
            "author": { "login": "octocat" },
            "additions": 120,
            "deletions": 34,
            "changedFiles": 5
        });
        let info = parse_github_pr_json("octocat/mmq", &raw).unwrap();
        assert_eq!(info.body.as_deref(), Some("Adds diff summary and code tab."));
        assert_eq!(info.author.as_deref(), Some("octocat"));
        assert_eq!(info.additions, Some(120));
        assert_eq!(info.deletions, Some(34));
        assert_eq!(info.changed_files, Some(5));

        let missing = json!({
            "number": 100,
            "title": "Minimal PR",
            "url": "https://github.com/octocat/mmq/pull/100",
            "state": "OPEN",
            "headRefName": "feat/min",
            "baseRefName": "main"
        });
        let info = parse_github_pr_json("octocat/mmq", &missing).unwrap();
        assert_eq!(info.body, None);
        assert_eq!(info.author, None);
        assert_eq!(info.additions, None);
        assert_eq!(info.deletions, None);
        assert_eq!(info.changed_files, None);
    }

    #[test]
    fn parses_forgejo_pr_metadata_fields() {
        let remote = ForgeRemote {
            forge: ForgeKind::Forgejo,
            host: "codeberg.org".to_owned(),
            scheme: "https".to_owned(),
            owner: "team".to_owned(),
            repo: "app".to_owned(),
        };
        let raw = json!({
            "number": 12,
            "title": "Forgejo PR",
            "html_url": "https://codeberg.org/team/app/pulls/12",
            "state": "open",
            "body": "Forgejo description",
            "user": { "login": "alice" },
            "additions": 40,
            "deletions": 10,
            "changed_files": 3,
            "head": { "ref": "feat/fj" },
            "base": { "ref": "main" }
        });
        let info = parse_forgejo_pr_detail(&remote, &raw).unwrap();
        assert_eq!(info.body.as_deref(), Some("Forgejo description"));
        assert_eq!(info.author.as_deref(), Some("alice"));
        assert_eq!(info.additions, Some(40));
        assert_eq!(info.deletions, Some(10));
        assert_eq!(info.changed_files, Some(3));
    }

    #[test]
    fn parses_pr_diff_files_for_github_and_forgejo() {
        let gh_files = json!([
            {
                "filename": "src/main.rs",
                "status": "modified",
                "additions": 5,
                "deletions": 2,
                "patch": "@@ -1,2 +1,5 @@\n-old\n+new"
            },
            {
                "filename": "assets/logo.png",
                "status": "added",
                "additions": 0,
                "deletions": 0
            },
            {
                "filename": "src/new_name.rs",
                "previous_filename": "src/old_name.rs",
                "status": "renamed",
                "additions": 1,
                "deletions": 1,
                "patch": ""
            },
            {
                "filename": "src/obsolete.rs",
                "status": "removed",
                "additions": 0,
                "deletions": 10
            },
            {
                "filename": "src/copy.rs",
                "status": "copied",
                "additions": 3,
                "deletions": 0,
                "patch": "@@ -0,0 +1,3 @@\n+copied"
            },
            {
                "filename": "scripts/run.sh",
                "status": "something_else",
                "additions": 0,
                "deletions": 0
            }
        ]);
        let diff = parse_pr_diff_files(
            ForgeKind::Github,
            "octocat/mmq",
            42,
            Some("abc123"),
            &gh_files,
        )
        .unwrap();
        assert_eq!(diff.forge, ForgeKind::Github);
        assert_eq!(diff.repo, "octocat/mmq");
        assert_eq!(diff.number, 42);
        assert_eq!(diff.head_sha.as_deref(), Some("abc123"));
        assert_eq!(diff.files.len(), 6);
        assert_eq!(diff.total_additions, 9);
        assert_eq!(diff.total_deletions, 13);
        assert_eq!(diff.truncated, None);

        assert_eq!(diff.files[0].status, PullRequestDiffFileStatus::Modified);
        assert_eq!(diff.files[0].patch_omitted, None);
        assert!(diff.files[0].patch.is_some());

        assert_eq!(diff.files[1].status, PullRequestDiffFileStatus::Added);
        assert_eq!(diff.files[1].patch, None);
        assert_eq!(diff.files[1].patch_omitted, Some(true));

        assert_eq!(diff.files[2].status, PullRequestDiffFileStatus::Renamed);
        assert_eq!(
            diff.files[2].previous_path.as_deref(),
            Some("src/old_name.rs")
        );
        assert_eq!(diff.files[2].patch, None);
        assert_eq!(diff.files[2].patch_omitted, Some(true));

        assert_eq!(diff.files[3].status, PullRequestDiffFileStatus::Removed);
        assert_eq!(diff.files[3].patch_omitted, Some(true));

        assert_eq!(diff.files[4].status, PullRequestDiffFileStatus::Copied);
        assert_eq!(diff.files[4].patch_omitted, None);

        assert_eq!(diff.files[5].status, PullRequestDiffFileStatus::Changed);
        assert_eq!(diff.files[5].patch_omitted, Some(true));

        // 100 files marks truncated = Some(true); Forgejo "deleted" maps to Removed.
        let many: Vec<Value> = (0..100)
            .map(|i| {
                json!({
                    "filename": format!("file_{i}.txt"),
                    "status": if i == 0 { "deleted" } else { "modified" },
                    "additions": 1,
                    "deletions": 0,
                    "patch": "@@ -0,0 +1 @@\n+x"
                })
            })
            .collect();
        let fj_diff = parse_pr_diff_files(
            ForgeKind::Forgejo,
            "team/app",
            7,
            None,
            &Value::Array(many),
        )
        .unwrap();
        assert_eq!(fj_diff.files[0].status, PullRequestDiffFileStatus::Removed);
        assert_eq!(fj_diff.total_additions, 100);
        assert_eq!(fj_diff.total_deletions, 0);
        assert_eq!(fj_diff.truncated, Some(true));
    }
}

#[path = "forge_activity.rs"]
mod activity;
pub use activity::{ActivityTargetChanged, fetch_pull_request_activity};

#[path = "forge_discussions.rs"]
mod discussions;
pub use discussions::fetch_pull_request_discussions;

#[path = "forge_lookup.rs"]
mod forge_lookup;
pub use forge_lookup::{
    ParsedPullRequestTarget, parse_pull_request_url, resolve_pull_request,
    resolve_pull_request_target,
};

#[path = "forge_write.rs"]
mod write;
pub use write::{
    DEFAULT_CI_LOG_TAIL_LINES, InlineReviewComment, MAX_CI_LOG_TAIL_LINES,
    MIN_CI_LOG_TAIL_LINES, MergePullRequestInput, MergePullRequestResult,
    PullRequestInvolvement, PullRequestListEntry, PullRequestListState, PullRequestMergeMethod,
    PullRequestReviewVerdict, PullRequestUpdateState, RespondPullRequestInput,
    RespondPullRequestResult, ReviewCommentSide, ReviewPullRequestInput, UpdatePullRequestInput,
    is_head_sha, list_pull_requests, merge_pull_request, respond_pull_request,
    review_pull_request, update_pull_request,
};
