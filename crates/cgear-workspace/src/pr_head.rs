//! Fetch a server-resolved PR tip without updating any checkout or remote-tracking branch.
use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use cgear_contracts::{ForgeKind, PullRequestInfo, PullRequestState};
use uuid::Uuid;

use crate::forge::{ForgeRemote, parse_forge_remote};
use crate::vcs::{git_succeeds, run_git_output, run_git_stdout};

fn repository(pr: &PullRequestInfo) -> Result<ForgeRemote> {
    let segment = match pr.forge {
        ForgeKind::Github => "pull",
        ForgeKind::Forgejo => "pulls",
    };
    let url = pr.url.trim_end_matches('/');
    ensure!(
        pr.number > 0
            && (url.starts_with("https://") || url.starts_with("http://"))
            && !url.contains(['?', '#']),
        "Invalid PR URL"
    );
    let base = url
        .strip_suffix(&format!("/{segment}/{}", pr.number))
        .and_then(parse_forge_remote)
        .context("PR URL does not identify the requested repository")?;
    ensure!(
        base.forge == pr.forge && base.slug().eq_ignore_ascii_case(&pr.repo),
        "PR repository changed"
    );
    Ok(base)
}

fn configured_remote(root: &Path, base: &ForgeRemote, slug: &str) -> Result<Option<String>> {
    let remotes = run_git_stdout(root, &["remote"])?;
    let mut names: Vec<_> = remotes.lines().collect();
    names.sort_by_key(|name| *name != "origin");
    for name in names {
        if name.starts_with('-')
            || name.contains(':')
            || name.starts_with('/')
            || name.contains("..")
        {
            continue;
        }
        let Ok(url) = run_git_stdout(root, &["remote", "get-url", "--", name]) else {
            continue;
        };
        if let Some(remote) = parse_forge_remote(&url)
            && remote.forge == base.forge
            && remote.host == base.host
            && remote.slug().eq_ignore_ascii_case(slug)
        {
            return Ok(Some(name.to_owned()));
        }
    }
    Ok(None)
}

// Only an unavailable ref permits trying a second source. A fetched but mismatched
// commit is an observed race and must force a fresh PR lookup.
fn fetch_tip(root: &Path, remote: &str, source: &str, expected: &str) -> Result<bool> {
    let temporary = format!("refs/cgear/pr-fetch/{}", Uuid::new_v4());
    let spec = format!("{source}:{temporary}");
    let output = run_git_output(
        root,
        &[
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-prune",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--refmap=",
            "--",
            remote,
            &spec,
        ],
    )?;
    let oid = run_git_stdout(root, &["show-ref", "--hash", "--verify", &temporary]);
    if !output.status.success() && oid.is_err() {
        return Ok(false);
    }
    let oid = oid.context("Git did not publish the fetched PR ref")?;
    run_git_stdout(root, &["update-ref", "--no-deref", "-d", &temporary, &oid])
        .context("Could not remove the temporary PR ref")?;
    ensure!(
        output.status.success(),
        "PR fetch failed after updating the temporary ref"
    );
    ensure!(
        oid.eq_ignore_ascii_case(expected),
        "PR head changed during fetch. Refresh the pull request."
    );
    ensure!(
        run_git_stdout(root, &["--no-replace-objects", "cat-file", "-t", &oid])? == "commit",
        "PR head is not a commit"
    );
    Ok(true)
}

fn fallback_repository(pr: &PullRequestInfo) -> Option<&str> {
    if !matches!(pr.state, PullRequestState::Open | PullRequestState::Draft) {
        return None;
    }
    let head = pr.head_repository_name_with_owner.as_deref();
    match pr.is_cross_repository {
        Some(false) if head.is_none_or(|slug| slug.eq_ignore_ascii_case(&pr.repo)) => {
            Some(&pr.repo)
        }
        Some(true) => head.filter(|slug| !slug.eq_ignore_ascii_case(&pr.repo)),
        _ => None,
    }
}

/// Only pass a fresh host response. No remote URLs are accepted from the caller.
/// The returned object is unpinned until the caller creates or refreshes the checkout.
pub fn fetch_pr_head(root: &Path, pr: &PullRequestInfo) -> Result<String> {
    let base = repository(pr)?;
    let expected = pr
        .head_sha
        .as_deref()
        .filter(|sha| {
            matches!(sha.len(), 40 | 64)
                && sha.bytes().all(|b| b.is_ascii_hexdigit())
                && sha.bytes().any(|b| b != b'0')
        })
        .context("The host did not report a complete PR head SHA")?;
    let remote = configured_remote(root, &base, &pr.repo)?
        .context("PR base repository is not configured")?;
    if fetch_tip(
        root,
        &remote,
        &format!("refs/pull/{}/head", pr.number),
        expected,
    )? {
        return Ok(expected.to_ascii_lowercase());
    }
    if let Some(slug) = fallback_repository(pr)
        && let Some(source) = configured_remote(root, &base, slug)?
    {
        let branch = format!("refs/heads/{}", pr.head_branch);
        ensure!(
            git_succeeds(root, &["check-ref-format", &branch]),
            "Invalid PR branch"
        );
        if fetch_tip(root, &source, &branch, expected)? {
            return Ok(expected.to_ascii_lowercase());
        }
    }
    bail!("Could not fetch the verified head of PR #{}", pr.number)
}
