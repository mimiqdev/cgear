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

pub fn fetch_pull_request_activity(
    root: &Path,
    number: u64,
    expected_url: &str,
    head: &str,
    kind: Kind,
    page: u32,
) -> Result<PullRequestActivityPage> {
    ensure!(number > 0 && page > 0, "Invalid PR number or page");
    let remote = detect_forge_remote(root).context("No supported forge remote")?;
    let checkout = activity_checkout(root, head, expected_url).ok_or(ActivityTargetChanged)?;
    let pr = read(root, &remote, &format!("pulls/{number}"))?;
    ensure!(
        pr["number"].as_u64() == Some(number)
            && pr.pointer("/head/ref").and_then(Value::as_str) == Some(head)
            && pr["html_url"].as_str() == Some(expected_url),
        ActivityTargetChanged
    );
    let endpoint = match kind {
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
        activity_checkout(root, head, expected_url).as_ref() == Some(&checkout)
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
