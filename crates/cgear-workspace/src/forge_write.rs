//! Pull request listing and write operations for GitHub (`gh` CLI) and Forgejo (REST API).
//!
//! Mirrors upstream T3 Code (`apps/server/src/mcp/toolkits/pullRequests/tools.ts` &
//! `handlers.ts` at commit `739704f1`) for `pull_request_list`, `pull_request_update`,
//! `pull_request_respond`, `pull_request_review`, and `pull_request_merge`.

use std::path::Path;

use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    ForgeKind, ForgeRemote, forgejo_token, parse_github_pr_json, parse_pr_mergeable_state,
    pr_head_sha, require_forge_remote, run_curl_json, run_gh, run_gh_with_stdin,
    PullRequestMergeableState, PullRequestWatchRead,
};
use cgear_contracts::{PullRequestInfo, PullRequestState};

pub const DEFAULT_CI_LOG_TAIL_LINES: usize = 200;
pub const MIN_CI_LOG_TAIL_LINES: usize = 1;
pub const MAX_CI_LOG_TAIL_LINES: usize = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PullRequestListState {
    #[default]
    Open,
    Closed,
    Merged,
    All,
}

impl PullRequestListState {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Ok(Self::Open),
            "closed" => Ok(Self::Closed),
            "merged" => Ok(Self::Merged),
            "all" => Ok(Self::All),
            other => bail!("Invalid PR list state `{other}`. Expected open, closed, merged, or all."),
        }
    }

    pub const fn as_gh_arg(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
            Self::Merged => "merged",
            Self::All => "all",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PullRequestInvolvement {
    #[default]
    All,
    Reviewing,
    Authored,
}

impl PullRequestInvolvement {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "all" => Ok(Self::All),
            "reviewing" => Ok(Self::Reviewing),
            "authored" => Ok(Self::Authored),
            other => bail!(
                "Invalid PR involvement filter `{other}`. Expected all, reviewing, or authored."
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestListEntry {
    pub number: u64,
    pub title: String,
    pub state: String,
    pub is_draft: bool,
    pub url: String,
    pub head_branch: String,
    pub base_branch: String,
    pub author: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PullRequestUpdateState {
    Open,
    Closed,
}

impl PullRequestUpdateState {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Ok(Self::Open),
            "closed" => Ok(Self::Closed),
            other => bail!("Invalid PR state `{other}`. Expected open or closed."),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct UpdatePullRequestInput {
    pub title: Option<String>,
    pub body: Option<String>,
    pub ready: Option<bool>,
    pub state: Option<PullRequestUpdateState>,
    pub add_labels: Vec<String>,
    pub remove_labels: Vec<String>,
    pub request_reviewers: Vec<String>,
}

impl UpdatePullRequestInput {
    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.body.is_none()
            && self.ready.is_none()
            && self.state.is_none()
            && self.add_labels.is_empty()
            && self.remove_labels.is_empty()
            && self.request_reviewers.is_empty()
    }
}

#[derive(Debug, Clone, Default)]
pub struct RespondPullRequestInput {
    pub review_thread_id: Option<String>,
    pub body: Option<String>,
    pub resolved: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondPullRequestResult {
    pub replied: bool,
    pub resolved: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PullRequestReviewVerdict {
    Approve,
    RequestChanges,
    Comment,
}

impl PullRequestReviewVerdict {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "approve" => Ok(Self::Approve),
            "request-changes" | "request_changes" | "requestchanges" => Ok(Self::RequestChanges),
            "comment" => Ok(Self::Comment),
            other => bail!(
                "Invalid review verdict `{other}`. Expected approve, request-changes, or comment."
            ),
        }
    }

    pub const fn as_gh_event(self) -> &'static str {
        match self {
            Self::Approve => "APPROVE",
            Self::RequestChanges => "REQUEST_CHANGES",
            Self::Comment => "COMMENT",
        }
    }

    pub const fn as_forgejo_event(self) -> &'static str {
        match self {
            Self::Approve => "APPROVED",
            Self::RequestChanges => "REQUEST_CHANGES",
            Self::Comment => "COMMENT",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReviewCommentSide {
    #[default]
    New,
    Old,
}

impl ReviewCommentSide {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "new" | "right" => Ok(Self::New),
            "old" | "left" => Ok(Self::Old),
            other => bail!("Invalid review comment side `{other}`. Expected new or old."),
        }
    }

    pub const fn as_gh_side(self) -> &'static str {
        match self {
            Self::New => "RIGHT",
            Self::Old => "LEFT",
        }
    }
}

#[derive(Debug, Clone)]
pub struct InlineReviewComment {
    pub path: String,
    pub line: u64,
    pub start_line: Option<u64>,
    pub side: ReviewCommentSide,
    pub body: String,
}

#[derive(Debug, Clone)]
pub struct ReviewPullRequestInput {
    pub verdict: PullRequestReviewVerdict,
    pub expected_head_sha: Option<String>,
    pub body: Option<String>,
    pub comments: Vec<InlineReviewComment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PullRequestMergeMethod {
    #[default]
    Merge,
    Squash,
    Rebase,
}

impl PullRequestMergeMethod {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "merge" => Ok(Self::Merge),
            "squash" => Ok(Self::Squash),
            "rebase" => Ok(Self::Rebase),
            other => bail!("Invalid merge method `{other}`. Expected merge, squash, or rebase."),
        }
    }

    pub const fn as_gh_flag(self) -> &'static str {
        match self {
            Self::Merge => "--merge",
            Self::Squash => "--squash",
            Self::Rebase => "--rebase",
        }
    }

    pub const fn as_forgejo_do(self) -> &'static str {
        match self {
            Self::Merge => "merge",
            Self::Squash => "squash",
            Self::Rebase => "rebase",
        }
    }
}

