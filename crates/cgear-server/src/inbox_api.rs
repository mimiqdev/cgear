//! Global cross-project Pull Requests and Issues inbox HTTP endpoints.
//!
//! Aligned with upstream T3 Code (`apps/server/src/pullRequest/` and `apps/server/src/issue/`
//! at commit `739704f1`), reusing c-gear's existing GitHub (`gh`) and Forgejo forge clients and
//! enriching results with linked threads from `thread_pull_requests` and `thread_issues`.

use std::collections::HashMap;
use std::path::Path;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use cgear_contracts::{
    AuthScope, GlobalIssueEntry, GlobalIssueListResponse, GlobalPullRequestEntry,
    GlobalPullRequestListResponse, GlobalPullRequestListState, InboxLinkedThread,
    InboxProjectError, IsoDateTime, LinkPullRequestRequest, ProjectId, ProjectShell,
    PullRequestLinkSource, ThreadId,
};
use cgear_core::ProjectionStore;
use cgear_workspace::forge::{
    DEFAULT_PR_LIST_LIMIT, MAX_PR_LIST_LIMIT, detect_forge_remote, list_pull_requests_with_details,
    resolve_pull_request_target,
};
use cgear_workspace::forge_issues::{
    DEFAULT_ISSUE_LIST_LIMIT, IssueListState, MAX_ISSUE_LIST_LIMIT, list_issues,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::task::JoinSet;

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GlobalInboxQuery {
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

type LinkKey = (String, String, u64);

fn link_key(host: &str, repository: &str, number: u64) -> LinkKey {
    (
        host.trim().to_ascii_lowercase(),
        repository.trim().to_ascii_lowercase(),
        number,
    )
}

fn build_linked_threads_map(
    rows: Vec<(String, String, u64, InboxLinkedThread)>,
) -> HashMap<LinkKey, Vec<InboxLinkedThread>> {
    let mut map: HashMap<LinkKey, Vec<InboxLinkedThread>> = HashMap::new();
    for (host, repo, number, thread) in rows {
        let key = link_key(&host, &repo, number);
        let entry = map.entry(key).or_default();
        if !entry.iter().any(|existing| existing.thread_id == thread.thread_id) {
            entry.push(thread);
        }
    }
    map
}

fn resolve_target_projects(
    state: &AppState,
    project_id_filter: Option<&str>,
) -> Result<Vec<ProjectShell>, ApiError> {
    let trimmed = project_id_filter
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(raw_id) = trimmed {
        let pid = ProjectId::new(raw_id.to_owned());
        let project = state
            .orchestrator
            .get_project_shell(&pid)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found(format!("Project {pid} not found.")))?;
        if project.project_kind == cgear_contracts::ProjectKind::TopicScratch {
            return Err(ApiError::new(
                axum::http::StatusCode::FORBIDDEN,
                "topic_scratch_private",
                "Topic scratch projects cannot be queried via inbox endpoints.",
                false,
            ));
        }
        Ok(vec![project])
    } else {
        let db = state
            .orchestrator
            .db()
            .lock()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        ProjectionStore::list_projects(db.connection(), false)
            .map_err(|err| ApiError::internal(err.to_string()))
    }
}

pub(crate) async fn get_global_pull_requests(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<GlobalInboxQuery>,
) -> ApiResult<GlobalPullRequestListResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;

    let list_state = match query.state.as_deref() {
        Some(raw) if !raw.trim().is_empty() => GlobalPullRequestListState::parse(raw)
            .ok_or_else(|| {
                ApiError::bad_request(format!(
                    "Invalid pull request list state `{raw}`. Expected open, closed, merged, or all."
                ))
            })?,
        _ => GlobalPullRequestListState::Open,
    };

    let limit = query.limit.unwrap_or(DEFAULT_PR_LIST_LIMIT);
    if !(1..=MAX_PR_LIST_LIMIT).contains(&limit) {
        return Err(ApiError::bad_request(format!(
            "Parameter `limit` must be between 1 and {MAX_PR_LIST_LIMIT}."
        )));
    }

    let projects = resolve_target_projects(&state, query.project_id.as_deref())?;
    let linked_map = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        let rows = ProjectionStore::list_all_thread_pull_request_links(db.connection())
            .map_err(|err| ApiError::internal(err.to_string()))?;
        build_linked_threads_map(rows)
    };

    let search_query = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let mut join_set = JoinSet::new();
    for project in projects {
        let root = project.workspace_root.clone();
        let remote = match detect_forge_remote(&root) {
            Some(remote) => remote,
            None => continue,
        };
        let q = search_query.clone();
        join_set.spawn_blocking(move || {
            let result = list_pull_requests_with_details(&root, list_state, q.as_deref(), limit);
            (project, remote, result)
        });
    }

    let mut entries = Vec::new();
    let mut errors = Vec::new();
    let mut truncated = false;

    while let Some(joined) = join_set.join_next().await {
        let (project, remote, result) = match joined {
            Ok(tuple) => tuple,
            Err(err) => {
                errors.push(InboxProjectError {
                    project_id: ProjectId::new(""),
                    project_title: "unknown".to_owned(),
                    message: format!("Pull request fetch task failed: {err}"),
                });
                continue;
            }
        };
        match result {
            Ok((prs, proj_truncated)) => {
                if proj_truncated {
                    truncated = true;
                }
                let host = remote.host.to_ascii_lowercase();
                for pr in prs {
                    let key = link_key(&host, &pr.repo, pr.number);
                    let linked_threads = linked_map.get(&key).cloned().unwrap_or_default();
                    entries.push(GlobalPullRequestEntry {
                        project_id: project.id.clone(),
                        project_title: project.title.clone(),
                        forge: pr.forge,
                        host: host.clone(),
                        repository: pr.repo,
                        number: pr.number,
                        title: pr.title,
                        url: pr.url,
                        state: pr.state,
                        head_branch: pr.head_branch,
                        base_branch: pr.base_branch,
                        review_state: pr.review_state,
                        ci_status: pr.ci_status,
                        checks_passed: pr.checks_passed,
                        checks_failed: pr.checks_failed,
                        checks_pending: pr.checks_pending,
                        author: pr.author,
                        updated_at: pr.updated_at,
                        additions: pr.additions,
                        deletions: pr.deletions,
                        changed_files: pr.changed_files,
                        linked_threads,
                    });
                }
            }
            Err(err) => {
                errors.push(InboxProjectError {
                    project_id: project.id,
                    project_title: project.title,
                    message: err.to_string(),
                });
            }
        }
    }

    entries.sort_by(|a, b| {
        b.updated_at
            .as_deref()
            .unwrap_or("")
            .cmp(a.updated_at.as_deref().unwrap_or(""))
            .then_with(|| b.number.cmp(&a.number))
    });
    if entries.len() > limit {
        entries.truncate(limit);
        truncated = true;
    }

    Ok(Json(GlobalPullRequestListResponse {
        pull_requests: entries,
        errors,
        truncated,
    }))
}

