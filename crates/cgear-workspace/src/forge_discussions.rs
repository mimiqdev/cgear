use super::{ActivityTargetChanged, ForgeKind, activity_checkout, detect_forge_remote, run_gh};
use anyhow::{Context, Result, ensure};
use cgear_contracts::{
    PullRequestActivityEntry, PullRequestDiscussionPage as Page, PullRequestReviewThread,
    ReviewSide,
};
use serde_json::Value;
use std::path::Path;

const THREADS: &str = r#"query Threads($owner:String!, $repo:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$repo) { pullRequest(number:$number) {
    id url headRefName
    reviewThreads(first:100, after:$after) {
      pageInfo { hasNextPage endCursor }
      nodes { id path line diffSide isResolved isOutdated
        comments(first:10) {
          pageInfo { hasNextPage endCursor }
          nodes { id body createdAt isMinimized author { login } }
        }
      }
    }
  } }
}"#;
const REPLIES: &str = r#"query Replies($owner:String!, $repo:String!, $number:Int!, $thread:ID!, $after:String) {
  repository(owner:$owner, name:$repo) { pullRequest(number:$number) { id url headRefName } }
  node(id:$thread) { ... on PullRequestReviewThread {
    id pullRequest { id }
    comments(first:100, after:$after) {
      pageInfo { hasNextPage endCursor }
      nodes { id body createdAt isMinimized author { login } }
    }
  } }
}"#;

fn text(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("Missing review field")
}

fn cursor(connection: &Value) -> Result<Option<String>> {
    let page = &connection["pageInfo"];
    match page["hasNextPage"].as_bool() {
        Some(true) => Ok(Some(text(&page["endCursor"])?.to_owned())),
        Some(false) => Ok(None),
        None => anyhow::bail!("Missing review pagination"),
    }
}

fn comments(connection: &Value) -> Result<Vec<PullRequestActivityEntry>> {
    connection["nodes"]
        .as_array()
        .context("Missing review comments")?
        .iter()
        .filter(|item| item["isMinimized"] == false)
        .map(|item| {
            let body = item["body"].as_str().unwrap_or_default();
            let end = body.floor_char_boundary(8192.min(body.len()));
            Ok(PullRequestActivityEntry {
                artifact: None,
                id: text(&item["id"])?.to_owned(),
                author: item["author"]["login"]
                    .as_str()
                    .unwrap_or("Unknown")
                    .to_owned(),
                text: body[..end].to_owned(),
                truncated: end < body.len(),
                occurred_at: item["createdAt"].as_str().map(str::to_owned),
                review_state: None,
            })
        })
        .collect()
}

fn decode(response: &Value, url: &str, branch: &str, thread: Option<&str>) -> Result<Page> {
    ensure!(response["errors"].is_null(), "Incomplete review response");
    let data = &response["data"];
    let pr = &data["repository"]["pullRequest"];
    ensure!(
        pr["url"] == url && pr["headRefName"] == branch,
        ActivityTargetChanged
    );
    let pr_id = text(&pr["id"])?;
    if let Some(id) = thread {
        let node = &data["node"];
        ensure!(
            node["id"] == id && node["pullRequest"]["id"] == pr_id,
            ActivityTargetChanged
        );
        return Ok(Page::Replies {
            review_thread_id: id.to_owned(),
            comments: comments(&node["comments"])?,
            next_cursor: cursor(&node["comments"])?,
        });
    }
    let list = &pr["reviewThreads"];
    let mut threads = vec![];
    for row in list["nodes"].as_array().context("Missing review threads")? {
        let comments = comments(&row["comments"])?;
        let next_comments_cursor = cursor(&row["comments"])?;
        if comments.is_empty() && next_comments_cursor.is_none() {
            continue;
        }
        let is_outdated = row["isOutdated"]
            .as_bool()
            .context("Missing review status")?;
        threads.push(PullRequestReviewThread {
            id: text(&row["id"])?.to_owned(),
            path: text(&row["path"])?.to_owned(),
            line: row["line"].as_u64().filter(|n| *n > 0 && !is_outdated),
            side: match text(&row["diffSide"])? {
                "LEFT" => ReviewSide::Left,
                "RIGHT" => ReviewSide::Right,
                _ => anyhow::bail!("Invalid review side"),
            },
            is_resolved: row["isResolved"]
                .as_bool()
                .context("Missing review resolution")?,
            is_outdated,
            comments,
            next_comments_cursor,
        });
    }
    Ok(Page::Threads {
        threads,
        next_cursor: cursor(list)?,
    })
}

