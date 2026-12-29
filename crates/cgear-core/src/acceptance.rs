//! Acceptance of delegated results, kept apart from execution and delivery.
//!
//! A delegation may declare a [`DelegatedAcceptancePolicy`]. Its Worker then submits an
//! evidence envelope through the run's structured-output channel; the server checks the
//! cited paths and commits against that run's checkpoint and records the outcome as
//! [`DelegatedEvidence`]. Only the actor the policy names can record a decision, and a
//! decision must name the exact run and checkpoint revision the evidence was checked at.
//! Reading, claiming or acknowledging a result never touches any of this.

use cgear_contracts::{
    DelegatedAcceptance, DelegatedAcceptanceDecision, DelegatedAcceptancePolicy,
    DelegatedAcceptanceState, DelegatedAcceptor, DelegatedEvidence, DelegatedEvidenceCheck,
    DelegatedEvidenceRef, DelegatedReviewTarget, DelegatedTaskRecord, IsoDateTime, RunId,
    RunStatus,
};
use serde_json::{Value, json};

const MAX_ITEMS: usize = 50;
const MAX_PATH_BYTES: usize = 512;
const MAX_CRITERION_CHARS: usize = 1000;
const MAX_NOTE_CHARS: usize = 2000;
const MAX_CHECK_OUTPUT_CHARS: usize = 4000;

/// What the server looked up in a Worker run's checkpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EvidenceLookup {
    /// Presence of each requested path and commit, in request order.
    Checked {
        revision: String,
        paths: Vec<bool>,
        commits: Vec<bool>,
    },
    Unavailable(String),
}

/// Rejects policies the server cannot check or present.
pub fn validate_policy(policy: &DelegatedAcceptancePolicy) -> Result<(), String> {
    if let Some(schema) = &policy.result_schema {
        crate::run_output::validate_output_schema(schema)
            .map_err(|e| format!("acceptance.resultSchema: {e}"))?;
    }
    if policy.required_artifacts.len() > MAX_ITEMS {
        return Err(format!("acceptance.requiredArtifacts allows at most {MAX_ITEMS} paths."));
    }
    for path in &policy.required_artifacts {
        if !is_workspace_path(path) {
            return Err(format!(
                "acceptance.requiredArtifacts: `{path}` must be a workspace-relative path without `..`."
            ));
        }
    }
    if policy.criteria.len() > MAX_ITEMS {
        return Err(format!("acceptance.criteria allows at most {MAX_ITEMS} entries."));
    }
    if policy
        .criteria
        .iter()
        .any(|c| c.trim().is_empty() || c.chars().count() > MAX_CRITERION_CHARS)
    {
        return Err(format!(
            "acceptance.criteria entries must be non-empty and at most {MAX_CRITERION_CHARS} characters."
        ));
    }
    if policy.from_request.len() > MAX_ITEMS {
        return Err(format!("acceptance.fromRequest allows at most {MAX_ITEMS} quotes."));
    }
    if policy
        .from_request
        .iter()
        .any(|c| c.quote.trim().is_empty() || c.quote.chars().count() > MAX_CRITERION_CHARS)
    {
        return Err(format!(
            "acceptance.fromRequest quotes must be non-empty and at most {MAX_CRITERION_CHARS} characters."
        ));
    }
    if let Some(waive) = &policy.waive
        && (waive.reason.trim().is_empty() || waive.reason.chars().count() > MAX_NOTE_CHARS)
    {
        return Err(format!(
            "acceptance.waive.reason must be non-empty and at most {MAX_NOTE_CHARS} characters."
        ));
    }
    crate::run_output::validate_output_schema(&evidence_output_schema(policy))
        .map_err(|e| format!("acceptance: {e}"))
}

fn is_workspace_path(path: &str) -> bool {
    !path.trim().is_empty()
        && path.len() <= MAX_PATH_BYTES
        && !path.starts_with('/')
        && !path.starts_with('-')
        && !path.contains('\\')
        && !path.contains('\0')
        && path.split('/').all(|seg| seg != "..")
}