pub(crate) async fn get_global_issues(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<GlobalInboxQuery>,
) -> ApiResult<GlobalIssueListResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;

    let list_state = match query.state.as_deref() {
        Some(raw) if !raw.trim().is_empty() => IssueListState::parse(raw)
            .map_err(|err| ApiError::bad_request(err.to_string()))?,
        _ => IssueListState::Open,
    };

    let limit = query.limit.unwrap_or(DEFAULT_ISSUE_LIST_LIMIT);
    if !(1..=MAX_ISSUE_LIST_LIMIT).contains(&limit) {
        return Err(ApiError::bad_request(format!(
            "Parameter `limit` must be between 1 and {MAX_ISSUE_LIST_LIMIT}."
        )));
    }

    let projects = resolve_target_projects(&state, query.project_id.as_deref())?;
    let linked_map = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        let rows = ProjectionStore::list_all_thread_issue_links(db.connection())
            .map_err(|err| ApiError::internal(err.to_string()))?;
        build_linked_threads_map(rows)
    };

    let search_query = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let mut join_set = JoinSet::new();
    for project in projects {
        let root = project.workspace_root.clone();
        if detect_forge_remote(&root).is_none() {
            continue;
        }
        let q = search_query.clone();
        join_set.spawn_blocking(move || {
            let result = list_issues(&root, list_state, q.as_deref(), limit);
            (project, result)
        });
    }

    let mut entries = Vec::new();
    let mut errors = Vec::new();
    let mut truncated = false;

    while let Some(joined) = join_set.join_next().await {
        let (project, result) = match joined {
            Ok(tuple) => tuple,
            Err(err) => {
                errors.push(InboxProjectError {
                    project_id: ProjectId::new(""),
                    project_title: "unknown".to_owned(),
                    message: format!("Issue fetch task failed: {err}"),
                });
                continue;
            }
        };
        match result {
            Ok(response) => {
                if response.truncated {
                    truncated = true;
                }
                for issue in response.issues {
                    let key = link_key(&issue.host, &issue.repository, issue.number);
                    let linked_threads = linked_map.get(&key).cloned().unwrap_or_default();
                    entries.push(GlobalIssueEntry {
                        project_id: project.id.clone(),
                        project_title: project.title.clone(),
                        forge: issue.forge,
                        host: issue.host,
                        repository: issue.repository,
                        number: issue.number,
                        url: issue.url,
                        display_key: issue.display_key,
                        title: issue.title,
                        state: issue.state,
                        labels: issue.labels,
                        assignees: issue.assignees,
                        author: issue.author,
                        updated_at: issue.updated_at,
                        comment_count: issue.comment_count,
                        linked_threads,
                    });
                }
            }
            Err(err) => {
                errors.push(InboxProjectError {
                    project_id: project.id,
                    project_title: project.title,
                    message: err.to_string(),
                });
            }
        }
    }

    entries.sort_by(|a, b| {
        b.updated_at
            .as_str()
            .cmp(a.updated_at.as_str())
            .then_with(|| b.number.cmp(&a.number))
    });
    if entries.len() > limit {
        entries.truncate(limit);
        truncated = true;
    }

    Ok(Json(GlobalIssueListResponse {
        issues: entries,
        errors,
        truncated,
    }))
}

