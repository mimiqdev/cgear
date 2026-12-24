use super::{
    ForgeKind, ForgeRemote, activity_checkout, detect_forge_remote, forgejo_token, run_curl_json,
    run_gh,
};
use anyhow::{Context, Result, ensure};
use cgear_contracts::{
    PullRequestActivityEntry, PullRequestActivityKind as Kind, PullRequestActivityPage,
};
use serde_json::Value;
use std::path::Path;

#[derive(Debug)]
pub struct ActivityTargetChanged;

impl std::fmt::Display for ActivityTargetChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Workspace or pull request changed. Refresh the pull request.")
    }
}

impl std::error::Error for ActivityTargetChanged {}

const PAGE_SIZE: usize = 30;
const BODY_LIMIT: usize = 8192;

fn read(root: &Path, remote: &ForgeRemote, suffix: &str) -> Result<Value> {
    let path = format!("repos/{}/{suffix}", remote.slug());
    match remote.forge {
        ForgeKind::Github => {
            let (ok, stdout, _) = run_gh(root, &["api", "--hostname", &remote.host, &path])?;
            ensure!(
                ok,
                "GitHub activity unavailable. Check repository access and retry."
            );
            serde_json::from_str(&stdout).context("Invalid GitHub activity response")
        }
        ForgeKind::Forgejo => run_curl_json(
            "GET",
            &format!("{}/{path}", remote.api_base()),
            forgejo_token().as_deref(),
            None,
        )
        .context("Forgejo activity unavailable. Check repository access and retry."),
    }
}

fn entry(kind: Kind, row: &Value) -> Result<PullRequestActivityEntry> {
    let field = |paths: &[&str]| {
        paths
            .iter()
            .find_map(|path| row.pointer(path)?.as_str().filter(|v| !v.is_empty()))
    };
    let (id, author, text, date) = match kind {
        Kind::Commits => (
            field(&["/sha"]).context("Missing commit SHA")?.to_owned(),
            field(&["/author/login", "/commit/author/name"]),
            field(&["/commit/message"]),
            field(&["/commit/author/date", "/commit/committer/date"]),
        ),
        _ => (
            row["id"]
                .as_u64()
                .context("Missing activity ID")?
                .to_string(),
            field(&["/user/login", "/user/username"]),
            field(&["/body"]),
            field(&["/submitted_at", "/created_at"]),
        ),
    };
    let text = text.unwrap_or_default();
    let end = text.floor_char_boundary(BODY_LIMIT.min(text.len()));
    Ok(PullRequestActivityEntry {
        artifact: None,
        id,
        author: author.unwrap_or("Unknown").to_owned(),
        text: text[..end].to_owned(),
        truncated: end < text.len(),
        occurred_at: date.map(str::to_owned),
        review_state: if kind == Kind::Reviews {
            field(&["/state"]).map(str::to_owned)
        } else {
            None
        },
    })
}

#[test]
fn artifact_source_is_bounded_and_revision_scoped() {
    let sha = "a".repeat(40);
    let row = serde_json::json!({"number":1, "name":"report", "type":"embedded_html",
        "commit_oid":sha, "body":"界".repeat(32_001)});
    let response = format!("HTTP/2 200 OK\n\n[{row}]");
    let (rows, more) = parse_artifacts(&response, &sha).unwrap();
    assert!(!more);
    assert!(rows[0].truncated);
    assert_eq!(rows[0].text.chars().count(), 32_000);
    assert!(
        parse_artifacts(&response, &"b".repeat(40))
            .unwrap_err()
            .is::<ActivityTargetChanged>()
    );
    assert!(parse_artifacts("HTTP/2 200 OK\n\n[{}]", &sha).is_err());
}

fn artifacts(
    root: &Path,
    host: &str,
    path: &str,
    sha: &str,
) -> Result<(Vec<PullRequestActivityEntry>, bool)> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    const MAX_BYTES: u64 = 64 * 1024 * 1024;
    let mut child = Command::new(super::gh_bin())
        .args(["api", "--hostname", host, path, "--include"])
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut bytes = Vec::new();
    let result = child
        .stdout
        .take()
        .unwrap()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes);
    if result.is_err() || bytes.len() as u64 > MAX_BYTES {
        let _ = child.kill();
    }
    let status = child.wait()?;
    result?;
    ensure!(
        bytes.len() as u64 <= MAX_BYTES,
        "Artifact page exceeds 64 MiB"
    );
    ensure!(
        status.success(),
        "GitHub PR artifacts unavailable. Check repository access and retry."
    );
    parse_artifacts(std::str::from_utf8(&bytes)?, sha)
}

