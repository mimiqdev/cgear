//! Issue linking, reading, listing, and commenting for GitHub (`gh` CLI) and Forgejo (REST API).
//!
//! Aligned with upstream T3 Code (`apps/server/src/issue/IssueService.ts` and
//! `apps/server/src/mcp/toolkits/issues/` at commit `739704f1`), reusing c-gear's existing
//! `ForgeRemote` host detection and `gh`/`curl` execution helpers.

use std::path::Path;

use anyhow::{Context, Result, anyhow, bail, ensure};
use cgear_contracts::{
    ForgeKind, IsoDateTime, IssueComment, IssueDetail, IssueListResponse, IssueState, IssueSummary,
};
use serde_json::{Value, json};

use crate::forge::{
    ForgeRemote, configured_forgejo_hosts, configured_github_host, detect_forge_remote,
    forgejo_token, is_forgejo_hostname, is_github_hostname, require_forge_remote, run_curl_json,
    run_gh, run_gh_with_stdin,
};

pub const DEFAULT_ISSUE_LIST_LIMIT: usize = 30;
pub const MAX_ISSUE_LIST_LIMIT: usize = 100;
pub const MAX_ISSUE_COMMENT_BYTES: usize = 65_536;
pub const MAX_ISSUE_TITLE_CHARS: usize = 256;
pub const MAX_ISSUE_BODY_BYTES: usize = 65_536;
pub const MAX_ISSUE_LABELS: usize = 20;
const MAX_ISSUE_COMMENTS_FETCH: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum IssueListState {
    #[default]
    Open,
    Closed,
    All,
}

impl IssueListState {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Ok(Self::Open),
            "closed" => Ok(Self::Closed),
            "all" => Ok(Self::All),
            other => bail!("Invalid issue list state `{other}`. Expected open, closed, or all."),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
            Self::All => "all",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedIssueTarget {
    pub forge: ForgeKind,
    pub host: String,
    pub scheme: String,
    pub owner: String,
    pub repo: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub display_key: String,
}

impl ParsedIssueTarget {
    pub fn to_remote(&self) -> ForgeRemote {
        ForgeRemote {
            forge: self.forge,
            host: self.host.clone(),
            scheme: self.scheme.clone(),
            owner: self.owner.clone(),
            repo: self.repo.clone(),
        }
    }
}

fn parse_port(raw: &str) -> Option<u16> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u32 = raw.parse().ok()?;
    (port > 0 && port <= 65_535).then_some(port as u16)
}

fn parse_authority(raw: &str) -> Option<(String, String)> {
    if raw.is_empty()
        || raw.contains('@')
        || raw
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '?' | '#' | '\\'))
    {
        return None;
    }
    if let Some(rest) = raw.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = &rest[..close];
        if host.is_empty() {
            return None;
        }
        let tail = &rest[close + 1..];
        if tail.is_empty() {
            let bracketed = format!("[{}]", host.to_ascii_lowercase());
            return Some((bracketed.clone(), bracketed));
        }
        let port = parse_port(tail.strip_prefix(':')?)?;
        let bracketed = format!("[{}]", host.to_ascii_lowercase());
        return Some((format!("{bracketed}:{port}"), bracketed));
    }
    if raw.contains('[') || raw.contains(']') {
        return None;
    }
    if let Some((host, port_raw)) = raw.rsplit_once(':') {
        if host.is_empty() || host.contains(':') {
            return None;
        }
        let port = parse_port(port_raw)?;
        let host_lc = host.to_ascii_lowercase();
        return Some((format!("{host_lc}:{port}"), host_lc));
    }
    let host_lc = raw.to_ascii_lowercase();
    Some((host_lc.clone(), host_lc))
}

fn normalize_authority(authority: &str, scheme: &str) -> Option<(String, String)> {
    let (host_port, hostname) = parse_authority(authority)?;
    let normalized = if scheme == "https" {
        host_port.strip_suffix(":443").unwrap_or(&host_port)
    } else if scheme == "http" {
        host_port.strip_suffix(":80").unwrap_or(&host_port)
    } else {
        &host_port
    };
    Some((normalized.to_owned(), hostname))
}

fn parse_positive_number(raw: &str) -> Option<u64> {
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let number: u64 = raw.parse().ok()?;
    (number > 0).then_some(number)
}

