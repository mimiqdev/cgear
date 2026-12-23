//! Execute Git phases in order. A retry must name the already committed HEAD.
use crate::{forge, vcs};
use anyhow::{Result, bail, ensure};
use cgear_contracts::{
    GitActionErrorKind, GitHookProgress, GitResumeStep, GitStackedAction, GitStackedActionRequest,
    GitStackedActionResult, GitStackedStepResult, PullRequestCreateRequest, PullRequestState,
};
use std::path::Path;

fn guard(root: &Path, branch: Option<&str>, commit: Option<&str>) -> Result<()> {
    let current = vcs::current_branch(root);
    ensure!(
        current.as_deref() == branch,
        "Branch changed. Expected {}, found {}. Refresh and review changes.",
        branch.unwrap_or("detached HEAD"),
        current.as_deref().unwrap_or("detached HEAD")
    );
    if let Some(sha) = commit {
        ensure!(
            vcs::current_head(root).as_deref() == Some(sha),
            "HEAD changed. Review the current commit before continuing."
        );
    }
    Ok(())
}

fn success(result: &mut GitStackedActionResult, step: &str, summary: String) {
    result.steps.push(GitStackedStepResult {
        step: step.into(),
        ok: true,
        summary,
        stderr: None,
        error_kind: None,
    });
}

pub fn run(root: &Path, req: GitStackedActionRequest) -> GitStackedActionResult {
    run_with_progress(root, req, |_, _| {})
}

