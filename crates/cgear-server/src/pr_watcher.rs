//! Pull Request TTL cache, persistent SQLite-backed multi-PR watcher, and state machine.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cgear_contracts::{
    Actor, CiCheckStatus, CommandId, CreationSource, IsoDateTime, OrchestrationCommand,
    PullRequestActivityKind, PullRequestCheck, PullRequestInfo, PullRequestLinkSource,
    PullRequestState, PullRequestWatchUntil, RunId, ThreadId, ThreadPullRequestLink,
    ThreadPullRequestSnapshot, ThreadPullRequestWatch,
};
use cgear_core::Orchestrator;
use cgear_core::projection::ProjectionStore;
use cgear_workspace::forge::{self, PullRequestMergeableState};
use futures_util::stream::{self, StreamExt};
use serde_json::Value;
use tokio::sync::watch;
use tokio::task::JoinHandle;

const SNAPSHOT_CACHE_TTL: Duration = Duration::from_secs(15);
const WATCHER_TICK: Duration = Duration::from_secs(5);
const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(30);
const LISTED_ITEMS: usize = 10;
const SNIPPET_CHARS: usize = 200;

/// Bounds consecutive comment-only wakes to stop bot reply loops; check, conflict, or push news resets it.
pub const PULL_REQUEST_WATCH_WAKE_LIMIT: u32 = 10;

pub const ALREADY_ENDED_NEXT_MERGED: &str =
    "This PR is already merged, so there is nothing to watch. Report that and end your turn.";
pub const ALREADY_ENDED_NEXT_CLOSED: &str =
    "This PR is already closed, so there is nothing to watch. Report that and end your turn.";
pub const CHECKS_ALREADY_PASSED_WATCH_NEXT: &str =
    "Checks already pass on this head, so no wake will come for them. Act on that now; the watch still wakes you on later changes.";

const WATCHING_CLOSING: &str =
    "Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and C-Gear wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrWatchCheckStatus {
    Success,
    Failure,
    Cancelled,
    Pending,
    ActionRequired,
    Skipped,
    Neutral,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrWatchCheck {
    pub name: String,
    pub status: PrWatchCheckStatus,
    pub required: bool,
    pub url: Option<String>,
}

impl PrWatchCheck {
    pub fn from_contract(check: &PullRequestCheck) -> Self {
        let status = match check.status {
            CiCheckStatus::Passing => PrWatchCheckStatus::Success,
            CiCheckStatus::Failing => match check.conclusion.as_deref() {
                Some("cancelled") => PrWatchCheckStatus::Cancelled,
                Some("action_required") => PrWatchCheckStatus::ActionRequired,
                _ => PrWatchCheckStatus::Failure,
            },
            CiCheckStatus::Pending => match check.conclusion.as_deref() {
                Some("action_required") => PrWatchCheckStatus::ActionRequired,
                _ => PrWatchCheckStatus::Pending,
            },
            CiCheckStatus::Neutral => match check.conclusion.as_deref() {
                Some("skipped") => PrWatchCheckStatus::Skipped,
                _ => PrWatchCheckStatus::Neutral,
            },
            CiCheckStatus::None => PrWatchCheckStatus::Neutral,
        };
        Self {
            name: check.name.clone(),
            status,
            required: false,
            url: check.details_url.clone(),
        }
    }