fn is_valid_slug_part(part: &str) -> bool {
    !matches!(part, "" | "." | "..")
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

fn is_valid_repo_slug(repo: &str) -> Option<(String, String)> {
    let (owner, name) = repo.split_once('/')?;
    if name.contains('/') || !is_valid_slug_part(owner) || !is_valid_slug_part(name) {
        return None;
    }
    Some((owner.to_owned(), name.to_owned()))
}

fn path_segments(path: &str) -> Option<Vec<&str>> {
    if !path.starts_with('/') {
        return None;
    }
    let trimmed = path.strip_suffix('/').unwrap_or(path);
    if trimmed.is_empty() {
        return None;
    }
    let segments: Vec<&str> = trimmed.strip_prefix('/')?.split('/').collect();
    if segments.iter().any(|s| {
        s.is_empty()
            || matches!(*s, "." | "..")
            || s.chars().any(|c| c == '\\' || c.is_control())
    }) {
        return None;
    }
    Some(segments)
}

fn resolve_host_forge(
    authority: &str,
    hostname: &str,
    default_remote: Option<&ForgeRemote>,
) -> Option<(ForgeKind, Vec<String>)> {
    if is_github_hostname(hostname)
        || configured_github_host()
            .is_some_and(|c| c.host == authority || c.hostname == hostname)
    {
        return Some((ForgeKind::Github, Vec::new()));
    }
    if let Some(cfg) = configured_forgejo_hosts()
        .into_iter()
        .find(|c| c.host == authority || c.hostname == hostname)
    {
        let mount = cfg
            .mount
            .split('/')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        return Some((ForgeKind::Forgejo, mount));
    }
    if is_forgejo_hostname(hostname) {
        return Some((ForgeKind::Forgejo, Vec::new()));
    }
    if let Some(remote) = default_remote {
        if remote.host.eq_ignore_ascii_case(authority)
            || remote.host.eq_ignore_ascii_case(hostname)
        {
            return Some((remote.forge, Vec::new()));
        }
    }
    None
}

fn parse_issue_url(raw: &str, default_remote: Option<&ForgeRemote>) -> Result<ParsedIssueTarget> {
    if raw
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        bail!("Issue URL contains whitespace or control characters.");
    }
    let Some((raw_scheme, rest)) = raw.split_once("://") else {
        bail!("Unsupported issue URL `{raw}`.");
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https") {
        bail!("Unsupported issue URL scheme `{raw_scheme}`. Only http and https are allowed.");
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let raw_authority = &rest[..authority_end];
    let (authority, hostname) = normalize_authority(raw_authority, &scheme)
        .ok_or_else(|| anyhow!("Invalid issue URL authority `{raw_authority}`."))?;
    let path = rest[authority_end..]
        .split(['?', '#'])
        .next()
        .unwrap_or("");
    let segments = path_segments(path)
        .ok_or_else(|| anyhow!("Issue URL has an invalid path `{path}`."))?;

    let Some((forge, mount)) = resolve_host_forge(&authority, &hostname, default_remote) else {
        bail!("Unsupported issue URL host `{authority}`.");
    };

    let offset = mount.len();
    for (idx, seg) in mount.iter().enumerate() {
        if segments.get(idx).copied() != Some(seg.as_str()) {
            bail!(
                "Issue URL path `{path}` is outside configured mount `{}`.",
                mount.join("/")
            );
        }
    }

    if segments.len() < offset + 4 {
        bail!(
            "Unsupported issue URL path `{path}`; expected `/owner/repo/issues/<number>`."
        );
    }

    let owner = segments[offset];
    let repo = segments[offset + 1];
    let kind_segment = segments[offset + 2];
    if kind_segment == "pull" || kind_segment == "pulls" {
        bail!("URL `{raw}` points to a pull request, not an issue.");
    }
    if kind_segment != "issues" {
        bail!(
            "Unsupported issue URL path `{path}`; expected `/owner/repo/issues/<number>`."
        );
    }
    if !is_valid_slug_part(owner) || !is_valid_slug_part(repo) {
        bail!("Invalid repository `{owner}/{repo}` in issue URL.");
    }
    let number = parse_positive_number(segments[offset + 3])
        .ok_or_else(|| anyhow!("Invalid issue number in URL `{raw}`."))?;
    let repository = format!("{owner}/{repo}");
    let prefix = if mount.is_empty() {
        String::new()
    } else {
        format!("/{}", mount.join("/"))
    };
    let url = format!("{scheme}://{authority}{prefix}/{repository}/issues/{number}");
    Ok(ParsedIssueTarget {
        forge,
        host: authority,
        scheme,
        owner: owner.to_owned(),
        repo: repo.to_owned(),
        repository,
        number,
        url,
        display_key: format!("#{number}"),
    })
}

fn build_target_from_remote(remote: &ForgeRemote, number: u64) -> ParsedIssueTarget {
    let repository = remote.slug();
    let mount_prefix = if remote.forge == ForgeKind::Forgejo {
        configured_forgejo_hosts()
            .into_iter()
            .find(|c| c.host == remote.host || c.hostname == remote.host)
            .filter(|c| !c.mount.is_empty())
            .map(|c| format!("/{}", c.mount))
            .unwrap_or_default()
    } else {
        String::new()
    };
    let url = format!(
        "{}://{}{mount_prefix}/{repository}/issues/{number}",
        remote.scheme, remote.host
    );
    ParsedIssueTarget {
        forge: remote.forge,
        host: remote.host.to_ascii_lowercase(),
        scheme: remote.scheme.clone(),
        owner: remote.owner.clone(),
        repo: remote.repo.clone(),
        repository,
        number,
        url,
        display_key: format!("#{number}"),
    }
}

/// Parses an issue reference from a full GitHub/Forgejo URL, `owner/repo#123`, `#123`, or bare `123`.
pub fn parse_issue_reference(
    raw: &str,
    default_remote: Option<&ForgeRemote>,
) -> Result<ParsedIssueTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("Issue reference cannot be empty.");
    }
    if trimmed.chars().any(char::is_control) {
        bail!("Issue reference contains control characters.");
    }
    if trimmed.contains("://") {
        return parse_issue_url(trimmed, default_remote);
    }
    if let Some((repo_part, num_part)) = trimmed.split_once('#') {
        let repo_part = repo_part.trim();
        let number = parse_positive_number(num_part.trim())
            .ok_or_else(|| anyhow!("Invalid issue reference `{trimmed}`; expected a positive issue number."))?;
        if repo_part.is_empty() {
            let remote = default_remote.ok_or_else(|| {
                anyhow!("No GitHub or Forgejo git remote detected; pass a full issue URL or `owner/repo#number`.")
            })?;
            return Ok(build_target_from_remote(remote, number));
        }
        let (owner, repo) = is_valid_repo_slug(repo_part).ok_or_else(|| {
            anyhow!("Invalid repository `{repo_part}` in issue reference `{trimmed}`; expected `owner/repo#number`.")
        })?;
        let remote = default_remote.ok_or_else(|| {
            anyhow!("No GitHub or Forgejo git remote detected; pass a full issue URL for `{repo_part}#{number}`.")
        })?;
        let target_remote = ForgeRemote {
            forge: remote.forge,
            host: remote.host.clone(),
            scheme: remote.scheme.clone(),
            owner,
            repo,
        };
        return Ok(build_target_from_remote(&target_remote, number));
    }
    if let Some(number) = parse_positive_number(trimmed) {
        let remote = default_remote.ok_or_else(|| {
            anyhow!("No GitHub or Forgejo git remote detected; pass a full issue URL or `owner/repo#number`.")
        })?;
        return Ok(build_target_from_remote(remote, number));
    }
    bail!(
        "Unsupported issue reference `{trimmed}`. Use an issue URL, `owner/repo#123`, `#123`, or `123`."
    );
}