pub fn run_with_progress(
    root: &Path,
    req: GitStackedActionRequest,
    mut report: impl FnMut(&'static str, Option<GitHookProgress>),
) -> GitStackedActionResult {
    report("prepare", None);
    let branch = vcs::current_branch(root);
    let mut result = GitStackedActionResult {
        branch: branch.clone(),
        ok: false,
        commit: None,
        steps: vec![],
        pull_request: None,
        error_kind: None,
        error: None,
    };
    let mut phase = "prepare";
    let execute = || -> Result<()> {
        let mut expected = req.expected_branch.as_deref().or(branch.as_deref());
        let created;
        guard(root, expected, None)?;
        ensure!(
            req.feature_branch || req.action == GitStackedAction::Commit || branch.is_some(),
            "Cannot push from detached HEAD."
        );
        ensure!(req.file_paths.is_none() || (!req.stage_all && req.resume.is_none()),
            "File selection cannot be used with stage all or retry.");
        if let Some(resume) = &req.resume {
            ensure!(
                !req.feature_branch && !req.stage_all && req.expected_branch.is_some(),
                "Retry requires the original branch and must not stage changes."
            );
            ensure!(
                match resume.step {
                    GitResumeStep::Push => req.action != GitStackedAction::Commit,
                    GitResumeStep::PullRequest => req.action == GitStackedAction::CommitPushPr,
                },
                "Invalid retry step for this action."
            );
            guard(root, expected, Some(&resume.commit))?;
            result.commit = Some(resume.commit.clone());
        } else {
            ensure!(!req.message.trim().is_empty(), "Enter a commit message.");
            let selection = req.file_paths.as_deref().map(|paths| {
                crate::commit_selection::Selection::read(root, paths)
            }).transpose()?;
            if req.feature_branch {
                ensure!(req.expected_branch.as_deref() == branch.as_deref(), "Review the starting branch before continuing.");
                phase = "branch";
                report(phase, None);
                created = match crate::feature_branch::checkout(root, expected, req.message.trim(), req.stage_all || selection.is_some()) {
                    Ok(name) => name,
                    Err(error) => {
                        result.branch = vcs::current_branch(root);
                        return Err(error);
                    }
                };
                result.branch = Some(created.clone());
                expected = Some(&created);
                success(&mut result, phase, format!("Checked out {created}."));
            }
            if req.stage_all {
                phase = "stage";
                report(phase, None);
                vcs::git_stage_all(root)?;
                success(&mut result, phase, "Staged all changes.".into());
            }
            phase = "commit";
            report(phase, None);
            let index = req.file_paths.as_deref().zip(selection.as_ref())
                .map(|(paths, plan)| crate::commit_selection::Index::prepare(root, paths, plan))
                .transpose()?;
            guard(root, expected, None)?;
            let committed = vcs::commit_with(root, &req.message, index.as_ref().zip(selection.as_ref()), |command| {
                if req.action_id.is_some() {
                    crate::git_progress::run(command, |event| report("commit", Some(event)))
                } else {
                    Ok(command.output()?)
                }
            })?;
            if let Some(index) = index {
                index.publish()?;
            }
            success(
                &mut result,
                phase,
                format!("Committed {}", committed.summary),
            );
            result.commit = Some(committed.commit_sha);
        }
        if req.action == GitStackedAction::Commit {
            return Ok(());
        }
        if !matches!(
            req.resume.as_ref().map(|r| r.step),
            Some(GitResumeStep::PullRequest)
        ) {
            phase = "push";
            report(phase, None);
            guard(root, expected, result.commit.as_deref())?;
            let pr_head = if req.action == GitStackedAction::CommitPushPr { expected } else { None };
            let mut pushed = vcs::push_branch(root, req.feature_branch, pr_head)?;
            if pr_head.is_none() && !req.feature_branch && !pushed.ok && pushed.error_kind == Some(GitActionErrorKind::NoUpstream) {
                guard(root, expected, result.commit.as_deref())?;
                pushed = vcs::git_push(root, true)?;
            }
            if !pushed.ok {
                result.error_kind = pushed.error_kind;
                bail!(
                    "{}",
                    if pushed.stderr.is_empty() {
                        pushed.summary
                    } else {
                        pushed.stderr
                    }
                );
            }
            success(&mut result, phase, pushed.summary);
        }
        if req.action == GitStackedAction::CommitPush {
            return Ok(());
        }
        phase = "pull_request";
        report(phase, None);
        guard(root, expected, result.commit.as_deref())?;
        if req.resume.is_some() {
            let snapshot = forge::get_branch_pull_request(root, expected);
            if let Some(error) = snapshot.error {
                bail!("{error}");
            }
            if let Some(pr) = snapshot.pull_request
                && matches!(pr.state, PullRequestState::Open | PullRequestState::Draft)
            {
                ensure!(
                    Some(pr.head_branch.as_str()) == expected
                        && req
                            .pr_base
                            .as_deref()
                            .is_none_or(|base| base == pr.base_branch),
                    "Existing pull request has a different head or base. Review it before retrying."
                );
                success(
                    &mut result,
                    phase,
                    format!("Found existing PR #{}", pr.number),
                );
                result.pull_request = Some(pr);
                return Ok(());
            }
            guard(root, expected, result.commit.as_deref())?;
        }
        let title = req
            .pr_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| req.message.trim().lines().next().unwrap_or("Pull request"));
        let pr = forge::create_pull_request(
            root,
            &PullRequestCreateRequest {
                title: title.to_owned(),
                body: req.pr_body,
                base: req.pr_base,
                head: expected.map(str::to_owned),
                draft: req.draft.unwrap_or(false),
            },
        )?;
        success(
            &mut result,
            phase,
            format!("Created PR #{}: {}", pr.number, pr.title),
        );
        result.pull_request = Some(pr);
        Ok(())
    };
    match execute() {
        Ok(()) => result.ok = true,
        Err(error) => {
            let message = error.to_string();
            let kind = result
                .error_kind
                .unwrap_or_else(|| vcs::classify_git_error(&message));
            result.error_kind = Some(kind);
            result.error = Some(message.clone());
            result.steps.push(GitStackedStepResult {
                step: phase.into(),
                ok: false,
                summary: format!("{phase} failed"),
                stderr: Some(message),
                error_kind: Some(kind),
            });
        }
    }
    result
}