#[derive(Debug, Clone)]
pub struct MergePullRequestInput {
    pub expected_head_sha: Option<String>,
    pub method: PullRequestMergeMethod,
    pub auto: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePullRequestResult {
    pub state: Option<String>,
    pub auto_merge_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing)]
    pub updated_info: Option<PullRequestInfo>,
}

/// Matches upstream T3 `isHeadSha`: hex prefixes of length >= 7 match case-insensitively.
pub fn is_head_sha(head: &str, expected: &str) -> bool {
    let wanted = expected.trim().to_ascii_lowercase();
    if wanted.len() >= 7 && wanted.bytes().all(|b| b.is_ascii_hexdigit()) {
        head.to_ascii_lowercase().starts_with(&wanted)
    } else {
        head == expected.trim()
    }
}

fn verify_expected_head_sha(
    root: &Path,
    remote: &ForgeRemote,
    number: u64,
    expected: &str,
) -> Result<String> {
    let read = fetch_pr_by_number_for_write(root, remote, number)?;
    let actual = read.info.head_sha.as_deref();
    if let Some(head) = actual
        && is_head_sha(head, expected)
    {
        return Ok(head.to_owned());
    }
    bail!(
        "The head is now {}, not {}. Review the new commits first.",
        actual.unwrap_or("unknown"),
        expected.trim()
    );
}