fn is_commit_ref(sha: &str) -> bool {
    (7..=64).contains(&sha.len()) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Structured output a Worker under `policy` submits with `cgear_submit_output`.
pub fn evidence_output_schema(policy: &DelegatedAcceptancePolicy) -> Value {
    let mut description = String::from(
        "Evidence for this delegated result. The server checks every path and commit you list against the workspace when this turn ends; list only what exists. Put anything you did not verify in `unverified`.",
    );
    if !policy.required_artifacts.is_empty() {
        description.push_str(" Required artifacts: ");
        description.push_str(&policy.required_artifacts.join(", "));
        description.push('.');
    }
    if !policy.criteria.is_empty() {
        description.push_str(" Acceptance criteria: ");
        description.push_str(&policy.criteria.join("; "));
        description.push('.');
    }
    if !policy.from_request.is_empty() {
        description.push_str(" The user's own requirements: ");
        let quotes: Vec<String> =
            policy.from_request.iter().map(|c| format!("\"{}\"", c.quote.trim())).collect();
        description.push_str(&quotes.join("; "));
        description.push('.');
    }
    let string_list = |desc: &str| {
        json!({ "type": "array", "maxItems": MAX_ITEMS, "items": { "type": "string" }, "description": desc })
    };
    let mut required = vec![json!("evidence")];
    let mut properties = serde_json::Map::new();
    if let Some(schema) = &policy.result_schema {
        required.insert(0, json!("result"));
        properties.insert("result".into(), schema.clone());
    }
    properties.insert(
        "evidence".into(),
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "artifacts": string_list("Workspace-relative paths you produced or changed."),
                "commits": string_list("Commit SHAs that hold the work."),
                "checks": {
                    "type": "array",
                    "maxItems": MAX_ITEMS,
                    "description": "Checks you ran, such as tests or builds, with their exit codes.",
                    "items": {
                        "type": "object",
                        "required": ["name"],
                        "additionalProperties": false,
                        "properties": {
                            "name": { "type": "string" },
                            "command": { "type": "string" },
                            "exitCode": { "type": "integer" },
                            "output": { "type": "string", "maxLength": MAX_CHECK_OUTPUT_CHARS }
                        }
                    }
                },
                "unverified": string_list("Work you did not verify.")
            }
        }),
    );
    json!({
        "type": "object",
        "description": description,
        "required": required,
        "properties": properties,
        "additionalProperties": false
    })
}

/// Structured output a blind review task submits as its verdict on `target`.
pub fn review_output_schema(target: &DelegatedReviewTarget) -> Value {
    let revision = target.revision.as_deref().unwrap_or("unavailable");
    json!({
        "type": "object",
        "description": format!(
            "Your verdict on delegated task {} (Worker run {}, checkpoint revision {revision}). Accept only if the work meets every requirement in your task.",
            target.task_id, target.child_run_id
        ),
        "required": ["verdict"],
        "properties": {
            "verdict": { "type": "string", "enum": ["accepted", "changes_requested", "blocked"] },
            "note": { "type": "string", "maxLength": MAX_NOTE_CHARS }
        },
        "additionalProperties": false
    })
}

/// A new pending acceptance record for `policy`.
pub fn pending(policy: DelegatedAcceptancePolicy) -> DelegatedAcceptance {
    DelegatedAcceptance {
        policy,
        state: DelegatedAcceptanceState::Pending,
        evidence: None,
        decision: None,
        reviewer_task_id: None,
    }
}

/// Paths and commits to look up for `output`: required artifacts first, then reported ones.
pub fn lookup_request(
    policy: &DelegatedAcceptancePolicy,
    output: Option<&Value>,
) -> (Vec<String>, Vec<String>) {
    let reported = Submission::parse(output);
    let mut paths: Vec<String> = policy.required_artifacts.clone();
    for path in reported.artifacts {
        if is_workspace_path(&path) && !paths.contains(&path) {
            paths.push(path);
        }
    }
    let commits = reported.commits.into_iter().filter(|c| is_commit_ref(c)).collect();
    (paths, commits)
}

#[derive(Default)]
struct Submission {
    submitted: bool,
    result: Option<Value>,
    artifacts: Vec<String>,
    commits: Vec<String>,
    checks: Vec<DelegatedEvidenceCheck>,
    unverified: Vec<String>,
}