pub fn fetch_pull_request_discussions(
    root: &Path,
    number: u64,
    url: &str,
    branch: &str,
    thread: Option<&str>,
    after: Option<&str>,
    require_checkout: bool,
) -> Result<Page> {
    let remote = detect_forge_remote(root).context("No supported remote")?;
    ensure!(
        remote.forge == ForgeKind::Github,
        "Review threads require GitHub"
    );
    let checkout = if require_checkout {
        Some(activity_checkout(root, branch, url).ok_or(ActivityTargetChanged)?)
    } else {
        None
    };
    let query = if thread.is_some() { REPLIES } else { THREADS };
    let mut args = vec![
        "api".into(),
        "--hostname".into(),
        remote.host.clone(),
        "graphql".into(),
        "-f".into(),
        format!("query={query}"),
        "-f".into(),
        format!("owner={}", remote.owner),
        "-f".into(),
        format!("repo={}", remote.repo),
        "-F".into(),
        format!("number={number}"),
    ];
    for (name, value) in [("thread", thread), ("after", after)] {
        if let Some(value) = value {
            args.extend(["-f".into(), format!("{name}={value}")]);
        }
    }
    let (ok, stdout, _) = run_gh(root, &args.iter().map(String::as_str).collect::<Vec<_>>())?;
    ensure!(ok, "Unable to load GitHub review threads");
    ensure!(
        checkout
            .as_ref()
            .is_none_or(|c| activity_checkout(root, branch, url).as_ref() == Some(c))
            && detect_forge_remote(root).as_ref() == Some(&remote),
        ActivityTargetChanged
    );
    let page = decode(&serde_json::from_str(&stdout)?, url, branch, thread)?;
    let next = match &page {
        Page::Threads { next_cursor, .. } | Page::Replies { next_cursor, .. } => next_cursor,
    };
    ensure!(
        after.is_none() || next.as_deref() != after,
        "Repeated review cursor"
    );
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn replies_require_both_thread_and_pr_ownership() {
        let mut data = json!({"data":{
            "repository":{"pullRequest":{"id":"pr","url":"url","headRefName":"feature"}},
            "node":{"id":"t","pullRequest":{"id":"other"},"comments":{
                "pageInfo":{"hasNextPage":false},
                "nodes":[{"id":"private","body":"hidden","isMinimized":true},
                    {"id":"ok","body":"a".repeat(8191)+"💬","isMinimized":false}]
            }}
        }});
        let read = |data: &Value, id: &str| decode(data, "url", "feature", Some(id));
        assert!(read(&data, "t").unwrap_err().is::<ActivityTargetChanged>());
        data["data"]["node"]["pullRequest"]["id"] = json!("pr");
        assert!(
            read(&data, "wrong")
                .unwrap_err()
                .is::<ActivityTargetChanged>()
        );
        assert!(
            decode(&data, "url", "new", Some("t"))
                .unwrap_err()
                .is::<ActivityTargetChanged>()
        );
        let Page::Replies { comments, .. } = read(&data, "t").unwrap() else {
            panic!()
        };
        assert_eq!(comments.len(), 1);
        assert_eq!(comments[0].id, "ok");
        assert_eq!(comments[0].text.len(), 8191);
        assert!(comments[0].truncated);
        data["errors"] = json!([{"message":"partial failure"}]);
        assert!(read(&data, "t").is_err());
    }

    #[test]
    fn outdated_threads_keep_paths_and_lose_line_anchors() {
        let mut data = json!({"data":{"repository":{"pullRequest":{
            "id":"p","url":"url","headRefName":"feature","reviewThreads":{
                "pageInfo":{"hasNextPage":true,"endCursor":"next"},
                "nodes":[{"id":"t","path":"src/lib.rs","line":22,"isOutdated":true,
                    "isResolved":true,"diffSide":"LEFT","comments":{
                        "pageInfo":{"hasNextPage":true,"endCursor":"more"},
                        "nodes":[{"id":"c","body":"note","isMinimized":false}]
                    }}]
            }
        }}}});
        let Page::Threads {
            threads,
            next_cursor,
        } = decode(&data, "url", "feature", None).unwrap()
        else {
            panic!()
        };
        assert_eq!(next_cursor.as_deref(), Some("next"));
        assert_eq!(threads[0].line, None);
        assert_eq!(threads[0].path, "src/lib.rs");
        assert_eq!(threads[0].side, ReviewSide::Left);
        assert_eq!(threads[0].next_comments_cursor.as_deref(), Some("more"));
        data["data"]["repository"]["pullRequest"]["reviewThreads"]["pageInfo"]["endCursor"] =
            Value::Null;
        assert!(decode(&data, "url", "feature", None).is_err());
    }
}
