use super::{
    ConfiguredHost, GITHUB_PR_VIEW_JSON_FIELDS, ForgeKind, ForgeRemote, configured_forgejo_hosts,
    configured_github_host, forgejo_token, parse_forgejo_pr_detail, parse_github_pr_json,
    require_forge_remote, run_curl_json, run_gh,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use cgear_contracts::PullRequestInfo;
use serde_json::Value;
use std::path::Path;

#[derive(Debug)]
struct Authority {
    host: String,
    port: Option<u16>,
}

#[derive(Debug)]
struct WebUrl {
    scheme: String,
    authority: Authority,
    path: String,
}

#[derive(Debug)]
struct ExpectedWeb {
    forge: ForgeKind,
    scheme: String,
    authority: String,
    owner: String,
    repo: String,
    mount: Vec<String>,
}

impl ExpectedWeb {
    fn slug(&self) -> String {
        format!("{}/{}", self.owner, self.repo)
    }
}

fn parse_port(raw: &str) -> Option<u16> {
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let port: u32 = raw.parse().ok()?;
    (port > 0 && port <= 65_535).then_some(port as u16)
}

fn parse_authority(raw: &str) -> Option<Authority> {
    if raw.is_empty()
        || raw.contains('@')
        || raw
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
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
        let port = if tail.is_empty() {
            None
        } else {
            Some(parse_port(tail.strip_prefix(':')?)?)
        };
        return Some(Authority {
            host: format!("[{}]", host.to_ascii_lowercase()),
            port,
        });
    }
    if raw.contains('[') || raw.contains(']') {
        return None;
    }
    let (host, port) = match raw.rsplit_once(':') {
        Some((host, port)) => {
            if host.is_empty() || host.contains(':') {
                return None;
            }
            (host, Some(parse_port(port)?))
        }
        None => (raw, None),
    };
    if host.is_empty()
        || host
            .chars()
            .any(|character| matches!(character, '/' | '?' | '#' | '\\'))
    {
        return None;
    }
    Some(Authority {
        host: host.to_ascii_lowercase(),
        port,
    })
}

fn authority_key(authority: &Authority, scheme: &str) -> String {
    let port = match (authority.port, scheme) {
        (Some(443), "https") | (Some(80), "http") => None,
        (port, _) => port,
    };
    match port {
        Some(port) => format!("{}:{port}", authority.host),
        None => authority.host.clone(),
    }
}

fn configured_matches_remote(configured: &ConfiguredHost, remote: &ForgeRemote) -> bool {
    configured.host == remote.host || configured.hostname == remote.host
}