pub(crate) async fn post_thread_pull_request_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(thread_id): AxumPath<String>,
    body: Bytes,
) -> ApiResult<Value> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let req: LinkPullRequestRequest = if body.is_empty() {
        LinkPullRequestRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|err| ApiError::bad_request(format!("Invalid JSON body: {err}")))?
    };

    let tid = ThreadId::new(thread_id);
    let thread = state
        .orchestrator
        .get_thread_shell(&tid)
        .map_err(|err| ApiError::internal(err.to_string()))?
        .ok_or_else(|| ApiError::not_found(format!("Thread {tid} not found.")))?;
    if thread.link_origin.as_ref().is_some_and(|link| link.fenced) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Pull request link operations are not allowed on fenced peer links.",
            false,
        ));
    }

    let root = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .expect("database mutex poisoned");
        ProjectionStore::resolve_effective_project(db.connection(), &thread)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map(|project| project.workspace_root)
    };

    let target = resolve_pull_request_target(
        root.as_deref().map(Path::new),
        req.url.as_deref(),
        req.repository.as_deref(),
        req.number,
        req.host.as_deref(),
    )
    .map_err(|err| ApiError::bad_request(err.to_string()))?;

    let now = IsoDateTime::now();
    let (saved, already_linked) = {
        let db = state
            .orchestrator
            .db()
            .lock()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        ProjectionStore::upsert_thread_pull_request(
            db.connection(),
            &tid,
            &target.host,
            &target.repository,
            target.number,
            &target.url,
            PullRequestLinkSource::Manual,
            &now,
            None,
        )
        .map_err(|err| ApiError::internal(err.to_string()))?
    };
    let _ = state.orchestrator.broadcast_thread_updated(&tid);

    Ok(Json(json!({
        "pullRequest": saved,
        "alreadyLinked": already_linked,
    })))
}