    fn is_failed(&self) -> bool {
        matches!(
            self.status,
            PrWatchCheckStatus::Failure | PrWatchCheckStatus::Cancelled
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrWatchRemark {
    pub id: String,
    pub kind: String,
    pub author_login: Option<String>,
    pub body: String,
    pub created_at: String,
    pub edited_at: Option<String>,
    pub path: Option<String>,
    pub review_state: Option<String>,
    pub url: Option<String>,
}

impl PrWatchRemark {
    fn active_at(&self) -> &str {
        self.edited_at.as_deref().unwrap_or(&self.created_at)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrWatchMergeability {
    Clean,
    Conflicting,
    Unknown,
}

impl From<PullRequestMergeableState> for PrWatchMergeability {
    fn from(value: PullRequestMergeableState) -> Self {
        match value {
            PullRequestMergeableState::Mergeable => Self::Clean,
            PullRequestMergeableState::Conflicting => Self::Conflicting,
            PullRequestMergeableState::Unknown => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrWatchSnapshot {
    pub state: PullRequestState,
    pub head_sha: Option<String>,
    pub base_branch: String,
    pub checks: Vec<PrWatchCheck>,
    pub remarks: Vec<PrWatchRemark>,
    pub mergeability: PrWatchMergeability,
    pub viewer_login: Option<String>,
    pub author_login: Option<String>,
    pub merge_commit_sha: Option<String>,
    pub merged_by: Option<String>,
}

impl PrWatchSnapshot {
    pub fn from_pr_info(
        info: &PullRequestInfo,
        mergeability: PrWatchMergeability,
        remarks: Vec<PrWatchRemark>,
        merge_commit_sha: Option<String>,
        merged_by: Option<String>,
    ) -> Self {
        Self {
            state: info.state,
            head_sha: info.head_sha.clone(),
            base_branch: info.base_branch.clone(),
            checks: info
                .checks
                .iter()
                .map(PrWatchCheck::from_contract)
                .collect(),
            remarks,
            mergeability,
            viewer_login: None,
            author_login: info.author.clone(),
            merge_commit_sha,
            merged_by,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrWatchChange {
    ChecksFailed { failed: Vec<PrWatchCheck> },
    ChecksPassed { count: usize, required: bool },
    ChecksFinished { passed: usize, failing: Vec<PrWatchCheck> },
    Remarks { remarks: Vec<PrWatchRemark> },
    Conflicting,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrWatchEvaluation {
    pub changes: Vec<PrWatchChange>,
    pub next: ThreadPullRequestWatch,
    pub exhausted: bool,
    pub terminal: Option<PullRequestState>,
    pub should_stop: bool,
}

fn parse_iso_millis(raw: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn is_codex_running_progress(state_json: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(state_json) else {
        return false;
    };
    let is_running = |v: &Value| {
        v.get("status").and_then(Value::as_str) == Some("running")
            && matches!(
                v.get("has_any_findings"),
                Some(Value::Null) | Some(Value::Bool(false))
            )
            && matches!(
                v.get("has_unresolved_findings"),
                Some(Value::Null) | Some(Value::Bool(false))
            )
    };
    let is_inactive = |v: &Value| {
        v.get("commit_sha").is_some_and(Value::is_null)
            && v.get("status").is_some_and(Value::is_null)
            && v.get("has_any_findings").is_some_and(Value::is_null)
            && v.get("has_unresolved_findings").is_some_and(Value::is_null)
    };
    let Some(code_review) = val.get("code_review") else {
        return false;
    };
    if !is_running(code_review) {
        return false;
    }
    match val.get("security_review") {
        None | Some(Value::Null) => true,
        Some(sec) => is_inactive(sec) || is_running(sec),
    }
}

/// Filters transient bot progress/acknowledgement comments matching upstream `isReviewAcknowledgement`.
pub fn is_review_acknowledgement(remark: &PrWatchRemark) -> bool {
    let Some(login_raw) = remark.author_login.as_deref() else {
        return false;
    };
    let login = login_raw.to_ascii_lowercase();
    let login = login.strip_suffix("[bot]").unwrap_or(&login);

    if login == "chatgpt-codex-connector" && remark.kind == "issue-comment" {
        let end = remark.body.floor_char_boundary(2_000.min(remark.body.len()));
        let header = &remark.body[..end];
        if !header.starts_with("<!-- codex-pull-request-review-summary -->")
            || !header.contains("<summary><strong>Codex Review Summary</strong>: 🔄 Running</summary>")
        {
            return false;
        }
        let Some(after_tag) = header.split("<!-- codex-review-state:v1 ").nth(1) else {
            return false;
        };
        let Some(state) = after_tag.split(" -->").next() else {
            return false;
        };
        return is_codex_running_progress(state.trim());
    }

    if login == "coderabbitai" {
        let end = remark.body.floor_char_boundary(1_000.min(remark.body.len()));
        let header = &remark.body[..end];
        if header.contains("<!-- This is an auto-generated reply by CodeRabbit -->")
            && (header.contains("Actions performed</summary>")
                || header.contains("Action performed</summary>"))
            && (header.contains("Full review triggered.") || header.contains("Review triggered."))
        {
            return true;
        }
    }

    false
}

/// Pure PR watch evaluation state machine ported from upstream T3 `pullRequestWatch.ts`.
pub fn evaluate_pull_request_watch(
    watch: &ThreadPullRequestWatch,
    snapshot: &PrWatchSnapshot,
) -> PrWatchEvaluation {
    if matches!(
        snapshot.state,
        PullRequestState::Merged | PullRequestState::Closed
    ) {
        let mut next = watch.clone();
        next.head_sha = snapshot.head_sha.clone().or_else(|| watch.head_sha.clone());
        next.checks_pending = Some(false);
        return PrWatchEvaluation {
            changes: Vec::new(),
            next,
            exhausted: false,
            terminal: Some(snapshot.state),
            should_stop: true,
        };
    }

    let mut changes = Vec::new();
    let head_sha = snapshot.head_sha.clone().or_else(|| watch.head_sha.clone());
    let head_moved = watch.head_sha.is_some() && head_sha != watch.head_sha;

    let mut failed_checks = if head_moved {
        Vec::new()
    } else {
        watch.failed_checks.clone()
    };
    let mut passed = if head_moved { false } else { watch.passed };
    let mut passed_checks = if head_moved {
        Vec::new()
    } else {
        watch.passed_checks.clone()
    };
    let mut owed_checks = if head_moved {
        Vec::new()
    } else {
        watch.owed_checks.clone()
    };
    let owed_before = owed_checks.clone();
    let mut checks_pending = if head_moved {
        false
    } else {
        watch.checks_pending.unwrap_or(false)
    };

    let checks = &snapshot.checks;
    let failed_before = failed_checks.clone();
    let mut told_failed = false;
    let failed: Vec<PrWatchCheck> = checks.iter().filter(|c| c.is_failed()).cloned().collect();
    let newly_failed: Vec<PrWatchCheck> = failed
        .iter()
        .filter(|c| !failed_before.contains(&c.name))
        .cloned()
        .collect();

    if !checks.is_empty() {
        checks_pending = checks
            .iter()
            .any(|c| matches!(c.status, PrWatchCheckStatus::Pending));
        if !newly_failed.is_empty() {
            told_failed = true;
            changes.push(PrWatchChange::ChecksFailed {
                failed: newly_failed.clone(),
            });
        }
        failed_checks = failed.iter().map(|c| c.name.clone()).collect();

        let required: Vec<&PrWatchCheck> = checks.iter().filter(|c| c.required).collect();
        let gate: Vec<&PrWatchCheck> = if !required.is_empty() {
            required.clone()
        } else {
            checks.iter().collect()
        };
        let passed_now = gate
            .iter()
            .all(|c| !matches!(c.status, PrWatchCheckStatus::Pending) && !c.is_failed());
        let gate_names: Vec<String> = gate.iter().map(|c| c.name.clone()).collect();
        let told = if passed && passed_checks.is_empty() {
            gate_names.clone()
        } else {
            passed_checks.clone()
        };
        let gate_failed = gate.iter().any(|c| c.is_failed());
        let gate_grew = gate_names.iter().any(|name| !told.contains(name));
        let owed: Vec<String> = if !gate_failed && !told.is_empty() {
            checks
                .iter()
                .filter(|c| !c.required && owed_checks.contains(&c.name))
                .map(|c| c.name.clone())
                .collect()
        } else {
            Vec::new()
        };
        let settled = failed.is_empty()
            && checks.iter().all(|c| {
                !matches!(
                    c.status,
                    PrWatchCheckStatus::Pending | PrWatchCheckStatus::ActionRequired
                )
            });

        owed_checks = owed.clone();
        if passed_now && (told.is_empty() || gate_grew) {
            changes.push(PrWatchChange::ChecksPassed {
                count: gate.len(),
                required: !required.is_empty(),
            });
            owed_checks = if !required.is_empty() {
                checks
                    .iter()
                    .filter(|c| !c.required && matches!(c.status, PrWatchCheckStatus::Pending))
                    .map(|c| c.name.clone())
                    .collect()
            } else {
                Vec::new()
            };
        } else if settled && !owed.is_empty() {
            changes.push(PrWatchChange::ChecksPassed {
                count: checks.len(),
                required: false,
            });
            owed_checks = Vec::new();
        } else if gate_failed {
            let rerun = failed_before
                .iter()
                .any(|name| !failed_checks.contains(name));
            let running = checks.iter().any(|c| {
                matches!(
                    c.status,
                    PrWatchCheckStatus::Pending | PrWatchCheckStatus::ActionRequired
                )
            });
            if running {
                if !owed_before.is_empty() || rerun || !newly_failed.is_empty() {
                    owed_checks = failed_checks.clone();
                }
            } else if !owed_before.is_empty()
                || rerun
                || (told_failed && failed.len() < checks.len())
            {
                changes.push(PrWatchChange::ChecksFinished {
                    passed: checks
                        .iter()
                        .filter(|c| matches!(c.status, PrWatchCheckStatus::Success))
                        .count(),
                    failing: failed.clone(),
                });
                owed_checks = Vec::new();
            }
        }

        passed = passed_now;
        passed_checks = if gate_failed {
            Vec::new()
        } else if !passed_now {
            told
        } else if !required.is_empty() {
            gate_names
        } else {
            let mut merged = told;
            for name in gate_names {
                if !merged.contains(&name) {
                    merged.push(name);
                }
            }
            merged
        };
    }

    let own = snapshot
        .viewer_login
        .as_deref()
        .or(snapshot.author_login.as_deref())
        .map(|s| s.to_ascii_lowercase());
    let through = parse_iso_millis(watch.remarks_through.as_str()).unwrap_or(i64::MIN);
    let fresh: Vec<&PrWatchRemark> = snapshot
        .remarks
        .iter()
        .filter(|remark| {
            let Some(at) = parse_iso_millis(remark.active_at()) else {
                return false;
            };
            let is_after =
                at > through || (at == through && !watch.remark_ids.contains(&remark.id));
            let is_own = own.as_deref().is_some_and(|login| {
                remark
                    .author_login
                    .as_deref()
                    .is_some_and(|author| author.eq_ignore_ascii_case(login))
            });
            is_after && !is_own
        })
        .collect();
    let actionable: Vec<PrWatchRemark> = fresh
        .iter()
        .filter(|r| !is_review_acknowledgement(r))
        .map(|r| (*r).clone())
        .collect();
    if !actionable.is_empty() {
        changes.push(PrWatchChange::Remarks {
            remarks: actionable,
        });
    }

    let mut latest = through;
    for remark in &fresh {
        if let Some(at) = parse_iso_millis(remark.active_at())
            && at > latest
        {
            latest = at;
        }
    }
    let (remarks_through, remark_ids) = if latest == through {
        let mut ids = watch.remark_ids.clone();
        for remark in &fresh {
            if parse_iso_millis(remark.active_at()) == Some(through) && !ids.contains(&remark.id) {
                ids.push(remark.id.clone());
            }
        }
        (watch.remarks_through.clone(), ids)
    } else {
        let at_latest: Vec<&PrWatchRemark> = fresh
            .iter()
            .copied()
            .filter(|r| parse_iso_millis(r.active_at()) == Some(latest))
            .collect();
        let ts = at_latest
            .first()
            .map(|r| IsoDateTime::new(r.active_at().to_owned()))
            .unwrap_or_else(|| watch.remarks_through.clone());
        let mut ids = Vec::new();
        for remark in at_latest {
            if !ids.contains(&remark.id) {
                ids.push(remark.id.clone());
            }
        }
        (ts, ids)
    };

    let told_conflict = !head_moved && watch.conflicting;
    if snapshot.mergeability == PrWatchMergeability::Conflicting && !told_conflict {
        changes.push(PrWatchChange::Conflicting);
    }
    let conflicting = match snapshot.mergeability {
        PrWatchMergeability::Unknown => told_conflict,
        PrWatchMergeability::Conflicting => true,
        PrWatchMergeability::Clean => false,
    };

    let comments_only = !changes.is_empty()
        && changes
            .iter()
            .all(|c| matches!(c, PrWatchChange::Remarks { .. }));
    let progress = head_moved || (!changes.is_empty() && !comments_only);
    let wakes = (if progress { 0 } else { watch.wakes }) + u32::from(comments_only);
    let exhausted = comments_only && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT;

    PrWatchEvaluation {
        changes,
        next: ThreadPullRequestWatch {
            started_at: watch.started_at.clone(),
            head_sha,
            failed_checks,
            passed,
            passed_checks,
            owed_checks,
            remarks_through,
            remark_ids,
            conflicting,
            wakes,
            checks_pending: Some(checks_pending),
            until: watch.until,
            stopped_at: None,
        },
        exhausted,
        terminal: None,
        should_stop: exhausted,
    }
}

/// Computes the aggregate checks state string reported by `watch_pull_request`.
pub fn checks_state_of(info: &PullRequestInfo) -> Option<&'static str> {
    if info.checks.is_empty() {
        return None;
    }
    if info.checks_failed > 0 {
        Some("failing")
    } else if info.checks_pending > 0 {
        Some("pending")
    } else if info.checks_passed > 0 {
        Some("passing")
    } else {
        Some("passing")
    }
}

fn seed_watch_from_snapshot(
    snapshot: &PrWatchSnapshot,
    previous_ended: Option<&ThreadPullRequestWatch>,
    requested_until: Option<PullRequestWatchUntil>,
    now: &IsoDateTime,
) -> ThreadPullRequestWatch {
    if let Some(ended) = previous_ended {
        let checks_pending = snapshot
            .checks
            .iter()
            .any(|c| matches!(c.status, PrWatchCheckStatus::Pending));
        return ThreadPullRequestWatch {
            started_at: ended.started_at.clone(),
            head_sha: snapshot.head_sha.clone().or_else(|| ended.head_sha.clone()),
            failed_checks: ended.failed_checks.clone(),
            passed: ended.passed,
            passed_checks: ended.passed_checks.clone(),
            owed_checks: ended.owed_checks.clone(),
            remarks_through: ended.remarks_through.clone(),
            remark_ids: ended.remark_ids.clone(),
            conflicting: ended.conflicting,
            wakes: ended.wakes,
            checks_pending: Some(checks_pending),
            until: requested_until.or(ended.until),
            stopped_at: None,
        };
    }

    let checks = &snapshot.checks;
    let failed_checks: Vec<String> = checks
        .iter()
        .filter(|c| c.is_failed())
        .map(|c| c.name.clone())
        .collect();
    let checks_pending = checks
        .iter()
        .any(|c| matches!(c.status, PrWatchCheckStatus::Pending));
    let required: Vec<&PrWatchCheck> = checks.iter().filter(|c| c.required).collect();
    let gate: Vec<&PrWatchCheck> = if !required.is_empty() {
        required
    } else {
        checks.iter().collect()
    };
    let passed = !checks.is_empty()
        && gate
            .iter()
            .all(|c| !matches!(c.status, PrWatchCheckStatus::Pending) && !c.is_failed());
    let passed_checks = if passed {
        gate.iter().map(|c| c.name.clone()).collect()
    } else {
        Vec::new()
    };

    let now_ms = parse_iso_millis(now.as_str()).unwrap_or(0);
    let mut latest = now_ms;
    for remark in &snapshot.remarks {
        if let Some(at) = parse_iso_millis(remark.active_at())
            && at > latest
        {
            latest = at;
        }
    }
    let (remarks_through, remark_ids) = if latest > now_ms {
        let at_latest: Vec<&PrWatchRemark> = snapshot
            .remarks
            .iter()
            .filter(|r| parse_iso_millis(r.active_at()) == Some(latest))
            .collect();
        let ts = at_latest
            .first()
            .map(|r| IsoDateTime::new(r.active_at().to_owned()))
            .unwrap_or_else(|| now.clone());
        let ids: Vec<String> = at_latest.into_iter().map(|r| r.id.clone()).collect();
        (ts, ids)
    } else {
        let ids: Vec<String> = snapshot
            .remarks
            .iter()
            .filter(|r| parse_iso_millis(r.active_at()) == Some(now_ms))
            .map(|r| r.id.clone())
            .collect();
        (now.clone(), ids)
    };

    ThreadPullRequestWatch {
        started_at: now.clone(),
        head_sha: snapshot.head_sha.clone(),
        failed_checks,
        passed,
        passed_checks,
        owed_checks: Vec::new(),
        remarks_through,
        remark_ids,
        conflicting: snapshot.mergeability == PrWatchMergeability::Conflicting,
        wakes: 0,
        checks_pending: Some(checks_pending),
        until: requested_until,
        stopped_at: None,
    }
}

fn snippet(body: &str) -> String {
    let collapsed = body.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let prefix: String = chars.by_ref().take(SNIPPET_CHARS).collect();
    if chars.next().is_some() {
        format!("{prefix}...")
    } else {
        prefix
    }
}

fn listed<T>(items: &[T], mut line: impl FnMut(&T) -> String) -> Vec<String> {
    let mut out: Vec<String> = items.iter().take(LISTED_ITEMS).map(&mut line).collect();
    if items.len() > LISTED_ITEMS {
        out.push(format!("  - and {} more", items.len() - LISTED_ITEMS));
    }
    out
}

fn failed_check_line(check: &PrWatchCheck) -> String {
    let status = match check.status {
        PrWatchCheckStatus::Failure => String::new(),
        PrWatchCheckStatus::Cancelled => " (cancelled)".to_owned(),
        other => format!(" ({other:?})").to_ascii_lowercase(),
    };
    match &check.url {
        Some(url) => format!("  - {}{status} {url}", check.name),
        None => format!("  - {}{status}", check.name),
    }
}

pub fn format_watch_message(
    number: u64,
    url: &str,
    base_branch: &str,
    head_sha: Option<&str>,
    evaluation: &PrWatchEvaluation,
) -> String {
    let commit = head_sha
        .map(|s| format!(" on {}", &s[..s.len().min(7)]))
        .unwrap_or_default();
    let mut lines = vec![format!(
        "Update on pull request #{number} ({url}), which C-Gear is watching for you:"
    )];
    for change in &evaluation.changes {
        match change {
            PrWatchChange::ChecksFailed { failed } => {
                lines.push(format!("- Checks failed{commit}:"));
                lines.extend(listed(failed, failed_check_line));
            }
            PrWatchChange::ChecksFinished { passed, failing } => {
                lines.push(format!(
                    "- Every check has finished{commit}: {passed} passed, {} still failing:",
                    failing.len()
                ));
                lines.extend(listed(failing, failed_check_line));
            }
            PrWatchChange::ChecksPassed { count, required } => {
                let req = if *required { "required " } else { "" };
                let word = if *count == 1 { "check" } else { "checks" };
                lines.push(format!("- All {count} {req}{word} passed{commit}."));
            }
            PrWatchChange::Remarks { remarks } => {
                let word = if remarks.len() == 1 {
                    "comment"
                } else {
                    "comments"
                };
                lines.push(format!("- {} new {word}:", remarks.len()));
                lines.extend(listed(remarks, |remark| {
                    let who = remark.author_login.as_deref().unwrap_or("someone");
                    let where_ = remark
                        .path
                        .as_deref()
                        .map(|p| format!(" on {p}"))
                        .unwrap_or_default();
                    let body = snippet(&remark.body);
                    let said = if body.is_empty() {
                        remark
                            .review_state
                            .as_deref()
                            .unwrap_or("reviewed")
                            .to_owned()
                    } else {
                        format!("\"{body}\"")
                    };
                    match &remark.url {
                        Some(u) => format!("  - {who}{where_}: {said} {u}"),
                        None => format!("  - {who}{where_}: {said}"),
                    }
                }));
            }
            PrWatchChange::Conflicting => {
                lines.push(format!("- The branch now conflicts with {base_branch}."));
            }
        }
    }
    lines.push(String::new());
    if evaluation.exhausted {
        lines.push(format!(
            "C-Gear stopped watching after {PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again."
        ));
    } else {
        lines.push(WATCHING_CLOSING.to_owned());
    }
    lines.join("\n")
}

pub fn format_watch_end_message(
    number: u64,
    url: &str,
    state: PullRequestState,
    base_branch: &str,
    merge_commit_sha: Option<&str>,
    merged_by: Option<&str>,
) -> String {
    if state == PullRequestState::Merged {
        let by = merged_by
            .map(|login| format!(" by {login}"))
            .unwrap_or_default();
        let sha = merge_commit_sha
            .map(|s| format!(" as {}", &s[..s.len().min(7)]))
            .unwrap_or_default();
        format!(
            "Pull request #{number} ({url}) was merged into {base_branch}{by}{sha}, so C-Gear stopped watching it."
        )
    } else {
        format!(
            "Pull request #{number} ({url}) was closed without merging, so C-Gear stopped watching it. If it is reopened, call watch_pull_request to watch it again."
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WatchKey {
    thread_id: String,
    host: String,
    repository: String,
    number: u64,
}

impl WatchKey {
    fn from_link(link: &ThreadPullRequestLink) -> Self {
        Self {
            thread_id: link.thread_id.as_str().to_owned(),
            host: link.host.to_ascii_lowercase(),
            repository: link.repository.to_ascii_lowercase(),
            number: link.number,
        }
    }
}

#[derive(Debug, Clone)]
pub struct WatchPullRequestOutcome {
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub watching: bool,
    pub was_watching: bool,
    pub state: Option<&'static str>,
    pub checks_state: Option<&'static str>,
    pub next: Option<&'static str>,
}

struct CachedSnapshot {
    snapshot: ThreadPullRequestSnapshot,
    cached_at: Instant,
}

#[derive(Default)]
struct PrWatcherState {
    cache: HashMap<(String, Option<String>), CachedSnapshot>,
    pending: HashMap<(String, Option<String>), Arc<()>>,
    feeds: HashMap<String, std::sync::Weak<PrFeed>>,
    next_poll_at: HashMap<WatchKey, Instant>,
}

/// Shared PR snapshot cache and persistent SQLite-backed multi-PR watcher.
#[derive(Clone, Default)]
pub struct PrWatcher {
    state: Arc<Mutex<PrWatcherState>>,
}

impl PrWatcher {
    pub fn new() -> Self {
        Self::default()
    }

    /// Fetches the branch PR snapshot with a short TTL cache unless `refresh` is true.
    pub async fn get_snapshot_cached(
        &self,
        workspace_root: String,
        branch_override: Option<String>,
        refresh: bool,
    ) -> ThreadPullRequestSnapshot {
        // A thread's creation-time branch can outlive an external checkout.
        let follow_checkout = branch_override.is_none();
        let branch_override = match branch_override.filter(|b| !b.trim().is_empty()) {
            Some(branch) => Some(branch),
            None => {
                let root = workspace_root.clone();
                tokio::task::spawn_blocking(move || forge::current_branch(root))
                    .await
                    .ok()
                    .flatten()
            }
        };
        let cache_key = (workspace_root.clone(), branch_override.clone());
        let request = Arc::new(());
        {
            let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
            guard
                .cache
                .retain(|_, entry| entry.cached_at.elapsed() < SNAPSHOT_CACHE_TTL);
            if !refresh {
                if let Some(entry) = guard.cache.get(&cache_key) {
                    if follow_checkout {
                        guard.publish_checkout(&workspace_root, &entry.snapshot);
                    }
                    return entry.snapshot.clone();
                }
            }
            guard.pending.insert(cache_key.clone(), request.clone());
        }

        let root_clone = workspace_root.clone();
        let branch_clone = branch_override.clone();
        let snapshot = tokio::task::spawn_blocking(move || {
            forge::get_branch_pull_request(root_clone, branch_clone.as_deref())
        })
        .await
        .unwrap_or_else(|err| ThreadPullRequestSnapshot {
            review_local_sha: None,
            branch: branch_override,
            forge: None,
            repo: None,
            pull_request: None,
            error: Some(err.to_string()),
            fetched_at: IsoDateTime::now(),
        });

        let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
        if !guard
            .pending
            .get(&cache_key)
            .is_some_and(|current| Arc::ptr_eq(current, &request))
        {
            return snapshot;
        }
        guard.pending.remove(&cache_key);
        if follow_checkout {
            guard.publish_checkout(&workspace_root, &snapshot);
        }
        guard.cache.insert(
            cache_key,
            CachedSnapshot {
                snapshot: snapshot.clone(),
                cached_at: Instant::now(),
            },
        );
        snapshot
    }

    pub fn invalidate_workspace(&self, workspace_root: &str) {
        let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
        guard.cache.retain(|(root, _), _| root != workspace_root);
        guard.pending.retain(|(root, _), _| root != workspace_root);
    }

    /// Returns `true` if any active watch holds its thread open (`until: "merged"` or pending checks).
    pub fn has_pending_check_watches(&self, orchestrator: &Orchestrator) -> bool {
        let Ok(db) = orchestrator.db().lock() else {
            return false;
        };
        let Ok(watches) = ProjectionStore::list_active_watched_pull_requests(db.connection())
        else {
            return false;
        };
        watches.into_iter().any(|link| {
            link.watch.as_ref().is_some_and(|w| {
                w.until == Some(PullRequestWatchUntil::Merged) || w.checks_pending == Some(true)
            })
        })
    }

    /// Starts (or updates) a persistent PR watch in SQLite, auto-linking the PR if needed.
    #[allow(clippy::too_many_arguments)]
    pub async fn watch_pull_request(
        &self,
        orchestrator: &Orchestrator,
        thread_id: &ThreadId,
        workspace_root: &str,
        host: &str,
        repository: &str,
        number: u64,
        url: &str,
        until: Option<PullRequestWatchUntil>,
    ) -> anyhow::Result<WatchPullRequestOutcome> {
        let root_buf = workspace_root.to_owned();
        let url_owned = url.to_owned();
        let read = tokio::task::spawn_blocking(move || {
            fetch_live_watch_snapshot(Path::new(&root_buf), &url_owned)
        })
        .await??;

        let now = IsoDateTime::now();
        let info = read.info;
        let canonical_url = if !info.url.trim().is_empty() {
            info.url.clone()
        } else {
            url.to_owned()
        };
        let pr_snapshot = PrWatchSnapshot::from_pr_info(
            &info,
            read.mergeable.into(),
            read.remarks,
            read.merge_commit_sha,
            read.merged_by,
        );

        let (was_watching, ended_state, checks_state) = {
            let db = orchestrator
                .db()
                .lock()
                .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
            let conn = db.connection();
            let (existing, _) = ProjectionStore::upsert_thread_pull_request(
                conn,
                thread_id,
                host,
                repository,
                number,
                &canonical_url,
                PullRequestLinkSource::Agent,
                &now,
                Some(&info),
            )?;
            let was_watching = existing.watch.is_some();

            if matches!(info.state, PullRequestState::Merged | PullRequestState::Closed) {
                if was_watching {
                    let ended = existing.watch.as_ref().map(|w| {
                        let mut w = w.clone();
                        w.checks_pending = Some(false);
                        w
                    });
                    ProjectionStore::update_thread_pull_request_watch(
                        conn,
                        thread_id,
                        host,
                        repository,
                        number,
                        None,
                        Some(ended.as_ref()),
                        Some(&info),
                    )?;
                }
                let state = if info.state == PullRequestState::Merged {
                    "merged"
                } else {
                    "closed"
                };
                (was_watching, Some(state), None)
            } else {
                let next_watch = if let Some(mut active) = existing.watch {
                    if let Some(u) = until {
                        active.until = Some(u);
                    }
                    active.checks_pending = Some(
                        pr_snapshot
                            .checks
                            .iter()
                            .any(|c| matches!(c.status, PrWatchCheckStatus::Pending)),
                    );
                    active
                } else {
                    seed_watch_from_snapshot(
                        &pr_snapshot,
                        existing.ended_watch.as_ref(),
                        until,
                        &now,
                    )
                };
                ProjectionStore::update_thread_pull_request_watch(
                    conn,
                    thread_id,
                    host,
                    repository,
                    number,
                    Some(&next_watch),
                    None,
                    Some(&info),
                )?;
                (was_watching, None, checks_state_of(&info))
            }
        };
        let _ = orchestrator.broadcast_thread_updated(thread_id);

        if let Some(state) = ended_state {
            let next = if state == "merged" {
                ALREADY_ENDED_NEXT_MERGED
            } else {
                ALREADY_ENDED_NEXT_CLOSED
            };
            return Ok(WatchPullRequestOutcome {
                host: host.to_ascii_lowercase(),
                repository: repository.to_owned(),
                number,
                url: canonical_url,
                watching: false,
                was_watching,
                state: Some(state),
                checks_state: None,
                next: Some(next),
            });
        }

        let key = WatchKey {
            thread_id: thread_id.as_str().to_owned(),
            host: host.to_ascii_lowercase(),
            repository: repository.to_ascii_lowercase(),
            number,
        };
        {
            let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
            guard
                .next_poll_at
                .insert(key, Instant::now() + DEFAULT_POLL_INTERVAL);
        }

        let next = if checks_state == Some("passing") {
            Some(CHECKS_ALREADY_PASSED_WATCH_NEXT)
        } else {
            None
        };
        Ok(WatchPullRequestOutcome {
            host: host.to_ascii_lowercase(),
            repository: repository.to_owned(),
            number,
            url: canonical_url,
            watching: true,
            was_watching,
            state: None,
            checks_state,
            next,
        })
    }

    /// Stops watching a linked PR while keeping it linked and saving `ended_watch` watermark.
    pub fn unwatch_pull_request(
        &self,
        orchestrator: &Orchestrator,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
        fallback_url: &str,
    ) -> anyhow::Result<WatchPullRequestOutcome> {
        let now = IsoDateTime::now();
        let (was_watching, url) = {
            let db = orchestrator
                .db()
                .lock()
                .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
            let conn = db.connection();
            let existing =
                ProjectionStore::get_thread_pull_request(conn, thread_id, host, repository, number)?;
            let Some(link) = existing else {
                return Ok(WatchPullRequestOutcome {
                    host: host.to_ascii_lowercase(),
                    repository: repository.to_owned(),
                    number,
                    url: fallback_url.to_owned(),
                    watching: false,
                    was_watching: false,
                    state: None,
                    checks_state: None,
                    next: None,
                });
            };
            let was_watching = link.watch.is_some();
            if let Some(mut watch) = link.watch {
                watch.stopped_at = Some(now);
                watch.checks_pending = Some(false);
                ProjectionStore::update_thread_pull_request_watch(
                    conn,
                    thread_id,
                    &link.host,
                    &link.repository,
                    number,
                    None,
                    Some(Some(&watch)),
                    None,
                )?;
            }
            (was_watching, link.url)
        };
        if was_watching {
            let _ = orchestrator.broadcast_thread_updated(thread_id);
        }

        let key = WatchKey {
            thread_id: thread_id.as_str().to_owned(),
            host: host.to_ascii_lowercase(),
            repository: repository.to_ascii_lowercase(),
            number,
        };
        {
            let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
            guard.next_poll_at.remove(&key);
        }

        Ok(WatchPullRequestOutcome {
            host: host.to_ascii_lowercase(),
            repository: repository.to_owned(),
            number,
            url,
            watching: false,
            was_watching,
            state: None,
            checks_state: None,
            next: None,
        })
    }

    /// Suppresses an active watch when the calling thread itself merges or closes the PR,
    /// preserving `ended_watch` so the background poller does not send a redundant wake.
    pub fn suppress_watch_on_self_end(
        &self,
        orchestrator: &Orchestrator,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
        updated_info: Option<&PullRequestInfo>,
    ) -> anyhow::Result<bool> {
        let now = IsoDateTime::now();
        let suppressed = {
            let db = orchestrator
                .db()
                .lock()
                .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
            let conn = db.connection();
            let Some(link) =
                ProjectionStore::get_thread_pull_request(conn, thread_id, host, repository, number)?
            else {
                return Ok(false);
            };
            if let Some(mut watch) = link.watch {
                watch.stopped_at = Some(now);
                watch.checks_pending = Some(false);
                ProjectionStore::update_thread_pull_request_watch(
                    conn,
                    thread_id,
                    &link.host,
                    &link.repository,
                    number,
                    None,
                    Some(Some(&watch)),
                    updated_info,
                )?;
                true
            } else {
                if let Some(info) = updated_info {
                    let _ = ProjectionStore::update_thread_pull_request_snapshot(
                        conn,
                        thread_id,
                        &link.host,
                        &link.repository,
                        number,
                        info,
                    );
                }
                false
            }
        };
        if suppressed || updated_info.is_some() {
            let _ = orchestrator.broadcast_thread_updated(thread_id);
        }

        if suppressed {
            let key = WatchKey {
                thread_id: thread_id.as_str().to_owned(),
                host: host.to_ascii_lowercase(),
                repository: repository.to_ascii_lowercase(),
                number,
            };
            let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
            guard.next_poll_at.remove(&key);
        }

        Ok(suppressed)
    }

    /// Polls all due SQLite-persisted watches (or all active watches when `force` is true).
    pub async fn poll_once(&self, orchestrator: &Orchestrator, force: bool) -> usize {
        let reader = orchestrator.clone();
        let Ok(Ok(active)) = tokio::task::spawn_blocking(move || {
            reader.with_read_connection(ProjectionStore::list_active_watched_pull_requests)
        })
        .await
        else {
            return 0;
        };

        let active_keys: HashSet<WatchKey> = active.iter().map(WatchKey::from_link).collect();
        let due: Vec<ThreadPullRequestLink> = {
            let now = Instant::now();
            let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
            guard.next_poll_at.retain(|k, _| active_keys.contains(k));
            active
                .into_iter()
                .filter(|link| {
                    if force {
                        return true;
                    }
                    let key = WatchKey::from_link(link);
                    guard
                        .next_poll_at
                        .get(&key)
                        .is_none_or(|due_at| *due_at <= now)
                })
                .collect()
        };

        if due.is_empty() {
            return 0;
        }
        let reader = orchestrator.clone();
        let watcher = self.clone();
        let Ok(Ok(prepared)) = tokio::task::spawn_blocking(move || {
            reader.with_read_connection(|conn| {
                // Forge reads depend on checkout-local configuration. Share only
                // identical (checkout, URL) reads, keeping each watch's own watermark.
                let mut prepared = HashMap::<_, Vec<_>>::new();
                for link in due {
                    let Some(watch) = link.watch.clone() else {
                        continue;
                    };
                    let key = WatchKey::from_link(&link);
                    {
                        let mut guard = watcher.state.lock().expect("pr_watcher mutex poisoned");
                        guard
                            .next_poll_at
                            .insert(key.clone(), Instant::now() + DEFAULT_POLL_INTERVAL);
                    }

                    let Some(workspace_root) = resolve_thread_workspace_root(conn, &link.thread_id)
                    else {
                        continue;
                    };
                    prepared
                        .entry((workspace_root, link.url.clone()))
                        .or_default()
                        .push((link, watch, key));
                }

                Ok(prepared)
            })
        })
        .await
        else {
            return 0;
        };

        let fetches = stream::iter(prepared)
            .map(|((root, url), watches)| async move {
                let live = tokio::task::spawn_blocking(move || {
                    fetch_live_watch_snapshot(Path::new(&root), &url)
                })
                .await
                .ok()?
                .ok()?;
                let snapshot = PrWatchSnapshot::from_pr_info(
                    &live.info,
                    live.mergeable.into(),
                    live.remarks,
                    live.merge_commit_sha,
                    live.merged_by,
                );
                Some((watches, Arc::new((live.info, snapshot))))
            })
            .buffer_unordered(4)
            .collect::<Vec<_>>()
            .await;

        let mut triggered_count = 0usize;
        let results = fetches.into_iter().flatten().flat_map(|(watches, live)| {
            watches.into_iter().map(move |watch| (watch, live.clone()))
        });
        for ((link, watch, key), live) in results {
            let (info, pr_snapshot) = &*live;
            let eval = evaluate_pull_request_watch(&watch, pr_snapshot);

            let wake_message = if let Some(terminal) = eval.terminal {
                Some(format_watch_end_message(
                    link.number,
                    &link.url,
                    terminal,
                    &pr_snapshot.base_branch,
                    pr_snapshot.merge_commit_sha.as_deref(),
                    pr_snapshot.merged_by.as_deref(),
                ))
            } else if !eval.changes.is_empty() {
                Some(format_watch_message(
                    link.number,
                    &link.url,
                    &pr_snapshot.base_branch,
                    pr_snapshot.head_sha.as_deref(),
                    &eval,
                ))
            } else {
                None
            };

            // Re-check DB right before persisting/waking so an intervening unwatch,
            // archive, delete, or settle suppresses the wake cleanly.
            let should_send_wake = {
                let Ok(db) = orchestrator.db().lock() else {
                    continue;
                };
                let conn = db.connection();
                let eligible =
                    ProjectionStore::is_thread_watch_eligible(conn, &link.thread_id)
                        .unwrap_or(false);
                let current = ProjectionStore::get_thread_pull_request(
                    conn,
                    &link.thread_id,
                    &link.host,
                    &link.repository,
                    link.number,
                )
                .ok()
                .flatten();
                let Some(current) = current else {
                    continue;
                };
                if current.watch.is_none()
                    || current.source == PullRequestLinkSource::StackDismissed
                {
                    continue;
                }
                if !eligible {
                    let _ = ProjectionStore::update_thread_pull_request_snapshot(
                        conn,
                        &link.thread_id,
                        &link.host,
                        &link.repository,
                        link.number,
                        info,
                    );
                    false
                } else {
                    if eval.should_stop {
                        let _ = ProjectionStore::update_thread_pull_request_watch(
                            conn,
                            &link.thread_id,
                            &link.host,
                            &link.repository,
                            link.number,
                            None,
                            Some(Some(&eval.next)),
                            Some(info),
                        );
                    } else {
                        let _ = ProjectionStore::update_thread_pull_request_watch(
                            conn,
                            &link.thread_id,
                            &link.host,
                            &link.repository,
                            link.number,
                            Some(&eval.next),
                            None,
                            Some(info),
                        );
                    }
                    true
                }
            };
            let _ = orchestrator.broadcast_thread_updated(&link.thread_id);

            if eval.should_stop {
                let mut guard = self.state.lock().expect("pr_watcher mutex poisoned");
                guard.next_poll_at.remove(&key);
            }

            if should_send_wake
                && let Some(message) = wake_message
                && wake_thread_for_pr_change(orchestrator, &link.thread_id, message)
                    .await
                    .is_ok()
            {
                triggered_count += 1;
            }
        }
        triggered_count
    }
}

struct LiveWatchRead {
    info: PullRequestInfo,
    mergeable: PullRequestMergeableState,
    remarks: Vec<PrWatchRemark>,
    merge_commit_sha: Option<String>,
    merged_by: Option<String>,
}

fn fetch_live_watch_snapshot(root: &Path, url: &str) -> anyhow::Result<LiveWatchRead> {
    let read = forge::fetch_pull_request_for_watch(root, url)?;
    let mut remarks = Vec::new();

    if read.info.number > 0 && !read.info.head_branch.is_empty() {
        for kind in [
            PullRequestActivityKind::Comments,
            PullRequestActivityKind::Reviews,
        ] {
            if let Ok(page) = forge::fetch_pull_request_activity(
                root,
                read.info.number,
                &read.info.url,
                &read.info.head_branch,
                kind,
                1,
                None,
                false,
            ) {
                let remark_kind = match kind {
                    PullRequestActivityKind::Comments => "issue-comment",
                    PullRequestActivityKind::Reviews => "review",
                    _ => "comment",
                };
                for entry in page.entries {
                    let Some(created_at) = entry.occurred_at else {
                        continue;
                    };
                    remarks.push(PrWatchRemark {
                        id: entry.id,
                        kind: remark_kind.to_owned(),
                        author_login: if entry.author.is_empty() {
                            None
                        } else {
                            Some(entry.author)
                        },
                        body: entry.text,
                        created_at,
                        edited_at: None,
                        path: None,
                        review_state: entry.review_state,
                        url: None,
                    });
                }
            }
        }
    }

    Ok(LiveWatchRead {
        info: read.info,
        mergeable: read.mergeable,
        remarks,
        merge_commit_sha: read.merge_commit_sha,
        merged_by: read.merged_by,
    })
}

fn resolve_thread_workspace_root(
    conn: &rusqlite::Connection,
    thread_id: &ThreadId,
) -> Option<String> {
    let thread = ProjectionStore::get_thread_shell(conn, thread_id).ok()??;
    if let Some(root) = thread
        .workspace
        .as_ref()
        .map(|ws| ws.root_path.trim())
        .filter(|r| !r.is_empty())
    {
        return Some(root.to_owned());
    }
    let project = ProjectionStore::resolve_effective_project(conn, &thread).ok()??;
    let root = project.workspace_root.trim();
    (!root.is_empty()).then(|| root.to_owned())
}

async fn wake_thread_for_pr_change(
    orchestrator: &Orchestrator,
    thread_id: &ThreadId,
    text: String,
) -> anyhow::Result<()> {
    let Some(thread) = orchestrator.get_thread_shell(thread_id)? else {
        return Ok(());
    };
    let cmd = OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: RunId::generate(),
        text,
        attachments: Vec::new(),
        model_selection: Some(thread.model_selection),
        created_by: Actor::Agent,
        creation_source: CreationSource::Server,
        sender_thread_id: None,
        queue_if_running: true,
        fresh_context: false,
        restart_active: false,
        output_schema: None,
    };
    let _ = orchestrator.dispatch(cmd).await?;
    Ok(())
}

/// Background runner for `PrWatcher`.
pub struct PrWatcherRunner {
    shutdown_tx: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

impl PrWatcherRunner {
    pub fn start(orchestrator: Orchestrator, watcher: PrWatcher) -> Self {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(WATCHER_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        watcher.poll_once(&orchestrator, false).await;
                    }
                }
            }
        });
        Self {
            shutdown_tx,
            handle,
        }
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.handle.await;
    }
}

// UI viewers share one checkout poller. Unlike an MCP watch this never enqueues a turn.
struct PrFeed {
    tx: watch::Sender<Option<Arc<ThreadPullRequestSnapshot>>>,
    rx: watch::Receiver<Option<Arc<ThreadPullRequestSnapshot>>>,
}

impl PrWatcherState {
    fn publish_checkout(&self, root: &str, snapshot: &ThreadPullRequestSnapshot) {
        let Some(feed) = self.feeds.get(root).and_then(std::sync::Weak::upgrade) else {
            return;
        };
        feed.tx.send_if_modified(|latest| {
            if let Some(old) = latest.as_ref() {
                if old.branch == snapshot.branch
                    && old.review_local_sha == snapshot.review_local_sha
                    && old.repo == snapshot.repo
                    && old.forge == snapshot.forge
                    && old.error == snapshot.error
                    && old.pull_request == snapshot.pull_request
                {
                    return false;
                }
            }
            *latest = Some(Arc::new(snapshot.clone()));
            true
        });
    }
}

fn poll_delay(changed: bool, previous: Duration) -> Duration {
    if changed {
        SNAPSHOT_CACHE_TTL
    } else {
        (previous * 2).min(Duration::from_secs(300))
    }
}

impl PrWatcher {
    fn feed(&self, root: String) -> Arc<PrFeed> {
        let mut state = self.state.lock().expect("pr_watcher mutex poisoned");
        state.feeds.retain(|_, feed| feed.strong_count() > 0);
        if let Some(feed) = state.feeds.get(&root).and_then(std::sync::Weak::upgrade) {
            return feed;
        }
        let (tx, rx) = watch::channel(None);
        let feed = Arc::new(PrFeed { tx: tx.clone(), rx });
        state.feeds.insert(root.clone(), Arc::downgrade(&feed));
        let watcher = self.clone();
        tokio::spawn(async move {
            let mut delay = SNAPSHOT_CACHE_TTL;
            let mut previous = None;
            while !tx.is_closed() {
                watcher.get_snapshot_cached(root.clone(), None, false).await;
                let current = tx.borrow().clone();
                let unchanged =
                    matches!((&previous, &current), (Some(a), Some(b)) if Arc::ptr_eq(a,b));
                delay = poll_delay(!unchanged, delay);
                previous = current;
                tokio::select! {
                    _ = tx.closed() => break,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        });
        feed
    }

    pub(crate) fn stream(
        &self,
        state: &crate::http_ws::AppState,
        root: String,
        thread_id: ThreadId,
        subscription_id: String,
        out: crate::http_ws::WsOutTx,
    ) -> JoinHandle<()> {
        let state = state.clone();
        let feed = self.feed(root.clone());
        let mut rx = feed.rx.clone();
        tokio::spawn(async move {
            while rx.changed().await.is_ok() {
                if !crate::workspace_api::resolve_thread_workspace_root(&state, &thread_id)
                    .await
                    .is_ok_and(|path| path == root)
                {
                    break;
                }
                let Some(snapshot) = rx.borrow_and_update().clone() else {
                    continue;
                };
                let frame = cgear_contracts::WsServerFrame::PullRequestStatus {
                    thread_id: thread_id.clone(),
                    subscription_id: subscription_id.clone(),
                    snapshot: Box::new((*snapshot).clone()),
                };
                if !crate::http_ws::queue_frame(&out, frame) {
                    break;
                }
            }
            drop(feed);
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_watch() -> ThreadPullRequestWatch {
        ThreadPullRequestWatch {
            started_at: IsoDateTime::new("2026-12-24T00:00:00Z"),
            head_sha: Some("aaaaaaa1111111".to_owned()),
            failed_checks: Vec::new(),
            passed: false,
            passed_checks: Vec::new(),
            owed_checks: Vec::new(),
            remarks_through: IsoDateTime::new("2026-12-24T00:00:00Z"),
            remark_ids: Vec::new(),
            conflicting: false,
            wakes: 0,
            checks_pending: Some(true),
            until: None,
            stopped_at: None,
        }
    }

    fn base_snap() -> PrWatchSnapshot {
        PrWatchSnapshot {
            state: PullRequestState::Open,
            head_sha: Some("aaaaaaa1111111".to_owned()),
            base_branch: "main".to_owned(),
            checks: Vec::new(),
            remarks: Vec::new(),
            mergeability: PrWatchMergeability::Clean,
            viewer_login: Some("agent-bot".to_owned()),
            author_login: Some("dev".to_owned()),
            merge_commit_sha: None,
            merged_by: None,
        }
    }

    fn check(name: &str, status: PrWatchCheckStatus, required: bool) -> PrWatchCheck {
        PrWatchCheck {
            name: name.to_owned(),
            status,
            required,
            url: None,
        }
    }

    fn remark(id: &str, author: &str, at: &str, body: &str) -> PrWatchRemark {
        PrWatchRemark {
            id: id.to_owned(),
            kind: "issue-comment".to_owned(),
            author_login: Some(author.to_owned()),
            body: body.to_owned(),
            created_at: at.to_owned(),
            edited_at: None,
            path: None,
            review_state: None,
            url: None,
        }
    }

    #[test]
    fn pending_count_ticks_do_not_wake() {
        let mut watch = base_watch();
        let mut snap = base_snap();
        snap.checks = vec![
            check("a", PrWatchCheckStatus::Pending, false),
            check("b", PrWatchCheckStatus::Pending, false),
            check("c", PrWatchCheckStatus::Pending, false),
        ];
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert!(eval.changes.is_empty());
        assert_eq!(eval.next.checks_pending, Some(true));
        watch = eval.next;

        // 3 -> 2 pending
        snap.checks[0].status = PrWatchCheckStatus::Success;
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert!(eval.changes.is_empty());
        assert_eq!(eval.next.checks_pending, Some(true));
        watch = eval.next;

        // 2 -> 1 pending
        snap.checks[1].status = PrWatchCheckStatus::Success;
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert!(eval.changes.is_empty());
        assert_eq!(eval.next.checks_pending, Some(true));
        watch = eval.next;

        // 1 -> 0 pending (all passed) wakes once!
        snap.checks[2].status = PrWatchCheckStatus::Success;
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert_eq!(
            eval.changes,
            vec![PrWatchChange::ChecksPassed {
                count: 3,
                required: false
            }]
        );
        assert_eq!(eval.next.checks_pending, Some(false));

        // Repeat read does not wake again.
        let eval2 = evaluate_pull_request_watch(&eval.next, &snap);
        assert!(eval2.changes.is_empty());
    }

    #[test]
    fn failed_and_cancelled_checks_wake_once() {
        let watch = base_watch();
        let mut snap = base_snap();
        snap.checks = vec![
            check("test", PrWatchCheckStatus::Failure, false),
            check("lint", PrWatchCheckStatus::Cancelled, false),
            check("build", PrWatchCheckStatus::Pending, false),
        ];
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert_eq!(eval.changes.len(), 1);
        assert!(matches!(
            &eval.changes[0],
            PrWatchChange::ChecksFailed { failed } if failed.len() == 2
        ));
        let repeat = evaluate_pull_request_watch(&eval.next, &snap);
        assert!(repeat.changes.is_empty());
    }

    #[test]
    fn required_checks_pass_early_then_advisory_settle_wakes_once() {
        let watch = base_watch();
        let mut snap = base_snap();
        snap.checks = vec![
            check("req", PrWatchCheckStatus::Success, true),
            check("opt", PrWatchCheckStatus::Pending, false),
        ];
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert_eq!(
            eval.changes,
            vec![PrWatchChange::ChecksPassed {
                count: 1,
                required: true
            }]
        );
        assert_eq!(eval.next.owed_checks, vec!["opt"]);

        snap.checks[1].status = PrWatchCheckStatus::Success;
        let eval2 = evaluate_pull_request_watch(&eval.next, &snap);
        assert_eq!(
            eval2.changes,
            vec![PrWatchChange::ChecksPassed {
                count: 2,
                required: false
            }]
        );
        assert!(eval2.next.owed_checks.is_empty());

        let eval3 = evaluate_pull_request_watch(&eval2.next, &snap);
        assert!(eval3.changes.is_empty());
    }

    #[test]
    fn new_head_sha_resets_check_and_conflict_state() {
        let mut watch = base_watch();
        watch.failed_checks = vec!["test".to_owned()];
        watch.conflicting = true;
        watch.wakes = 7;

        let mut snap = base_snap();
        snap.head_sha = Some("bbbbbbb2222222".to_owned());
        snap.mergeability = PrWatchMergeability::Conflicting;
        snap.checks = vec![check("test", PrWatchCheckStatus::Failure, false)];

        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert_eq!(eval.next.head_sha.as_deref(), Some("bbbbbbb2222222"));
        assert_eq!(eval.next.wakes, 0);
        assert!(eval.changes.iter().any(|c| matches!(c, PrWatchChange::ChecksFailed { .. })));
        assert!(eval.changes.iter().any(|c| matches!(c, PrWatchChange::Conflicting)));
    }

    #[test]
    fn remarks_watermark_bot_filter_and_wake_limit() {
        let mut watch = base_watch();
        let mut snap = base_snap();

        // Own remark and Codex progress ack are ignored, but watermark advances.
        let codex_ack = remark(
            "codex-1",
            "chatgpt-codex-connector[bot]",
            "2026-12-24T00:01:00Z",
            "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {\"code_review\":{\"status\":\"running\",\"has_any_findings\":false,\"has_unresolved_findings\":false},\"security_review\":null} -->\n<summary><strong>Codex Review Summary</strong>: 🔄 Running</summary>",
        );
        let coderabbit_ack = remark(
            "cr-1",
            "coderabbitai[bot]",
            "2026-12-24T00:01:00Z",
            "<!-- This is an auto-generated reply by CodeRabbit --><details><summary>Actions performed</summary>Review triggered.</details>",
        );
        let own = remark("own-1", "agent-bot", "2026-12-24T00:01:00Z", "self note");
        snap.remarks = vec![codex_ack, coderabbit_ack, own];
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert!(eval.changes.is_empty());
        assert_eq!(eval.next.remarks_through.as_str(), "2026-12-24T00:01:00Z");
        assert_eq!(eval.next.remark_ids.len(), 2);
        watch = eval.next;

        // Same-timestamp late arrival with new ID still wakes!
        snap.remarks
            .push(remark("r-same", "reviewer", "2026-12-24T00:01:00Z", "LGTM?"));
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert_eq!(eval.changes.len(), 1);
        assert_eq!(eval.next.wakes, 1);
        watch = eval.next;

        // 9 more comment-only wakes hit PULL_REQUEST_WATCH_WAKE_LIMIT (10) and stop watch.
        for i in 2..=PULL_REQUEST_WATCH_WAKE_LIMIT {
            snap.remarks.push(remark(
                &format!("r-{i}"),
                "reviewer",
                &format!("2026-12-24T00:{i:02}:00Z"),
                "ping",
            ));
            let eval = evaluate_pull_request_watch(&watch, &snap);
            assert_eq!(eval.next.wakes, i);
            if i < PULL_REQUEST_WATCH_WAKE_LIMIT {
                assert!(!eval.exhausted);
                assert!(!eval.should_stop);
            } else {
                assert!(eval.exhausted);
                assert!(eval.should_stop);
            }
            watch = eval.next;
        }
    }

    #[test]
    fn conflict_wakes_once_and_terminal_states_stop_watch() {
        let watch = base_watch();
        let mut snap = base_snap();
        snap.mergeability = PrWatchMergeability::Conflicting;
        let eval = evaluate_pull_request_watch(&watch, &snap);
        assert_eq!(eval.changes, vec![PrWatchChange::Conflicting]);
        assert!(eval.next.conflicting);

        // Unknown preserves conflict without re-waking.
        snap.mergeability = PrWatchMergeability::Unknown;
        let eval2 = evaluate_pull_request_watch(&eval.next, &snap);
        assert!(eval2.changes.is_empty());
        assert!(eval2.next.conflicting);

        // Merged terminates immediately.
        snap.state = PullRequestState::Merged;
        let eval3 = evaluate_pull_request_watch(&eval2.next, &snap);
        assert_eq!(eval3.terminal, Some(PullRequestState::Merged));
        assert!(eval3.should_stop);
        assert_eq!(eval3.next.checks_pending, Some(false));
    }

    #[tokio::test]
    async fn shared_checkout_releases_and_ignores_timestamp_only_updates() {
        let watcher = PrWatcher::new();
        let first = watcher.feed("checkout".into());
        let second = watcher.feed("checkout".into());
        assert!(Arc::ptr_eq(&first, &second));
        let mut snapshot = ThreadPullRequestSnapshot {
            review_local_sha: None,
            branch: Some("main".into()),
            forge: None,
            repo: None,
            pull_request: None,
            error: None,
            fetched_at: IsoDateTime::new("2026-12-24T00:00:00Z"),
        };
        let mut listener = second.rx.clone();
        let state = watcher.state.lock().unwrap();
        state.publish_checkout("other", &snapshot);
        assert!(!listener.has_changed().unwrap());
        state.publish_checkout("checkout", &snapshot);
        assert!(listener.has_changed().unwrap());
        listener.borrow_and_update();
        snapshot.fetched_at = IsoDateTime::now();
        state.publish_checkout("checkout", &snapshot);
        assert!(!listener.has_changed().unwrap());
        snapshot.branch = Some("next".into());
        state.publish_checkout("checkout", &snapshot);
        assert!(listener.has_changed().unwrap());
        let sender = first.tx.clone();
        drop((listener, first, second));
        assert!(sender.is_closed());
    }

    #[test]
    fn idle_backoff_caps_and_resets_on_change() {
        let mut delay = SNAPSHOT_CACHE_TTL;
        for seconds in [30, 60, 120, 240, 300, 300] {
            delay = poll_delay(false, delay);
            assert_eq!(delay.as_secs(), seconds);
        }
        assert_eq!(poll_delay(true, delay), SNAPSHOT_CACHE_TTL);
    }
}