/// Resolves an issue target from optional `(url, reference, repository, number, host)`.
pub fn resolve_issue_target(
    root: Option<&Path>,
    url: Option<&str>,
    reference: Option<&str>,
    repository: Option<&str>,
    number: Option<u64>,
    host: Option<&str>,
) -> Result<ParsedIssueTarget> {
    let default_remote = root.and_then(detect_forge_remote);
    if let Some(raw_url) = url.map(str::trim).filter(|s| !s.is_empty()) {
        return parse_issue_reference(raw_url, default_remote.as_ref());
    }
    if let Some(raw_ref) = reference.map(str::trim).filter(|s| !s.is_empty()) {
        return parse_issue_reference(raw_ref, default_remote.as_ref());
    }
    let num = number
        .filter(|n| *n > 0)
        .ok_or_else(|| anyhow!("Provide an issue `url`, `reference`, or positive `number`."))?;
    let host_opt = host.map(str::trim).filter(|s| !s.is_empty());
    let repo_opt = repository.map(str::trim).filter(|s| !s.is_empty());

    let (owner, repo) = if let Some(slug) = repo_opt {
        is_valid_repo_slug(slug)
            .ok_or_else(|| anyhow!("Invalid repository `{slug}`; expected `owner/repo`."))?
    } else {
        let remote = default_remote
            .as_ref()
            .ok_or_else(|| anyhow!("Provide `repository` (`owner/repo`) when no forge remote is detected."))?;
        (remote.owner.clone(), remote.repo.clone())
    };

    if let Some(raw_host) = host_opt {
        let host_lc = raw_host.to_ascii_lowercase();
        let hostname = host_lc
            .split_once(':')
            .filter(|(h, _)| !h.contains('[') && !h.is_empty())
            .map_or(host_lc.as_str(), |(h, _)| h);
        let (forge, _) = resolve_host_forge(&host_lc, hostname, default_remote.as_ref())
            .ok_or_else(|| anyhow!("Unsupported issue host `{raw_host}`."))?;
        let scheme = default_remote
            .as_ref()
            .filter(|r| r.host.eq_ignore_ascii_case(&host_lc))
            .map(|r| r.scheme.clone())
            .unwrap_or_else(|| "https".to_owned());
        let remote = ForgeRemote {
            forge,
            host: host_lc,
            scheme,
            owner,
            repo,
        };
        return Ok(build_target_from_remote(&remote, num));
    }

    let remote = default_remote.ok_or_else(|| {
        anyhow!("No GitHub or Forgejo git remote detected; pass a full issue URL.")
    })?;
    let target_remote = ForgeRemote {
        forge: remote.forge,
        host: remote.host,
        scheme: remote.scheme,
        owner,
        repo,
    };
    Ok(build_target_from_remote(&target_remote, num))
}

fn issue_api_base(remote: &ForgeRemote) -> String {
    if let Some(override_base) = std::env::var("CGEAR_FORGEJO_API_BASE")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        let base_host = override_base
            .split_once("://")
            .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or(""))
            .unwrap_or(&override_base);
        if base_host.eq_ignore_ascii_case(&remote.host) {
            return override_base.trim_end_matches('/').to_owned();
        }
    }
    for env_key in ["CGEAR_FORGEJO_URL", "FORGEJO_URL"] {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim().trim_end_matches('/');
            if trimmed.is_empty() {
                continue;
            }
            let cfg_host = trimmed
                .split_once("://")
                .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or(""))
                .unwrap_or(trimmed);
            if cfg_host.eq_ignore_ascii_case(&remote.host) {
                return if trimmed.ends_with("/api/v1") {
                    trimmed.to_owned()
                } else {
                    format!("{trimmed}/api/v1")
                };
            }
        }
    }
    format!("{}://{}/api/v1", remote.scheme, remote.host)
}