fn expected_web(remote: &ForgeRemote) -> Result<ExpectedWeb> {
    let (configured, mount) = match remote.forge {
        ForgeKind::Github => (
            configured_github_host().filter(|candidate| configured_matches_remote(candidate, remote)),
            Vec::new(),
        ),
        ForgeKind::Forgejo => {
            let configured = configured_forgejo_hosts()
                .into_iter()
                .find(|candidate| configured_matches_remote(candidate, remote));
            let mount = configured
                .as_ref()
                .map(|candidate| {
                    candidate
                        .mount
                        .split('/')
                        .filter(|segment| !segment.is_empty())
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            (configured, mount)
        }
    };
    let scheme = if remote.scheme == "http" {
        "http".to_owned()
    } else {
        configured
            .as_ref()
            .and_then(|candidate| candidate.scheme.as_deref())
            .filter(|scheme| matches!(*scheme, "http" | "https"))
            .unwrap_or(remote.scheme.as_str())
            .to_owned()
    };
    let host = configured
        .as_ref()
        .map_or(remote.host.as_str(), |candidate| candidate.host.as_str());
    let authority = parse_authority(host)
        .map(|authority| authority_key(&authority, &scheme))
        .ok_or_else(|| anyhow!("Forge host `{host}` is not a valid web authority."))?;
    Ok(ExpectedWeb {
        forge: remote.forge,
        scheme,
        authority,
        owner: remote.owner.clone(),
        repo: remote.repo.clone(),
        mount,
    })
}

fn parse_web_url(raw: &str) -> Result<WebUrl> {
    if raw.is_empty()
        || raw
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        bail!("Pull request URL contains whitespace or control characters.");
    }
    let Some((raw_scheme, rest)) = raw.split_once("://") else {
        bail!("Unsupported pull request URL `{raw}`.");
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https") {
        bail!("Unsupported pull request URL scheme `{raw_scheme}`.");
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let raw_authority = &rest[..authority_end];
    let authority = parse_authority(raw_authority)
        .ok_or_else(|| anyhow!("Invalid pull request URL authority `{raw_authority}`."))?;
    let path = rest[authority_end..]
        .split(['?', '#'])
        .next()
        .unwrap_or("");
    if !path.starts_with('/') {
        bail!("Pull request URL must include a repository path.");
    }
    Ok(WebUrl {
        scheme,
        authority,
        path: path.to_owned(),
    })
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
    if segments.iter().any(|segment| {
        segment.is_empty()
            || matches!(*segment, "." | "..")
            || segment
                .chars()
                .any(|character| character == '\\' || character.is_control())
    }) {
        return None;
    }
    Some(segments)
}

fn parse_positive_number(raw: &str) -> Option<u64> {
    if raw.is_empty()
        || raw.starts_with('0')
        || !raw.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let number: u64 = raw.parse().ok()?;
    (number > 0).then_some(number)
}

fn validate_web_url(web: &WebUrl, expected: &ExpectedWeb) -> Result<u64> {
    if web.scheme != expected.scheme {
        bail!(
            "Pull request URL scheme `{}` does not match the current repository scheme `{}`.",
            web.scheme,
            expected.scheme
        );
    }
    let authority = authority_key(&web.authority, &web.scheme);
    if authority != expected.authority {
        bail!(
            "Unsupported pull request URL host `{authority}`; expected `{}` for the current {} repository `{}`.",
            expected.authority,
            match expected.forge {
                ForgeKind::Github => "GitHub",
                ForgeKind::Forgejo => "Forgejo",
            },
            expected.slug()
        );
    }
    let segments = path_segments(&web.path)
        .ok_or_else(|| anyhow!("Pull request URL has an invalid path `{}`.", web.path))?;
    match expected.forge {
        ForgeKind::Github => {
            if segments.len() < 4 || segments[2] != "pull" {
                bail!(
                    "Unsupported pull request URL path `{}`; expected a GitHub `/owner/repo/pull/<number>` URL.",
                    web.path
                );
            }
            if !segments[0].eq_ignore_ascii_case(&expected.owner)
                || !segments[1].eq_ignore_ascii_case(&expected.repo)
            {
                bail!(
                    "Pull request URL is for repository `{}/{}`, not the current repository `{}`.",
                    segments[0],
                    segments[1],
                    expected.slug()
                );
            }
            parse_positive_number(segments[3]).ok_or_else(|| {
                anyhow!(
                    "Invalid pull request number in URL path `{}`.",
                    web.path
                )
            })
        }
        ForgeKind::Forgejo => {
            let offset = expected.mount.len();
            for (index, mount_segment) in expected.mount.iter().enumerate() {
                if segments.get(index).copied() != Some(mount_segment.as_str()) {
                    bail!(
                        "Pull request URL path `{}` is outside the current Forgejo subpath `{}`.",
                        web.path,
                        expected.mount.join("/")
                    );
                }
            }
            let Some(owner) = segments.get(offset) else {
                bail!(
                    "Pull request URL path `{}` does not name the current repository `{}`.",
                    web.path,
                    expected.slug()
                );
            };
            let Some(repo) = segments.get(offset + 1) else {
                bail!(
                    "Pull request URL path `{}` does not name the current repository `{}`.",
                    web.path,
                    expected.slug()
                );
            };
            if !owner.eq_ignore_ascii_case(&expected.owner)
                || !repo.eq_ignore_ascii_case(&expected.repo)
            {
                bail!(
                    "Pull request URL is for repository `{owner}/{repo}`, not the current repository `{}`.",
                    expected.slug()
                );
            }
            if segments.get(offset + 2).copied() != Some("pulls") {
                bail!(
                    "Unsupported pull request URL path `{}`; expected a Forgejo `/pulls/<number>` URL.",
                    web.path
                );
            }
            let number = segments.get(offset + 3).copied().ok_or_else(|| {
                anyhow!("Missing pull request number in URL path `{}`.", web.path)
            })?;
            parse_positive_number(number).ok_or_else(|| {
                anyhow!(
                    "Invalid pull request number in URL path `{}`.",
                    web.path
                )
            })
        }
    }
}

fn parse_reference(reference: &str, expected: &ExpectedWeb) -> Result<u64> {
    let trimmed = reference.trim();
    if trimmed.is_empty() {
        bail!("Pull request reference cannot be empty.");
    }
    if trimmed
        .chars()
        .any(|character| character.is_control())
    {
        bail!("Pull request reference contains control characters.");
    }
    if let Some(rest) = trimmed.strip_prefix('#') {
        return parse_positive_number(rest).ok_or_else(|| {
            anyhow!("Invalid pull request reference `{trimmed}`; expected `#<positive number>`.")
        });
    }
    if trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        return parse_positive_number(trimmed).ok_or_else(|| {
            anyhow!(
                "Invalid pull request reference `{trimmed}`; expected a positive number without leading zeros."
            )
        });
    }
    if trimmed.contains("://") {
        let url = parse_web_url(trimmed)?;
        return validate_web_url(&url, expected);
    }
    bail!(
        "Unsupported pull request reference `{trimmed}`. Use a pull request number, `#<number>`, or a full URL for the current repository."
    );
}

fn validate_response_url(url: &str, expected: &ExpectedWeb, number: u64) -> Result<()> {
    let url = url.trim();
    if url.is_empty() {
        bail!("Pull request response did not include a web URL.");
    }
    let web = parse_web_url(url)?;
    let resolved = validate_web_url(&web, expected)?;
    ensure!(
        resolved == number,
        "Pull request response URL `{url}` names #{resolved}, expected #{number}."
    );
    Ok(())
}

fn resolve_github(
    root: &Path,
    remote: &ForgeRemote,
    expected: &ExpectedWeb,
    number: u64,
) -> Result<PullRequestInfo> {
    let number_arg = number.to_string();
    let (ok, stdout, stderr) = run_gh(
        root,
        &[
            "pr",
            "view",
            &number_arg,
            "--json",
            GITHUB_PR_VIEW_JSON_FIELDS,
        ],
    )
    .with_context(|| format!("failed to read GitHub pull request #{number}"))?;
    if !ok {
        let detail = stderr.trim();
        if detail.is_empty() {
            bail!("gh pr view #{number} failed.");
        }
        bail!("gh pr view #{number} failed: {detail}");
    }
    let value: Value = serde_json::from_str(&stdout)
        .with_context(|| format!("invalid JSON from gh pr view for pull request #{number}"))?;
    let pr = parse_github_pr_json(&remote.slug(), &value)?;
    ensure!(
        pr.number == number,
        "gh pr view returned pull request #{} instead of #{number}.",
        pr.number
    );
    validate_response_url(&pr.url, expected, number).map_err(|error| {
        anyhow!("gh pr view returned an unexpected URL for pull request #{number}: {error}")
    })?;
    Ok(pr)
}

fn resolve_forgejo(
    remote: &ForgeRemote,
    expected: &ExpectedWeb,
    number: u64,
    with_checks: bool,
) -> Result<PullRequestInfo> {
    let url = format!(
        "{}/repos/{}/{}/pulls/{number}",
        remote.api_base(),
        remote.owner,
        remote.repo
    );
    let pr = run_curl_json("GET", &url, forgejo_token().as_deref(), None)
        .with_context(|| format!("failed to read Forgejo pull request #{number}"))?;
    ensure!(
        pr.get("number").and_then(Value::as_u64) == Some(number),
        "Forgejo API returned a different pull request number for #{number}."
    );
    let response_url = pr
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or("");
    validate_response_url(response_url, expected, number).map_err(|error| {
        anyhow!("Forgejo API returned an unexpected URL for pull request #{number}: {error}")
    })?;
    if with_checks {
        super::parse_forgejo_pr(remote, &pr, "")
    } else {
        parse_forgejo_pr_detail(remote, &pr)
    }
}

pub(super) fn resolve_review_branch(
    root: &Path,
    remote: &ForgeRemote,
    url: &str,
) -> Result<PullRequestInfo> {
    let expected = expected_web(remote)?;
    let number = validate_web_url(&parse_web_url(url)?, &expected)?;
    match remote.forge {
        ForgeKind::Github => resolve_github(root, remote, &expected, number),
        ForgeKind::Forgejo => resolve_forgejo(remote, &expected, number, true),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPullRequestTarget {
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
}

fn is_valid_repo_slug(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    [owner, name].iter().all(|s| {
        !matches!(*s, "" | "." | "..")
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    })
}

/// Parses a GitHub (`/owner/repo/pull/<n>`) or Forgejo (`/owner/repo/pulls/<n>`) PR URL
/// into its canonical `(host, repository, number, url)` identity without touching the network.
pub fn parse_pull_request_url(raw: &str) -> Result<ParsedPullRequestTarget> {
    let trimmed = raw.trim();
    let web = parse_web_url(trimmed)?;
    let authority = authority_key(&web.authority, &web.scheme);
    let hostname = web.authority.host.as_str();
    let segments = path_segments(&web.path)
        .ok_or_else(|| anyhow!("Pull request URL has an invalid path `{}`.", web.path))?;

    let configured_gh = configured_github_host()
        .filter(|c| c.host == authority || c.hostname == hostname);
    let is_gh = super::is_github_hostname(hostname) || configured_gh.is_some();

    if is_gh {
        if segments.len() < 4 || segments[2] != "pull" {
            bail!(
                "Unsupported GitHub pull request URL path `{}`; expected `/owner/repo/pull/<number>`.",
                web.path
            );
        }
        let repo = format!("{}/{}", segments[0], segments[1]);
        if !is_valid_repo_slug(&repo) {
            bail!("Invalid repository `{repo}` in pull request URL.");
        }
        let number = parse_positive_number(segments[3])
            .ok_or_else(|| anyhow!("Invalid pull request number in URL `{trimmed}`."))?;
        let url = format!("{}://{authority}/{repo}/pull/{number}", web.scheme);
        return Ok(ParsedPullRequestTarget {
            host: authority,
            repository: repo,
            number,
            url,
        });
    }

    let configured_fj = configured_forgejo_hosts()
        .into_iter()
        .find(|c| c.host == authority || c.hostname == hostname);
    let is_fj = super::is_forgejo_hostname(hostname) || configured_fj.is_some();

    if is_fj {
        let mount: Vec<&str> = configured_fj
            .as_ref()
            .map(|c| c.mount.split('/').filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        let offset = mount.len();
        for (idx, seg) in mount.iter().enumerate() {
            if segments.get(idx).copied() != Some(*seg) {
                bail!(
                    "Pull request URL path `{}` is outside configured Forgejo mount `{}`.",
                    web.path,
                    mount.join("/")
                );
            }
        }
        if segments.len() < offset + 4 || segments[offset + 2] != "pulls" {
            bail!(
                "Unsupported Forgejo pull request URL path `{}`; expected `/owner/repo/pulls/<number>`.",
                web.path
            );
        }
        let repo = format!("{}/{}", segments[offset], segments[offset + 1]);
        if !is_valid_repo_slug(&repo) {
            bail!("Invalid repository `{repo}` in pull request URL.");
        }
        let number = parse_positive_number(segments[offset + 3])
            .ok_or_else(|| anyhow!("Invalid pull request number in URL `{trimmed}`."))?;
        let prefix = if mount.is_empty() {
            String::new()
        } else {
            format!("/{}", mount.join("/"))
        };
        let url = format!("{}://{authority}{prefix}/{repo}/pulls/{number}", web.scheme);
        return Ok(ParsedPullRequestTarget {
            host: authority,
            repository: repo,
            number,
            url,
        });
    }

    // Generic self-hosted Forgejo/GitHub check: accept only recognized hosts.
    bail!("Unsupported pull request URL host `{authority}`.")
}

/// Resolves a pull request target from `url` or `(repository, number, host)` with optional
/// workspace remote fallback.
pub fn resolve_pull_request_target(
    root: Option<&Path>,
    url: Option<&str>,
    repository: Option<&str>,
    number: Option<u64>,
    host: Option<&str>,
) -> Result<ParsedPullRequestTarget> {
    let url = url.map(str::trim).filter(|s| !s.is_empty());
    let repository = repository.map(str::trim).filter(|s| !s.is_empty());
    let host = host.map(str::trim).filter(|s| !s.is_empty());
    let remote = root.and_then(super::detect_forge_remote);

    if let Some(raw_url) = url {
        match parse_pull_request_url(raw_url) {
            Ok(parsed) => return Ok(parsed),
            Err(err) => {
                // Allow custom HTTP(S) URLs when repository and number are both supplied explicitly.
                if let (Some(repo), Some(num)) = (repository, number)
                    && num > 0
                    && is_valid_repo_slug(repo)
                {
                    let web = parse_web_url(raw_url)?;
                    let resolved_host = host
                        .map(|h| h.to_ascii_lowercase())
                        .unwrap_or_else(|| authority_key(&web.authority, &web.scheme));
                    return Ok(ParsedPullRequestTarget {
                        host: resolved_host,
                        repository: repo.to_owned(),
                        number: num,
                        url: raw_url.to_owned(),
                    });
                }
                return Err(err);
            }
        }
    }

    let num = number
        .filter(|n| *n > 0)
        .ok_or_else(|| anyhow!("Provide a pull request `url` or positive `number`."))?;
    let repo = repository
        .map(str::to_owned)
        .or_else(|| remote.as_ref().map(ForgeRemote::slug))
        .ok_or_else(|| anyhow!("Provide `repository` (`owner/repo`) when no forge remote is detected."))?;
    if !is_valid_repo_slug(&repo) {
        bail!("Invalid repository `{repo}`; expected `owner/repo`.");
    }
    let resolved_host = host
        .map(|h| h.to_ascii_lowercase())
        .or_else(|| remote.as_ref().map(|r| r.host.to_ascii_lowercase()))
        .ok_or_else(|| anyhow!("Provide `host` when no forge remote is detected."))?;
    let is_fj = super::is_forgejo_hostname(&resolved_host)
        || configured_forgejo_hosts()
            .iter()
            .any(|c| c.host == resolved_host || c.hostname == resolved_host)
        || remote
            .as_ref()
            .is_some_and(|r| r.forge == ForgeKind::Forgejo && r.host.eq_ignore_ascii_case(&resolved_host));
    let scheme = remote
        .as_ref()
        .filter(|r| r.host.eq_ignore_ascii_case(&resolved_host))
        .map(|r| r.scheme.as_str())
        .unwrap_or("https");
    let segment = if is_fj { "pulls" } else { "pull" };
    Ok(ParsedPullRequestTarget {
        host: resolved_host.clone(),
        repository: repo.clone(),
        number: num,
        url: format!("{scheme}://{resolved_host}/{repo}/{segment}/{num}"),
    })
}

/// Resolves a pull request reference without checking out or modifying the workspace.
///
/// References are a positive pull request number, `#<number>`, or a full web URL for the
/// current repository on the detected GitHub or Forgejo host.
pub fn resolve_pull_request(root: &Path, reference: &str) -> Result<PullRequestInfo> {
    let remote = require_forge_remote(root)?;
    let expected = expected_web(&remote)?;
    let number = parse_reference(reference, &expected)?;
    match remote.forge {
        ForgeKind::Github => resolve_github(root, &remote, &expected, number),
        ForgeKind::Forgejo => resolve_forgejo(&remote, &expected, number, false),
    }
}