impl Submission {
    fn parse(output: Option<&Value>) -> Self {
        let Some(output) = output.and_then(Value::as_object) else {
            return Self::default();
        };
        let evidence = output.get("evidence").and_then(Value::as_object);
        let strings = |key: &str| -> Vec<String> {
            let mut out: Vec<String> = Vec::new();
            for s in evidence
                .and_then(|e| e.get(key))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(MAX_ITEMS)
            {
                if !out.iter().any(|existing| existing == s) {
                    out.push(s.to_owned());
                }
            }
            out
        };
        let checks = evidence
            .and_then(|e| e.get("checks"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .take(MAX_ITEMS)
            .filter_map(|c| {
                Some(DelegatedEvidenceCheck {
                    name: c.get("name")?.as_str()?.to_owned(),
                    command: c.get("command").and_then(Value::as_str).map(str::to_owned),
                    exit_code: c.get("exitCode").and_then(Value::as_i64),
                    output: c
                        .get("output")
                        .and_then(Value::as_str)
                        .map(|s| s.chars().take(MAX_CHECK_OUTPUT_CHARS).collect()),
                })
            })
            .collect();
        Self {
            submitted: evidence.is_some(),
            result: output.get("result").cloned(),
            artifacts: strings("artifacts"),
            commits: strings("commits"),
            checks,
            unverified: strings("unverified"),
        }
    }
}

/// Evidence for `child_run_id` from its submitted `output` and what the server found.
pub fn build_evidence(
    policy: &DelegatedAcceptancePolicy,
    child_run_id: &RunId,
    output: Option<&Value>,
    lookup: &EvidenceLookup,
    now: &IsoDateTime,
) -> DelegatedEvidence {
    let submission = Submission::parse(output);
    let (requested_paths, requested_commits) = lookup_request(policy, output);
    let (revision, unavailable_reason, path_found, commit_found) = match lookup {
        EvidenceLookup::Checked { revision, paths, commits } => {
            (Some(revision.clone()), None, Some(paths), Some(commits))
        }
        EvidenceLookup::Unavailable(reason) => (None, Some(reason.clone()), None, None),
    };
    let found = |list: Option<&Vec<bool>>, requested: &[String], item: &str| -> Option<bool> {
        let list = list?;
        match requested.iter().position(|r| r == item) {
            Some(idx) => list.get(idx).copied(),
            // Requested only when well formed, so a malformed reference cannot exist.
            None => Some(false),
        }
    };

    let mut missing = Vec::new();
    if !submission.submitted {
        missing.push("The Worker did not submit evidence with cgear_submit_output.".to_owned());
    } else if policy.result_schema.is_some() && submission.result.is_none() {
        missing.push("The Worker did not submit the required result.".to_owned());
    }

    let mut artifacts = Vec::new();
    for path in &policy.required_artifacts {
        let present = found(path_found, &requested_paths, path);
        match present {
            Some(true) => {}
            Some(false) => missing.push(format!("Required artifact `{path}` does not exist in the result.")),
            None => missing.push(format!(
                "Required artifact `{path}` could not be checked: {}.",
                unavailable_reason.as_deref().unwrap_or("no checkpoint")
            )),
        }
        artifacts.push(DelegatedEvidenceRef { reference: path.clone(), required: true, present });
    }
    for path in &submission.artifacts {
        if policy.required_artifacts.contains(path) {
            continue;
        }
        let present = found(path_found, &requested_paths, path);
        if present == Some(false) {
            missing.push(format!("Reported artifact `{path}` does not exist in the result."));
        }
        artifacts.push(DelegatedEvidenceRef { reference: path.clone(), required: false, present });
    }
    let commits = submission
        .commits
        .iter()
        .map(|sha| {
            let present = found(commit_found, &requested_commits, sha);
            if present == Some(false) {
                missing.push(format!("Reported commit `{sha}` does not exist in the repository."));
            }
            DelegatedEvidenceRef { reference: sha.clone(), required: false, present }
        })
        .collect();
    for check in &submission.checks {
        if let Some(code) = check.exit_code.filter(|code| *code != 0) {
            missing.push(format!("Check `{}` failed with exit code {code}.", check.name));
        }
    }

    DelegatedEvidence {
        child_run_id: child_run_id.clone(),
        revision,
        unavailable_reason,
        submitted: submission.submitted,
        result: submission.result,
        artifacts,
        commits,
        checks: submission.checks,
        unverified: submission.unverified,
        missing,
        recorded_at: now.clone(),
    }
}

/// Parses a blind reviewer's submitted verdict.
pub fn parse_review_verdict(output: Option<&Value>) -> Option<(DelegatedAcceptanceState, Option<String>)> {
    let output = output?;
    let state = match output.get("verdict")?.as_str()? {
        "accepted" => DelegatedAcceptanceState::Accepted,
        "changes_requested" => DelegatedAcceptanceState::ChangesRequested,
        "blocked" => DelegatedAcceptanceState::Blocked,
        _ => return None,
    };
    let note = output.get("note").and_then(Value::as_str).map(str::to_owned);
    Some((state, note))
}

fn acceptor_label(actor: DelegatedAcceptor) -> &'static str {
    match actor {
        DelegatedAcceptor::Lead => "the Lead",
        DelegatedAcceptor::User => "the user",
        DelegatedAcceptor::Reviewer => "the assigned reviewer",
    }
}

/// Records `state` on `task` for the result `child_run_id` at `revision`. The caller has
/// already authenticated `actor`; this checks that the policy allows it and that the
/// decision names the task's current result and the revision its evidence was checked at.
pub fn apply_decision(
    task: &mut DelegatedTaskRecord,
    actor: DelegatedAcceptor,
    child_run_id: &RunId,
    revision: Option<&str>,
    state: DelegatedAcceptanceState,
    note: Option<String>,
    now: &IsoDateTime,
) -> Result<(), String> {
    let task_id = task.task_id.clone();
    let task_status = task.status;
    let current_run = task.child_run_id.clone();
    let Some(acceptance) = task.acceptance.as_mut() else {
        return Err(format!("Delegated task {task_id} has no acceptance policy."));
    };
    if actor != acceptance.policy.acceptor {
        return Err(format!(
            "Only {} can record acceptance for delegated task {task_id}.",
            acceptor_label(acceptance.policy.acceptor)
        ));
    }
    if state == DelegatedAcceptanceState::Pending {
        return Err("A decision must be accepted, changes_requested or blocked.".to_owned());
    }
    if note.as_ref().is_some_and(|n| n.chars().count() > MAX_NOTE_CHARS) {
        return Err(format!("The note allows at most {MAX_NOTE_CHARS} characters."));
    }
    if current_run.as_ref() != Some(child_run_id) {
        return Err(format!(
            "Stale decision: it names Worker run {child_run_id}, but the task's result is from run {}.",
            current_run.as_ref().map_or("none", RunId::as_str)
        ));
    }
    if !task_status.is_terminal() {
        return Err(format!("Delegated task {task_id} has not finished yet."));
    }
    let evidence = acceptance.evidence.clone().filter(|e| &e.child_run_id == child_run_id);
    if let Some(evidence) = &evidence
        && revision.is_some()
        && evidence.revision.as_deref() != revision
    {
        return Err(format!(
            "Stale decision: it names revision {}, but the evidence was checked at revision {}.",
            revision.unwrap_or("none"),
            evidence.revision.as_deref().unwrap_or("none")
        ));
    }
    if state == DelegatedAcceptanceState::Accepted {
        if task_status != RunStatus::Completed {
            return Err(format!("Delegated task {task_id} did not complete, so it cannot be accepted."));
        }
        let Some(evidence) = &evidence else {
            return Err(format!(
                "Evidence for run {child_run_id} is still being checked. Try again shortly."
            ));
        };
        if evidence.revision.as_deref() != revision {
            return Err(format!(
                "Accepting needs the revision the evidence was checked at ({}).",
                evidence.revision.as_deref().unwrap_or("none")
            ));
        }
        if !evidence.missing.is_empty() {
            return Err(format!(
                "Cannot accept: {}",
                evidence.missing.join(" ")
            ));
        }
    }
    acceptance.state = state;
    acceptance.decision = Some(DelegatedAcceptanceDecision {
        state,
        actor,
        child_run_id: child_run_id.clone(),
        revision: evidence.and_then(|e| e.revision.clone()),
        note,
        decided_at: now.clone(),
    });
    Ok(())
}