fn fetch_pr_by_number_for_write(
    root: &Path,
    remote: &ForgeRemote,
    number: u64,
) -> Result<PullRequestWatchRead> {
    match remote.forge {
        ForgeKind::Github => {
            let num_str = number.to_string();
            let repo_arg = gh_repo_arg(remote);
            let (ok, stdout, stderr) = run_gh(
                root,
                &[
                    "pr",
                    "view",
                    &num_str,
                    "--repo",
                    &repo_arg,
                    "--json",
                    "number,title,url,state,isDraft,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner,baseRefName,reviewDecision,statusCheckRollup,updatedAt,body,author,additions,deletions,changedFiles,mergeable,mergeCommit,mergedBy",
                ],
            )?;
            if !ok {
                bail!("gh pr view #{number} failed: {}", stderr.trim());
            }
            let value: Value = serde_json::from_str(&stdout)
                .context("invalid JSON from gh pr view")?;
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
            let info = super::parse_forgejo_pr_detail(remote, &pr)?;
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

fn check_graphql_errors(response: &Value, context_msg: &str) -> Result<()> {
    if let Some(errors) = response.get("errors").and_then(Value::as_array)
        && !errors.is_empty()
    {
        let messages: Vec<&str> = errors
            .iter()
            .filter_map(|e| e.get("message").and_then(Value::as_str))
            .collect();
        if messages.is_empty() {
            bail!("{context_msg}: GraphQL returned errors");
        }
        bail!("{context_msg}: {}", messages.join("; "));
    }
    Ok(())
}

fn gh_api_hostname_args(remote: &ForgeRemote) -> Vec<String> {
    if remote.host == "github.com" {
        Vec::new()
    } else {
        vec!["--hostname".to_owned(), remote.host.clone()]
    }
}

fn gh_repo_arg(remote: &ForgeRemote) -> String {
    format!("{}/{}", remote.host, remote.slug())
}

/// Lists pull requests in the workspace's repository.
pub fn list_pull_requests(
    workspace_root: impl AsRef<Path>,
    state: PullRequestListState,
    involvement: PullRequestInvolvement,
    query: Option<&str>,
    limit: usize,
) -> Result<Vec<PullRequestListEntry>> {
    let root = workspace_root.as_ref();
    let remote = require_forge_remote(root)?;
    let limit = limit.clamp(1, 100);
    let query = query.map(str::trim).filter(|s| !s.is_empty());

    match remote.forge {
        ForgeKind::Github => {
            let limit_str = limit.to_string();
            let mut args = vec![
                "pr".to_owned(),
                "list".to_owned(),
                "--state".to_owned(),
                state.as_gh_arg().to_owned(),
                "--limit".to_owned(),
                limit_str,
                "--json".to_owned(),
                "number,title,state,isDraft,url,headRefName,baseRefName,author,updatedAt".to_owned(),
            ];
            let mut search_parts: Vec<String> = Vec::new();
            match involvement {
                PullRequestInvolvement::All => {}
                PullRequestInvolvement::Authored => {
                    args.push("--author".to_owned());
                    args.push("@me".to_owned());
                }
                PullRequestInvolvement::Reviewing => {
                    search_parts.push("review-requested:@me".to_owned());
                }
            }
            if let Some(q) = query {
                search_parts.push(q.to_owned());
            }
            if !search_parts.is_empty() {
                args.push("--search".to_owned());
                args.push(search_parts.join(" "));
            }
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let (ok, stdout, stderr) = run_gh(root, &arg_refs)?;
            if !ok {
                bail!("gh pr list failed: {}", stderr.trim());
            }
            let rows: Vec<Value> = serde_json::from_str(&stdout)
                .context("invalid JSON from gh pr list")?;
            let mut entries = Vec::with_capacity(rows.len());
            for row in rows {
                let number = row.get("number").and_then(Value::as_u64).unwrap_or(0);
                if number == 0 {
                    continue;
                }
                let raw_state = row
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("OPEN")
                    .to_ascii_lowercase();
                let state_str = match raw_state.as_str() {
                    "merged" => "merged",
                    "closed" => "closed",
                    _ => "open",
                }
                .to_owned();
                entries.push(PullRequestListEntry {
                    number,
                    title: row
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    state: state_str,
                    is_draft: row.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
                    url: row
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    head_branch: row
                        .get("headRefName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    base_branch: row
                        .get("baseRefName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    author: row
                        .pointer("/author/login")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    updated_at: row
                        .get("updatedAt")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                });
            }
            Ok(entries)
        }
        ForgeKind::Forgejo => {
            let api_state = match state {
                PullRequestListState::Open => "open",
                PullRequestListState::Closed | PullRequestListState::Merged => "closed",
                PullRequestListState::All => "all",
            };
            let token = forgejo_token();
            let viewer_login = match involvement {
                PullRequestInvolvement::All => None,
                PullRequestInvolvement::Authored | PullRequestInvolvement::Reviewing => {
                    let user_url = format!("{}/user", remote.api_base());
                    run_curl_json("GET", &user_url, token.as_deref(), None)
                        .ok()
                        .and_then(|u| {
                            u.get("login")
                                .and_then(Value::as_str)
                                .map(|s| s.to_ascii_lowercase())
                        })
                }
            };
            let fetch_limit = limit.max(50).min(100);
            let url = format!(
                "{}/repos/{}/{}/pulls?state={api_state}&limit={fetch_limit}",
                remote.api_base(),
                remote.owner,
                remote.repo
            );
            let pulls = run_curl_json("GET", &url, token.as_deref(), None)?;
            let rows = pulls
                .as_array()
                .context("expected JSON array from Forgejo pulls list")?;
            let needle = query.map(|q| q.to_ascii_lowercase());
            let mut entries = Vec::new();
            for pr in rows {
                let merged = pr.get("merged").and_then(Value::as_bool).unwrap_or(false);
                let raw_state = pr.get("state").and_then(Value::as_str).unwrap_or("open");
                let norm_state = if merged {
                    "merged"
                } else if raw_state.eq_ignore_ascii_case("closed") {
                    "closed"
                } else {
                    "open"
                };
                if state == PullRequestListState::Merged && norm_state != "merged" {
                    continue;
                }
                if state == PullRequestListState::Closed && norm_state != "closed" {
                    continue;
                }
                let author = pr
                    .pointer("/user/login")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                if let Some(ref me) = viewer_login {
                    match involvement {
                        PullRequestInvolvement::All => {}
                        PullRequestInvolvement::Authored => {
                            if author
                                .as_deref()
                                .is_none_or(|a| !a.eq_ignore_ascii_case(me))
                            {
                                continue;
                            }
                        }
                        PullRequestInvolvement::Reviewing => {
                            let is_reviewer = pr
                                .get("requested_reviewers")
                                .and_then(Value::as_array)
                                .is_some_and(|revs| {
                                    revs.iter().any(|r| {
                                        r.get("login")
                                            .and_then(Value::as_str)
                                            .is_some_and(|login| login.eq_ignore_ascii_case(me))
                                    })
                                });
                            if !is_reviewer {
                                continue;
                            }
                        }
                    }
                }
                let title = pr
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let head_branch = pr
                    .pointer("/head/ref")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if let Some(ref q) = needle {
                    let hay_title = title.to_ascii_lowercase();
                    let hay_head = head_branch.to_ascii_lowercase();
                    let hay_author = author
                        .as_deref()
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if !hay_title.contains(q) && !hay_head.contains(q) && !hay_author.contains(q) {
                        continue;
                    }
                }
                let number = pr.get("number").and_then(Value::as_u64).unwrap_or(0);
                if number == 0 {
                    continue;
                }
                let is_draft = pr.get("draft").and_then(Value::as_bool).unwrap_or(false)
                    || title.starts_with("WIP:");
                entries.push(PullRequestListEntry {
                    number,
                    title,
                    state: norm_state.to_owned(),
                    is_draft,
                    url: pr
                        .get("html_url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    head_branch,
                    base_branch: pr
                        .pointer("/base/ref")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    author,
                    updated_at: pr
                        .get("updated_at")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                });
                if entries.len() >= limit {
                    break;
                }
            }
            Ok(entries)
        }
    }
}

/// Updates a pull request's title, body, labels, reviewers, draft/ready flag, or open/closed state.
pub fn update_pull_request(
    workspace_root: impl AsRef<Path>,
    number: u64,
    input: &UpdatePullRequestInput,
) -> Result<Option<PullRequestInfo>> {
    ensure!(number > 0, "Invalid PR number");
    ensure!(
        !input.is_empty(),
        "Pass title, body, ready, state, addLabels, removeLabels, or requestReviewers."
    );
    let root = workspace_root.as_ref();
    let remote = require_forge_remote(root)?;

    match remote.forge {
        ForgeKind::Github => {
            let num_str = number.to_string();
            let has_edit = input.title.is_some()
                || input.body.is_some()
                || !input.add_labels.is_empty()
                || !input.remove_labels.is_empty()
                || !input.request_reviewers.is_empty();
            if has_edit {
                let mut args = vec!["pr".to_owned(), "edit".to_owned(), num_str.clone()];
                if let Some(ref title) = input.title {
                    args.push("--title".to_owned());
                    args.push(title.clone());
                }
                if let Some(ref body) = input.body {
                    args.push("--body".to_owned());
                    args.push(body.clone());
                }
                for label in &input.add_labels {
                    args.push("--add-label".to_owned());
                    args.push(label.clone());
                }
                for label in &input.remove_labels {
                    args.push("--remove-label".to_owned());
                    args.push(label.clone());
                }
                for reviewer in &input.request_reviewers {
                    args.push("--add-reviewer".to_owned());
                    args.push(reviewer.clone());
                }
                let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let (ok, _, stderr) = run_gh(root, &arg_refs)?;
                if !ok {
                    bail!("gh pr edit #{number} failed: {}", stderr.trim());
                }
            }
            if let Some(ready) = input.ready {
                let args: Vec<&str> = if ready {
                    vec!["pr", "ready", &num_str]
                } else {
                    vec!["pr", "ready", &num_str, "--undo"]
                };
                let (ok, _, stderr) = run_gh(root, &args)?;
                if !ok {
                    bail!("gh pr ready #{number} failed: {}", stderr.trim());
                }
            }
            if let Some(state) = input.state {
                let subcmd = match state {
                    PullRequestUpdateState::Closed => "close",
                    PullRequestUpdateState::Open => "reopen",
                };
                let (ok, _, stderr) = run_gh(root, &["pr", subcmd, &num_str])?;
                if !ok {
                    bail!("gh pr {subcmd} #{number} failed: {}", stderr.trim());
                }
            }
            Ok(fetch_pr_by_number_for_write(root, &remote, number)
                .ok()
                .map(|r| r.info))
        }
        ForgeKind::Forgejo => {
            let token = forgejo_token();
            let base = remote.api_base();
            let pr_url = format!("{base}/repos/{}/{}/pulls/{number}", remote.owner, remote.repo);
            let mut patch = serde_json::Map::new();
            if let Some(ref title) = input.title {
                patch.insert("title".to_owned(), json!(title));
            }
            if let Some(ref body) = input.body {
                patch.insert("body".to_owned(), json!(body));
            }
            if let Some(state) = input.state {
                patch.insert("state".to_owned(), json!(state.as_str()));
            }
            if let Some(ready) = input.ready {
                // Forgejo tracks draft status via `WIP:` title prefix on older/standard instances.
                let current_title = match input.title.clone() {
                    Some(t) => t,
                    None => run_curl_json("GET", &pr_url, token.as_deref(), None)
                        .ok()
                        .and_then(|v| v.get("title").and_then(Value::as_str).map(str::to_owned))
                        .unwrap_or_default(),
                };
                if !current_title.is_empty() {
                    let stripped = current_title
                        .strip_prefix("WIP: ")
                        .or_else(|| current_title.strip_prefix("WIP:"))
                        .unwrap_or(&current_title)
                        .trim_start();
                    let next_title = if ready {
                        stripped.to_owned()
                    } else if current_title.starts_with("WIP:") {
                        current_title
                    } else {
                        format!("WIP: {stripped}")
                    };
                    patch.insert("title".to_owned(), json!(next_title));
                }
            }
            if !patch.is_empty() {
                run_curl_json("PATCH", &pr_url, token.as_deref(), Some(&Value::Object(patch)))?;
            }
            if !input.add_labels.is_empty() || !input.remove_labels.is_empty() {
                let labels_url = format!("{base}/repos/{}/{}/labels", remote.owner, remote.repo);
                let repo_labels = run_curl_json("GET", &labels_url, token.as_deref(), None)?;
                let find_id = |name: &str| -> Option<u64> {
                    repo_labels.as_array()?.iter().find_map(|item| {
                        let label_name = item.get("name").and_then(Value::as_str)?;
                        if label_name.eq_ignore_ascii_case(name) {
                            item.get("id").and_then(Value::as_u64)
                        } else {
                            None
                        }
                    })
                };
                if !input.add_labels.is_empty() {
                    let mut ids = Vec::new();
                    for name in &input.add_labels {
                        let id = find_id(name)
                            .ok_or_else(|| anyhow!("Label `{name}` not found in repository."))?;
                        ids.push(id);
                    }
                    let issue_labels_url = format!(
                        "{base}/repos/{}/{}/issues/{number}/labels",
                        remote.owner, remote.repo
                    );
                    run_curl_json("POST", &issue_labels_url, token.as_deref(), Some(&json!({ "labels": ids })))?;
                }
                for name in &input.remove_labels {
                    if let Some(id) = find_id(name) {
                        let delete_url = format!(
                            "{base}/repos/{}/{}/issues/{number}/labels/{id}",
                            remote.owner, remote.repo
                        );
                        run_curl_json("DELETE", &delete_url, token.as_deref(), None)?;
                    }
                }
            }
            if !input.request_reviewers.is_empty() {
                let rev_url = format!(
                    "{base}/repos/{}/{}/pulls/{number}/requested_reviewers",
                    remote.owner, remote.repo
                );
                run_curl_json(
                    "POST",
                    &rev_url,
                    token.as_deref(),
                    Some(&json!({ "reviewers": input.request_reviewers })),
                )?;
            }
            Ok(fetch_pr_by_number_for_write(root, &remote, number)
                .ok()
                .map(|r| r.info))
        }
    }
}

/// Posts a top-level comment on a PR, replies to a review thread, and/or resolves/reopens a thread.
pub fn respond_pull_request(
    workspace_root: impl AsRef<Path>,
    number: u64,
    input: &RespondPullRequestInput,
) -> Result<RespondPullRequestResult> {
    ensure!(number > 0, "Invalid PR number");
    let body = input
        .body
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let thread_id = input
        .review_thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if body.is_none() && (thread_id.is_none() || input.resolved.is_none()) {
        bail!("Pass body, or reviewThreadId with resolved.");
    }
    if thread_id.is_none() && input.resolved.is_some() {
        bail!("resolved needs reviewThreadId.");
    }

    let root = workspace_root.as_ref();
    let remote = require_forge_remote(root)?;

    match remote.forge {
        ForgeKind::Github => {
            if let Some(tid) = thread_id {
                let host_args = gh_api_hostname_args(&remote);
                if let Some(comment_body) = body {
                    let query = r#"mutation AddReviewThreadReply($threadId:ID!, $body:String!) {
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId, body:$body}) {
    comment { id }
  }
}"#;
                    let mut args = vec!["api".to_owned()];
                    args.extend(host_args.clone());
                    args.extend([
                        "graphql".to_owned(),
                        "-f".to_owned(),
                        format!("query={query}"),
                        "-f".to_owned(),
                        format!("threadId={tid}"),
                        "-f".to_owned(),
                        format!("body={comment_body}"),
                    ]);
                    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                    let (ok, stdout, stderr) = run_gh(root, &arg_refs)?;
                    if !ok {
                        bail!("GitHub review thread reply failed: {}", stderr.trim());
                    }
                    let parsed: Value = serde_json::from_str(&stdout)
                        .context("invalid JSON from GitHub thread reply mutation")?;
                    check_graphql_errors(&parsed, "GitHub review thread reply failed")?;
                }
                if let Some(resolved) = input.resolved {
                    let query = if resolved {
                        r#"mutation ResolveReviewThread($threadId:ID!) {
  resolveReviewThread(input:{threadId:$threadId}) {
    thread { isResolved }
  }
}"#
                    } else {
                        r#"mutation UnresolveReviewThread($threadId:ID!) {
  unresolveReviewThread(input:{threadId:$threadId}) {
    thread { isResolved }
  }
}"#
                    };
                    let mut args = vec!["api".to_owned()];
                    args.extend(host_args);
                    args.extend([
                        "graphql".to_owned(),
                        "-f".to_owned(),
                        format!("query={query}"),
                        "-f".to_owned(),
                        format!("threadId={tid}"),
                    ]);
                    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                    let (ok, stdout, stderr) = run_gh(root, &arg_refs)?;
                    let resolve_err = if !ok {
                        Some(stderr.trim().to_owned())
                    } else {
                        match serde_json::from_str::<Value>(&stdout) {
                            Ok(parsed) => check_graphql_errors(&parsed, "GraphQL error")
                                .err()
                                .map(|e| e.to_string()),
                            Err(e) => Some(e.to_string()),
                        }
                    };
                    if let Some(err) = resolve_err {
                        if body.is_some() {
                            bail!(
                                "The reply was posted, but setting resolved failed: {err} Retry without body."
                            );
                        }
                        bail!("Setting review thread resolution failed: {err}");
                    }
                }
            } else if let Some(comment_body) = body {
                let num_str = number.to_string();
                let (ok, _, stderr) =
                    run_gh(root, &["pr", "comment", &num_str, "--body", comment_body])?;
                if !ok {
                    bail!("gh pr comment #{number} failed: {}", stderr.trim());
                }
            }
            Ok(RespondPullRequestResult {
                replied: body.is_some(),
                resolved: input.resolved,
            })
        }
        ForgeKind::Forgejo => {
            if thread_id.is_some() {
                bail!("Review thread replies and resolution require GitHub.");
            }
            if let Some(comment_body) = body {
                let token = forgejo_token();
                let url = format!(
                    "{}/repos/{}/{}/issues/{number}/comments",
                    remote.api_base(),
                    remote.owner,
                    remote.repo
                );
                run_curl_json(
                    "POST",
                    &url,
                    token.as_deref(),
                    Some(&json!({ "body": comment_body })),
                )?;
            }
            Ok(RespondPullRequestResult {
                replied: body.is_some(),
                resolved: None,
            })
        }
    }
}

/// Submits a review on a pull request, verifying `expected_head_sha` before posting when supplied.
pub fn review_pull_request(
    workspace_root: impl AsRef<Path>,
    number: u64,
    input: &ReviewPullRequestInput,
) -> Result<()> {
    ensure!(number > 0, "Invalid PR number");
    if input.verdict == PullRequestReviewVerdict::Approve && input.expected_head_sha.is_none() {
        bail!(
            "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed."
        );
    }
    let root = workspace_root.as_ref();
    let remote = require_forge_remote(root)?;

    let verified_head = match input.expected_head_sha.as_deref() {
        Some(expected) => Some(verify_expected_head_sha(root, &remote, number, expected)?),
        None => None,
    };

    match remote.forge {
        ForgeKind::Github => {
            if input.comments.is_empty() {
                let num_str = number.to_string();
                let mut args = vec!["pr".to_owned(), "review".to_owned(), num_str];
                match input.verdict {
                    PullRequestReviewVerdict::Approve => args.push("--approve".to_owned()),
                    PullRequestReviewVerdict::RequestChanges => {
                        args.push("--request-changes".to_owned())
                    }
                    PullRequestReviewVerdict::Comment => args.push("--comment".to_owned()),
                }
                if let Some(ref body) = input.body {
                    args.push("--body".to_owned());
                    args.push(body.clone());
                } else if input.verdict != PullRequestReviewVerdict::Approve {
                    args.push("--body".to_owned());
                    args.push(String::new());
                }
                let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let (ok, _, stderr) = run_gh(root, &arg_refs)?;
                if !ok {
                    bail!("gh pr review #{number} failed: {}", stderr.trim());
                }
            } else {
                let commit_id = verified_head.or_else(|| {
                    fetch_pr_by_number_for_write(root, &remote, number)
                        .ok()
                        .and_then(|r| r.info.head_sha)
                });
                let comments_json: Vec<Value> = input
                    .comments
                    .iter()
                    .map(|c| {
                        let mut obj = serde_json::Map::new();
                        obj.insert("path".to_owned(), json!(c.path));
                        obj.insert("line".to_owned(), json!(c.line));
                        obj.insert("side".to_owned(), json!(c.side.as_gh_side()));
                        obj.insert("body".to_owned(), json!(c.body));
                        if let Some(start) = c.start_line {
                            obj.insert("start_line".to_owned(), json!(start));
                            obj.insert("start_side".to_owned(), json!(c.side.as_gh_side()));
                        }
                        Value::Object(obj)
                    })
                    .collect();
                let mut payload = serde_json::Map::new();
                payload.insert("event".to_owned(), json!(input.verdict.as_gh_event()));
                payload.insert(
                    "body".to_owned(),
                    json!(input.body.as_deref().unwrap_or("")),
                );
                if let Some(sha) = commit_id.as_deref().filter(|s| !s.is_empty()) {
                    payload.insert("commit_id".to_owned(), json!(sha));
                }
                payload.insert("comments".to_owned(), Value::Array(comments_json));
                let payload_text = Value::Object(payload).to_string();

                let path = format!("repos/{}/{}/pulls/{number}/reviews", remote.owner, remote.repo);
                let mut args = vec!["api".to_owned()];
                args.extend(gh_api_hostname_args(&remote));
                args.extend([
                    path,
                    "-X".to_owned(),
                    "POST".to_owned(),
                    "--input".to_owned(),
                    "-".to_owned(),
                ]);
                let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let (ok, _, stderr) =
                    run_gh_with_stdin(root, &arg_refs, payload_text.as_bytes())?;
                if !ok {
                    bail!("GitHub PR review submission failed: {}", stderr.trim());
                }
            }
            Ok(())
        }
        ForgeKind::Forgejo => {
            let token = forgejo_token();
            let comments_json: Vec<Value> = input
                .comments
                .iter()
                .map(|c| {
                    let mut obj = serde_json::Map::new();
                    obj.insert("path".to_owned(), json!(c.path));
                    obj.insert("body".to_owned(), json!(c.body));
                    match c.side {
                        ReviewCommentSide::New => {
                            obj.insert("new_position".to_owned(), json!(c.line));
                        }
                        ReviewCommentSide::Old => {
                            obj.insert("old_position".to_owned(), json!(c.line));
                        }
                    }
                    Value::Object(obj)
                })
                .collect();
            let mut payload = serde_json::Map::new();
            payload.insert("event".to_owned(), json!(input.verdict.as_forgejo_event()));
            payload.insert(
                "body".to_owned(),
                json!(input.body.as_deref().unwrap_or("")),
            );
            if let Some(sha) = verified_head.or_else(|| {
                pr_head_sha(
                    run_curl_json(
                        "GET",
                        &format!(
                            "{}/repos/{}/{}/pulls/{number}",
                            remote.api_base(),
                            remote.owner,
                            remote.repo
                        ),
                        token.as_deref(),
                        None,
                    )
                    .ok()
                    .and_then(|v| v.pointer("/head/sha").cloned())
                    .as_ref(),
                )
            }) {
                payload.insert("commit_id".to_owned(), json!(sha));
            }
            if !comments_json.is_empty() {
                payload.insert("comments".to_owned(), Value::Array(comments_json));
            }
            let url = format!(
                "{}/repos/{}/{}/pulls/{number}/reviews",
                remote.api_base(),
                remote.owner,
                remote.repo
            );
            run_curl_json(
                "POST",
                &url,
                token.as_deref(),
                Some(&Value::Object(payload)),
            )?;
            Ok(())
        }
    }
}

/// Merges (or enables auto-merge on) a pull request after verifying `expected_head_sha`.
pub fn merge_pull_request(
    workspace_root: impl AsRef<Path>,
    number: u64,
    input: &MergePullRequestInput,
) -> Result<MergePullRequestResult> {
    ensure!(number > 0, "Invalid PR number");
    let root = workspace_root.as_ref();
    let remote = require_forge_remote(root)?;

    let verified_head = match input.expected_head_sha.as_deref() {
        Some(expected) => Some(verify_expected_head_sha(root, &remote, number, expected)?),
        None => None,
    };

    match remote.forge {
        ForgeKind::Github => {
            let num_str = number.to_string();
            let repo_arg = gh_repo_arg(&remote);
            let mut args = vec![
                "pr".to_owned(),
                "merge".to_owned(),
                num_str,
                "--repo".to_owned(),
                repo_arg,
                input.method.as_gh_flag().to_owned(),
            ];
            if input.auto {
                args.push("--auto".to_owned());
            }
            if let Some(ref sha) = verified_head {
                args.push("--match-head-commit".to_owned());
                args.push(sha.clone());
            }
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let (ok, _, stderr) = run_gh(root, &arg_refs)?;
            if !ok {
                bail!("gh pr merge #{number} failed: {}", stderr.trim());
            }
        }
        ForgeKind::Forgejo => {
            let token = forgejo_token();
            let mut payload = serde_json::Map::new();
            payload.insert("Do".to_owned(), json!(input.method.as_forgejo_do()));
            if input.auto {
                payload.insert("merge_when_checks_succeed".to_owned(), json!(true));
            }
            if let Some(ref sha) = verified_head {
                payload.insert("head_commit_id".to_owned(), json!(sha));
            }
            let url = format!(
                "{}/repos/{}/{}/pulls/{number}/merge",
                remote.api_base(),
                remote.owner,
                remote.repo
            );
            run_curl_json(
                "POST",
                &url,
                token.as_deref(),
                Some(&Value::Object(payload)),
            )?;
        }
    }

    // Best-effort readback matching upstream T3: never fail after the host accepted the merge.
    match fetch_pr_by_number_for_write(root, &remote, number) {
        Ok(read) => {
            let state_str = match read.info.state {
                PullRequestState::Merged => "merged",
                PullRequestState::Closed => "closed",
                PullRequestState::Open | PullRequestState::Draft => "open",
            };
            Ok(MergePullRequestResult {
                state: Some(state_str.to_owned()),
                auto_merge_enabled: input.auto && state_str == "open",
                note: None,
                updated_info: Some(read.info),
            })
        }
        Err(err) => {
            let action = if input.auto {
                "Auto-merge is on"
            } else {
                "The host accepted the merge"
            };
            let retry = if input.auto { "enable it" } else { "merge" };
            Ok(MergePullRequestResult {
                state: None,
                auto_merge_enabled: input.auto,
                note: Some(format!(
                    "{action}, but reading the PR afterwards failed: {err} Do not {retry} again. pull_request_read shows its state."
                )),
                updated_info: None,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn head_sha_matching_accepts_prefixes_and_rejects_mismatches() {
        let full = "0a1b2c3d4e5f67890123456789abcdef01234567";
        assert!(is_head_sha(full, full));
        assert!(is_head_sha(full, "0A1B2C3D4"));
        assert!(is_head_sha(full, "0a1b2c3"));
        assert!(!is_head_sha(full, "0a1b2c"));
        assert!(!is_head_sha(full, "0a1b2c4"));
    }

    #[test]
    fn enum_parsers_handle_upstream_literals() {
        assert_eq!(PullRequestListState::parse("merged").unwrap(), PullRequestListState::Merged);
        assert_eq!(PullRequestInvolvement::parse("reviewing").unwrap(), PullRequestInvolvement::Reviewing);
        assert_eq!(
            PullRequestReviewVerdict::parse("request-changes").unwrap(),
            PullRequestReviewVerdict::RequestChanges
        );
        assert_eq!(
            PullRequestReviewVerdict::parse("request_changes").unwrap(),
            PullRequestReviewVerdict::RequestChanges
        );
        assert_eq!(
            PullRequestMergeMethod::parse("squash").unwrap(),
            PullRequestMergeMethod::Squash
        );
        assert_eq!(ReviewCommentSide::parse("old").unwrap(), ReviewCommentSide::Old);
        assert_eq!(ReviewCommentSide::parse("new").unwrap(), ReviewCommentSide::New);
    }
}