fn remotes_match(a: &ForgeRemote, b: &ForgeRemote) -> bool {
    a.forge == b.forge
        && a.host.eq_ignore_ascii_case(&b.host)
        && a.owner.eq_ignore_ascii_case(&b.owner)
        && a.repo.eq_ignore_ascii_case(&b.repo)
}

fn gh_hostname_args(remote: &ForgeRemote) -> Vec<String> {
    if remote.host.eq_ignore_ascii_case("github.com") {
        Vec::new()
    } else {
        vec!["--hostname".to_owned(), remote.host.clone()]
    }
}

fn percent_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else if byte == b' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn parse_labels(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("name")
                        .and_then(Value::as_str)
                        .or_else(|| item.as_str())
                        .map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_assignees(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("login")
                        .and_then(Value::as_str)
                        .or_else(|| item.as_str())
                        .map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_issue_state(raw: Option<&str>) -> IssueState {
    match raw
        .map(str::trim)
        .unwrap_or("open")
        .to_ascii_lowercase()
        .as_str()
    {
        "closed" => IssueState::Closed,
        _ => IssueState::Open,
    }
}

fn parse_comment_value(value: &Value) -> IssueComment {
    let id = match value.get("id") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let author = value
        .pointer("/user/login")
        .or_else(|| value.pointer("/author/login"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let body = value
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let created_at = value
        .get("created_at")
        .or_else(|| value.get("createdAt"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(IsoDateTime::new)
        .unwrap_or_else(IsoDateTime::now);
    let updated_at = value
        .get("updated_at")
        .or_else(|| value.get("updatedAt"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(IsoDateTime::new);
    let url = value
        .get("html_url")
        .or_else(|| value.get("url"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    IssueComment {
        id,
        author,
        body,
        created_at,
        updated_at,
        url,
    }
}

fn parse_issue_detail_json(
    remote: &ForgeRemote,
    value: &Value,
    comments_val: Option<&Value>,
    comments_truncated_flag: bool,
    writable: bool,
) -> Result<IssueDetail> {
    if value.get("pull_request").is_some_and(|v| !v.is_null()) {
        let num = value.get("number").and_then(Value::as_u64).unwrap_or(0);
        bail!("Item #{num} is a pull request, not an issue.");
    }
    let number = value
        .get("number")
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow!("Missing issue number in forge response."))?;
    let title = value
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let url = value
        .get("html_url")
        .or_else(|| value.get("url"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| build_target_from_remote(remote, number).url);
    let state = parse_issue_state(value.get("state").and_then(Value::as_str));
    let labels = parse_labels(value.get("labels"));
    let assignees = parse_assignees(value.get("assignees"));
    let author = value
        .pointer("/user/login")
        .or_else(|| value.pointer("/author/login"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let body = value
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let created_at = value
        .get("created_at")
        .or_else(|| value.get("createdAt"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(IsoDateTime::new)
        .unwrap_or_else(IsoDateTime::now);
    let updated_at = value
        .get("updated_at")
        .or_else(|| value.get("updatedAt"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(IsoDateTime::new)
        .unwrap_or_else(|| created_at.clone());
    let closed_at = value
        .get("closed_at")
        .or_else(|| value.get("closedAt"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(IsoDateTime::new);

    let comments: Vec<IssueComment> = comments_val
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(parse_comment_value).collect())
        .unwrap_or_default();
    let reported_count = value
        .get("comments")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_array().map(|a| a.len() as u64))
        })
        .unwrap_or(comments.len() as u64) as u32;
    let comment_count = reported_count.max(comments.len() as u32);
    let comments_truncated = comments_truncated_flag
        || (reported_count as usize > comments.len() && comments.len() >= MAX_ISSUE_COMMENTS_FETCH);

    Ok(IssueDetail {
        forge: remote.forge,
        host: remote.host.to_ascii_lowercase(),
        repository: remote.slug(),
        number,
        url,
        display_key: format!("#{number}"),
        title,
        state,
        labels,
        assignees,
        author,
        body,
        created_at,
        updated_at,
        closed_at,
        comment_count,
        comments,
        comments_truncated,
        writable,
    })
}

/// Reads full issue details (including recent comments) from GitHub or Forgejo.
/// Supports cross-repo reads via `remote_override` when the host is supported.
pub fn read_issue(
    cwd: impl AsRef<Path>,
    remote_override: Option<&ForgeRemote>,
    number: u64,
) -> Result<IssueDetail> {
    ensure!(number > 0, "Issue number must be positive.");
    let root = cwd.as_ref();
    let default_remote = detect_forge_remote(root);
    let remote = match remote_override {
        Some(r) => r.clone(),
        None => require_forge_remote(root)?,
    };
    let writable = default_remote
        .as_ref()
        .is_some_and(|def| remotes_match(def, &remote));

    match remote.forge {
        ForgeKind::Github => {
            let endpoint = format!("repos/{}/{}/issues/{number}", remote.owner, remote.repo);
            let mut args = vec!["api".to_owned()];
            args.extend(gh_hostname_args(&remote));
            args.push(endpoint.clone());
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let (ok, stdout, stderr) = run_gh(root, &arg_refs)
                .with_context(|| format!("failed to read GitHub issue #{number}"))?;
            if !ok {
                let detail = stderr.trim();
                bail!(
                    "gh api {endpoint} failed: {}",
                    if detail.is_empty() { "unknown error" } else { detail }
                );
            }
            let issue_json: Value =
                serde_json::from_str(&stdout).context("invalid JSON from gh api issue read")?;
            if issue_json.get("pull_request").is_some_and(|v| !v.is_null()) {
                bail!("Item #{number} is a pull request, not an issue.");
            }
            let comments_endpoint = format!("{endpoint}/comments?per_page={MAX_ISSUE_COMMENTS_FETCH}");
            let mut cargs = vec!["api".to_owned()];
            cargs.extend(gh_hostname_args(&remote));
            cargs.push(comments_endpoint);
            let carg_refs: Vec<&str> = cargs.iter().map(String::as_str).collect();
            let (cok, cstdout, _) = run_gh(root, &carg_refs).unwrap_or((false, String::new(), String::new()));
            let (comments_val, comments_truncated) = if cok {
                match serde_json::from_str::<Value>(&cstdout) {
                    Ok(v) => (Some(v), false),
                    Err(_) => (None, true),
                }
            } else {
                (None, true)
            };
            parse_issue_detail_json(
                &remote,
                &issue_json,
                comments_val.as_ref(),
                comments_truncated,
                writable,
            )
        }
        ForgeKind::Forgejo => {
            let base = issue_api_base(&remote);
            let token = forgejo_token();
            let issue_url = format!("{base}/repos/{}/{}/issues/{number}", remote.owner, remote.repo);
            let issue_json = run_curl_json("GET", &issue_url, token.as_deref(), None)
                .with_context(|| format!("failed to read Forgejo issue #{number}"))?;
            if issue_json.get("pull_request").is_some_and(|v| !v.is_null()) {
                bail!("Item #{number} is a pull request, not an issue.");
            }
            let comments_url = format!("{issue_url}/comments?limit={MAX_ISSUE_COMMENTS_FETCH}");
            let (comments_val, comments_truncated) =
                match run_curl_json("GET", &comments_url, token.as_deref(), None) {
                    Ok(v) => (Some(v), false),
                    Err(_) => (None, true),
                };
            parse_issue_detail_json(
                &remote,
                &issue_json,
                comments_val.as_ref(),
                comments_truncated,
                writable,
            )
        }
    }
}

/// Lists issues in the workspace's GitHub or Forgejo repository.
pub fn list_issues(
    cwd: impl AsRef<Path>,
    state: IssueListState,
    query: Option<&str>,
    limit: usize,
) -> Result<IssueListResponse> {
    let root = cwd.as_ref();
    let remote = require_forge_remote(root)?;
    let limit = limit.clamp(1, MAX_ISSUE_LIST_LIMIT);
    let query = query.map(str::trim).filter(|s| !s.is_empty());

    match remote.forge {
        ForgeKind::Github => {
            let limit_str = limit.to_string();
            let mut args = vec![
                "issue".to_owned(),
                "list".to_owned(),
                "--state".to_owned(),
                state.as_str().to_owned(),
                "--limit".to_owned(),
                limit_str,
                "--json".to_owned(),
                "number,title,state,url,author,assignees,labels,updatedAt,comments".to_owned(),
            ];
            if let Some(q) = query {
                args.push("--search".to_owned());
                args.push(q.to_owned());
            }
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let (ok, stdout, stderr) = run_gh(root, &arg_refs)?;
            if !ok {
                bail!("gh issue list failed: {}", stderr.trim());
            }
            let rows: Vec<Value> =
                serde_json::from_str(&stdout).context("invalid JSON from gh issue list")?;
            let mut issues = Vec::with_capacity(rows.len());
            for row in rows {
                let Some(number) = row.get("number").and_then(Value::as_u64).filter(|n| *n > 0)
                else {
                    continue;
                };
                let url = row
                    .get("url")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| build_target_from_remote(&remote, number).url);
                let comment_count = row
                    .get("comments")
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_array().map(|a| a.len() as u64))
                    })
                    .unwrap_or(0) as u32;
                let updated_at = row
                    .get("updatedAt")
                    .or_else(|| row.get("updated_at"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(IsoDateTime::new)
                    .unwrap_or_else(IsoDateTime::now);
                issues.push(IssueSummary {
                    forge: ForgeKind::Github,
                    host: remote.host.to_ascii_lowercase(),
                    repository: remote.slug(),
                    number,
                    url,
                    display_key: format!("#{number}"),
                    title: row
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    state: parse_issue_state(row.get("state").and_then(Value::as_str)),
                    labels: parse_labels(row.get("labels")),
                    assignees: parse_assignees(row.get("assignees")),
                    author: row
                        .pointer("/author/login")
                        .or_else(|| row.pointer("/user/login"))
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    updated_at,
                    comment_count,
                });
            }
            let truncated = issues.len() >= limit;
            Ok(IssueListResponse {
                forge: ForgeKind::Github,
                host: remote.host.to_ascii_lowercase(),
                repository: remote.slug(),
                issues,
                truncated,
            })
        }
        ForgeKind::Forgejo => {
            let base = issue_api_base(&remote);
            let token = forgejo_token();
            let mut url = format!(
                "{base}/repos/{}/{}/issues?type=issues&state={}&limit={limit}",
                remote.owner,
                remote.repo,
                state.as_str()
            );
            if let Some(q) = query {
                url.push_str("&q=");
                url.push_str(&percent_encode_query(q));
            }
            let val = run_curl_json("GET", &url, token.as_deref(), None)?;
            let rows = val
                .as_array()
                .context("expected JSON array from Forgejo issues list")?;
            let mut issues = Vec::new();
            for row in rows {
                if row.get("pull_request").is_some_and(|v| !v.is_null()) {
                    continue;
                }
                let Some(number) = row.get("number").and_then(Value::as_u64).filter(|n| *n > 0)
                else {
                    continue;
                };
                let url = row
                    .get("html_url")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| build_target_from_remote(&remote, number).url);
                let comment_count = row
                    .get("comments")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let updated_at = row
                    .get("updated_at")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(IsoDateTime::new)
                    .unwrap_or_else(IsoDateTime::now);
                issues.push(IssueSummary {
                    forge: ForgeKind::Forgejo,
                    host: remote.host.to_ascii_lowercase(),
                    repository: remote.slug(),
                    number,
                    url,
                    display_key: format!("#{number}"),
                    title: row
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    state: parse_issue_state(row.get("state").and_then(Value::as_str)),
                    labels: parse_labels(row.get("labels")),
                    assignees: parse_assignees(row.get("assignees")),
                    author: row
                        .pointer("/user/login")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    updated_at,
                    comment_count,
                });
                if issues.len() >= limit {
                    break;
                }
            }
            let truncated = rows.len() >= limit;
            Ok(IssueListResponse {
                forge: ForgeKind::Forgejo,
                host: remote.host.to_ascii_lowercase(),
                repository: remote.slug(),
                issues,
                truncated,
            })
        }
    }
}

/// Posts a comment on an issue in the project's own repository.
/// Rejects writes targeting a repository outside the workspace's detected forge remote.
pub fn comment_issue(
    cwd: impl AsRef<Path>,
    remote_override: Option<&ForgeRemote>,
    number: u64,
    body: &str,
) -> Result<IssueComment> {
    ensure!(number > 0, "Issue number must be positive.");
    let trimmed_body = body.trim();
    ensure!(!trimmed_body.is_empty(), "Comment body cannot be empty.");
    ensure!(
        body.len() <= MAX_ISSUE_COMMENT_BYTES,
        "Comment body exceeds maximum size ({MAX_ISSUE_COMMENT_BYTES} bytes)."
    );

    let root = cwd.as_ref();
    let remote = ensure_writable_remote(root, remote_override)?;

    match remote.forge {
        ForgeKind::Github => {
            let endpoint = format!(
                "repos/{}/{}/issues/{number}/comments",
                remote.owner, remote.repo
            );
            let mut args = vec!["api".to_owned(), "-X".to_owned(), "POST".to_owned()];
            args.extend(gh_hostname_args(&remote));
            args.push(endpoint.clone());
            args.push("--input".to_owned());
            args.push("-".to_owned());
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let payload = serde_json::to_vec(&json!({ "body": body }))?;
            let (ok, stdout, stderr) = run_gh_with_stdin(root, &arg_refs, &payload)
                .with_context(|| format!("failed to comment on GitHub issue #{number}"))?;
            if !ok {
                bail!("gh api POST {endpoint} failed: {}", stderr.trim());
            }
            let val: Value =
                serde_json::from_str(&stdout).context("invalid JSON from gh api comment")?;
            Ok(parse_comment_value(&val))
        }
        ForgeKind::Forgejo => {
            let base = issue_api_base(&remote);
            let token = forgejo_token();
            let url = format!(
                "{base}/repos/{}/{}/issues/{number}/comments",
                remote.owner, remote.repo
            );
            let val = run_curl_json(
                "POST",
                &url,
                token.as_deref(),
                Some(&json!({ "body": body })),
            )
            .with_context(|| format!("failed to comment on Forgejo issue #{number}"))?;
            Ok(parse_comment_value(&val))
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CreateIssueInput {
    pub title: String,
    pub body: Option<String>,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateIssueInput {
    pub title: Option<String>,
    pub body: Option<String>,
    pub state: Option<IssueState>,
    pub labels: Option<Vec<String>>,
}

impl UpdateIssueInput {
    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.body.is_none()
            && self.state.is_none()
            && self.labels.is_none()
    }
}

fn ensure_writable_remote(
    root: &Path,
    remote_override: Option<&ForgeRemote>,
) -> Result<ForgeRemote> {
    let default_remote = require_forge_remote(root)?;
    match remote_override {
        Some(r) => {
            if !remotes_match(&default_remote, r) {
                bail!(
                    "This issue belongs to `{}` on `{}`, which is outside the project's repository `{}` and cannot be modified from here.",
                    r.slug(),
                    r.host,
                    default_remote.slug()
                );
            }
            Ok(default_remote)
        }
        None => Ok(default_remote),
    }
}

fn validate_issue_title(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "Issue title cannot be empty.");
    ensure!(
        trimmed.chars().count() <= MAX_ISSUE_TITLE_CHARS,
        "Issue title exceeds maximum length ({MAX_ISSUE_TITLE_CHARS} characters)."
    );
    Ok(trimmed.to_owned())
}

fn normalize_issue_labels(raw: &[String]) -> Result<Vec<String>> {
    ensure!(
        raw.len() <= MAX_ISSUE_LABELS,
        "At most {MAX_ISSUE_LABELS} labels may be specified."
    );
    let mut out = Vec::with_capacity(raw.len());
    for label in raw {
        let trimmed = label.trim();
        ensure!(!trimmed.is_empty(), "Issue label cannot be empty.");
        if !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(trimmed)) {
            out.push(trimmed.to_owned());
        }
    }
    Ok(out)
}

const FORGEJO_LABELS_PAGE_LIMIT: usize = 50;
const FORGEJO_LABELS_MAX_PAGES: usize = 20;

fn resolve_forgejo_label_ids(
    base: &str,
    remote: &ForgeRemote,
    token: Option<&str>,
    names: &[String],
) -> Result<Vec<u64>> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let mut found: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
    let remaining_lower: Vec<String> = names.iter().map(|n| n.to_ascii_lowercase()).collect();

    for page in 1..=FORGEJO_LABELS_MAX_PAGES {
        let labels_url = format!(
            "{base}/repos/{}/{}/labels?limit={FORGEJO_LABELS_PAGE_LIMIT}&page={page}",
            remote.owner, remote.repo
        );
        let repo_labels = run_curl_json("GET", &labels_url, token, None)
            .context("failed to list Forgejo repository labels")?;
        let Some(arr) = repo_labels.as_array() else {
            bail!("expected JSON array from Forgejo labels endpoint");
        };
        for item in arr {
            if let (Some(label_name), Some(id)) = (
                item.get("name").and_then(Value::as_str),
                item.get("id").and_then(Value::as_u64),
            ) {
                found
                    .entry(label_name.to_ascii_lowercase())
                    .or_insert(id);
            }
        }
        if remaining_lower.iter().all(|key| found.contains_key(key)) {
            break;
        }
        if arr.len() < FORGEJO_LABELS_PAGE_LIMIT {
            break;
        }
    }

    let mut ids = Vec::with_capacity(names.len());
    for name in names {
        let id = found
            .get(&name.to_ascii_lowercase())
            .copied()
            .ok_or_else(|| anyhow!("Label `{name}` not found in repository `{}`.", remote.slug()))?;
        ids.push(id);
    }
    Ok(ids)
}

fn ensure_is_issue_not_pr(root: &Path, remote: &ForgeRemote, number: u64) -> Result<()> {
    let val: Value = match remote.forge {
        ForgeKind::Github => {
            let endpoint = format!("repos/{}/{}/issues/{number}", remote.owner, remote.repo);
            let mut args = vec!["api".to_owned()];
            args.extend(gh_hostname_args(remote));
            args.push(endpoint.clone());
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let (ok, stdout, stderr) = run_gh(root, &arg_refs)
                .with_context(|| format!("failed to inspect GitHub issue #{number}"))?;
            if !ok {
                let detail = stderr.trim();
                bail!(
                    "gh api {endpoint} failed: {}",
                    if detail.is_empty() { "unknown error" } else { detail }
                );
            }
            serde_json::from_str(&stdout).context("invalid JSON from gh api issue read")?
        }
        ForgeKind::Forgejo => {
            let base = issue_api_base(remote);
            let token = forgejo_token();
            let issue_url = format!("{base}/repos/{}/{}/issues/{number}", remote.owner, remote.repo);
            run_curl_json("GET", &issue_url, token.as_deref(), None)
                .with_context(|| format!("failed to inspect Forgejo issue #{number}"))?
        }
    };
    if val.get("pull_request").is_some_and(|v| !v.is_null()) {
        bail!("Item #{number} is a pull request, not an issue.");
    }
    Ok(())
}

fn issue_state_api_str(state: IssueState) -> &'static str {
    match state {
        IssueState::Open => "open",
        IssueState::Closed => "closed",
    }
}

/// Creates a new issue in the project's own GitHub or Forgejo repository.
pub fn create_issue(
    cwd: impl AsRef<Path>,
    remote_override: Option<&ForgeRemote>,
    input: &CreateIssueInput,
) -> Result<IssueDetail> {
    let title = validate_issue_title(&input.title)?;
    if let Some(ref body) = input.body {
        ensure!(
            body.len() <= MAX_ISSUE_BODY_BYTES,
            "Issue body exceeds maximum size ({MAX_ISSUE_BODY_BYTES} bytes)."
        );
    }
    let labels = normalize_issue_labels(&input.labels)?;

    let root = cwd.as_ref();
    let remote = ensure_writable_remote(root, remote_override)?;

    match remote.forge {
        ForgeKind::Github => {
            let endpoint = format!("repos/{}/{}/issues", remote.owner, remote.repo);
            let mut body_obj = serde_json::Map::new();
            body_obj.insert("title".to_owned(), json!(title));
            if let Some(ref body) = input.body {
                body_obj.insert("body".to_owned(), json!(body));
            }
            if !labels.is_empty() {
                body_obj.insert("labels".to_owned(), json!(labels));
            }
            let mut args = vec!["api".to_owned(), "-X".to_owned(), "POST".to_owned()];
            args.extend(gh_hostname_args(&remote));
            args.push(endpoint.clone());
            args.push("--input".to_owned());
            args.push("-".to_owned());
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let payload = serde_json::to_vec(&Value::Object(body_obj))?;
            let (ok, stdout, stderr) = run_gh_with_stdin(root, &arg_refs, &payload)
                .context("failed to create GitHub issue")?;
            if !ok {
                bail!("gh api POST {endpoint} failed: {}", stderr.trim());
            }
            let val: Value =
                serde_json::from_str(&stdout).context("invalid JSON from gh api issue create")?;
            parse_issue_detail_json(&remote, &val, None, false, true)
        }
        ForgeKind::Forgejo => {
            let base = issue_api_base(&remote);
            let token = forgejo_token();
            let mut body_obj = serde_json::Map::new();
            body_obj.insert("title".to_owned(), json!(title));
            if let Some(ref body) = input.body {
                body_obj.insert("body".to_owned(), json!(body));
            }
            if !labels.is_empty() {
                let ids = resolve_forgejo_label_ids(&base, &remote, token.as_deref(), &labels)?;
                body_obj.insert("labels".to_owned(), json!(ids));
            }
            let url = format!("{base}/repos/{}/{}/issues", remote.owner, remote.repo);
            let val = run_curl_json("POST", &url, token.as_deref(), Some(&Value::Object(body_obj)))
                .context("failed to create Forgejo issue")?;
            parse_issue_detail_json(&remote, &val, None, false, true)
        }
    }
}

/// Updates an existing issue's title, body, state (`open`/`closed`), or labels in the
/// project's own GitHub or Forgejo repository.
pub fn update_issue(
    cwd: impl AsRef<Path>,
    remote_override: Option<&ForgeRemote>,
    number: u64,
    input: &UpdateIssueInput,
) -> Result<IssueDetail> {
    ensure!(number > 0, "Issue number must be positive.");
    ensure!(
        !input.is_empty(),
        "Provide at least one field to update (`title`, `body`, `state`, or `labels`)."
    );
    let title = input.title.as_deref().map(validate_issue_title).transpose()?;
    if let Some(ref body) = input.body {
        ensure!(
            body.len() <= MAX_ISSUE_BODY_BYTES,
            "Issue body exceeds maximum size ({MAX_ISSUE_BODY_BYTES} bytes)."
        );
    }
    let labels = input
        .labels
        .as_deref()
        .map(normalize_issue_labels)
        .transpose()?;

    let root = cwd.as_ref();
    let remote = ensure_writable_remote(root, remote_override)?;
    ensure_is_issue_not_pr(root, &remote, number)?;

    match remote.forge {
        ForgeKind::Github => {
            let endpoint = format!("repos/{}/{}/issues/{number}", remote.owner, remote.repo);
            let mut patch = serde_json::Map::new();
            if let Some(ref t) = title {
                patch.insert("title".to_owned(), json!(t));
            }
            if let Some(ref b) = input.body {
                patch.insert("body".to_owned(), json!(b));
            }
            if let Some(s) = input.state {
                patch.insert("state".to_owned(), json!(issue_state_api_str(s)));
            }
            if let Some(ref ls) = labels {
                patch.insert("labels".to_owned(), json!(ls));
            }
            let mut args = vec!["api".to_owned(), "-X".to_owned(), "PATCH".to_owned()];
            args.extend(gh_hostname_args(&remote));
            args.push(endpoint.clone());
            args.push("--input".to_owned());
            args.push("-".to_owned());
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let payload = serde_json::to_vec(&Value::Object(patch))?;
            let (ok, stdout, stderr) = run_gh_with_stdin(root, &arg_refs, &payload)
                .with_context(|| format!("failed to update GitHub issue #{number}"))?;
            if !ok {
                bail!("gh api PATCH {endpoint} failed: {}", stderr.trim());
            }
            let val: Value =
                serde_json::from_str(&stdout).context("invalid JSON from gh api issue update")?;
            parse_issue_detail_json(&remote, &val, None, false, true)
        }
        ForgeKind::Forgejo => {
            let base = issue_api_base(&remote);
            let token = forgejo_token();
            let issue_url = format!("{base}/repos/{}/{}/issues/{number}", remote.owner, remote.repo);
            // Resolve and validate label names before sending any PATCH mutation.
            let label_ids = labels
                .as_deref()
                .map(|ls| resolve_forgejo_label_ids(&base, &remote, token.as_deref(), ls))
                .transpose()?;
            let mut patch = serde_json::Map::new();
            if let Some(ref t) = title {
                patch.insert("title".to_owned(), json!(t));
            }
            if let Some(ref b) = input.body {
                patch.insert("body".to_owned(), json!(b));
            }
            if let Some(s) = input.state {
                patch.insert("state".to_owned(), json!(issue_state_api_str(s)));
            }
            let mut updated_json = None;
            if !patch.is_empty() {
                let val = run_curl_json(
                    "PATCH",
                    &issue_url,
                    token.as_deref(),
                    Some(&Value::Object(patch)),
                )
                .with_context(|| format!("failed to update Forgejo issue #{number}"))?;
                updated_json = Some(val);
            }
            if let Some(ids) = label_ids {
                let labels_url = format!("{issue_url}/labels");
                run_curl_json("PUT", &labels_url, token.as_deref(), Some(&json!({ "labels": ids })))
                    .with_context(|| format!("failed to update labels on Forgejo issue #{number}"))?;
                let val = run_curl_json("GET", &issue_url, token.as_deref(), None)
                    .with_context(|| format!("failed to reload Forgejo issue #{number}"))?;
                updated_json = Some(val);
            }
            let val = updated_json.ok_or_else(|| anyhow!("No fields updated for issue #{number}."))?;
            parse_issue_detail_json(&remote, &val, None, false, true)
        }
    }
}