fn parse_artifacts(response: &str, sha: &str) -> Result<(Vec<PullRequestActivityEntry>, bool)> {
    let (headers, body) = response
        .split_once("\r\n\r\n")
        .or_else(|| response.split_once("\n\n"))
        .context("Missing GitHub response headers")?;
    let has_next = headers.lines().any(|line| {
        line.split_once(':').is_some_and(|(name, value)| {
            name.eq_ignore_ascii_case("link") && value.contains("rel=\"next\"")
        })
    });
    let rows: Vec<Value> = serde_json::from_str(body)?;
    ensure!(rows.len() <= 5, "Unexpected GitHub artifact page size");
    let entries = rows
        .iter()
        .map(|row| {
            let commit = match &row["commit_oid"] {
                Value::Null => None,
                Value::String(value) if value == sha => Some(value.clone()),
                _ => return Err(ActivityTargetChanged.into()),
            };
            let text = row["body"].as_str().context("Missing artifact body")?;
            let end = text
                .char_indices()
                .nth(32_000)
                .map_or(text.len(), |(i, _)| i);
            Ok(PullRequestActivityEntry {
                id: row["number"]
                    .as_u64()
                    .filter(|n| *n > 0)
                    .context("Missing artifact number")?
                    .to_string(),
                artifact: Some(cgear_contracts::PullRequestArtifactMetadata {
                    name: row["name"]
                        .as_str()
                        .context("Missing artifact name")?
                        .into(),
                    artifact_type: row["type"]
                        .as_str()
                        .context("Missing artifact type")?
                        .into(),
                    commit_sha: commit,
                }),
                author: row["updated_by_actor"]["login"]
                    .as_str()
                    .unwrap_or("Unknown")
                    .into(),
                occurred_at: row["updated_at"].as_str().map(str::to_owned),
                text: text[..end].into(),
                truncated: end < text.len(),
                review_state: None,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((entries, has_next))
}

pub fn fetch_pull_request_activity(
    root: &Path,
    number: u64,
    expected_url: &str,
    head: &str,
    kind: Kind,
    page: u32,
    head_sha: Option<&str>,
    require_checkout: bool,
) -> Result<PullRequestActivityPage> {
    ensure!(number > 0 && page > 0, "Invalid PR number or page");
    let remote = detect_forge_remote(root).context("No supported forge remote")?;
    let checkout = if require_checkout {
        Some(activity_checkout(root, head, expected_url).ok_or(ActivityTargetChanged)?)
    } else {
        None
    };
    if kind == Kind::Artifacts {
        ensure!(
            remote.forge == ForgeKind::Github,
            "PR artifacts require GitHub"
        );
    }
    let pr = read(root, &remote, &format!("pulls/{number}"))?;
    ensure!(
        pr["number"].as_u64() == Some(number)
            && pr.pointer("/head/ref").and_then(Value::as_str) == Some(head)
            && pr["html_url"].as_str() == Some(expected_url),
        ActivityTargetChanged
    );
    let endpoint = match kind {
        Kind::Artifacts => {
            let sha = head_sha.context("Missing artifact revision")?;
            ensure!(
                matches!(sha.len(), 40 | 64)
                    && sha.bytes().all(|b| b.is_ascii_hexdigit())
                    && pr.pointer("/head/sha").and_then(Value::as_str) == Some(sha),
                ActivityTargetChanged
            );
            let path = format!(
                "repos/{}/pulls/{number}/artifacts?per_page=5&page={page}&commit_oid={sha}",
                remote.slug()
            );
            let (entries, has_next) = artifacts(root, &remote.host, &path, sha)?;
            ensure!(
                checkout
                    .as_ref()
                    .is_none_or(|c| activity_checkout(root, head, expected_url).as_ref() == Some(c))
                    && detect_forge_remote(root).as_ref() == Some(&remote),
                ActivityTargetChanged
            );
            return Ok(PullRequestActivityPage {
                number,
                head_branch: head.into(),
                kind,
                entries,
                next_page: if has_next { page.checked_add(1) } else { None },
            });
        }
        Kind::Comments => format!("issues/{number}/comments"),
        Kind::Reviews => format!("pulls/{number}/reviews"),
        Kind::Commits => format!("pulls/{number}/commits"),
    };
    let limit = if remote.forge == ForgeKind::Github {
        "per_page"
    } else {
        "limit"
    };
    let response = read(
        root,
        &remote,
        &format!("{endpoint}?page={page}&{limit}={PAGE_SIZE}"),
    )?;
    ensure!(
        checkout
            .as_ref()
            .is_none_or(|c| activity_checkout(root, head, expected_url).as_ref() == Some(c))
            && detect_forge_remote(root).as_ref() == Some(&remote),
        ActivityTargetChanged
    );
    let rows = response.as_array().context("Expected an activity list")?;
    Ok(PullRequestActivityPage {
        number,
        head_branch: head.into(),
        kind,
        entries: rows
            .iter()
            .take(PAGE_SIZE)
            .map(|row| entry(kind, row))
            .collect::<Result<_>>()?,
        next_page: if rows.len() >= PAGE_SIZE {
            page.checked_add(1)
        } else {
            None
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn activity_ids_and_multibyte_cutoff() {
        let body = "a".repeat(BODY_LIMIT - 1) + "💬";
        let row = entry(Kind::Comments, &json!({"id": u64::MAX, "body": body})).unwrap();
        assert_eq!(row.id, u64::MAX.to_string());
        assert!(row.truncated);
        assert_eq!(row.text.len(), BODY_LIMIT - 1);
        assert!(entry(Kind::Comments, &json!({"body":"no id"})).is_err());
        assert!(entry(Kind::Commits, &json!({"id":1})).is_err());
    }
}
