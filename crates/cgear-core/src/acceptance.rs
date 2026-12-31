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
    DelegatedEvidenceRef, DelegatedReviewTarget, DelegatedReworkAttemptSummary,
    DelegatedReworkState, DelegatedReworkStopReason, DelegatedTaskId, DelegatedTaskRecord,
    IsoDateTime, RunId, RunStatus,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

const MAX_ITEMS: usize = 50;
const MAX_PATH_BYTES: usize = 512;
const MAX_CRITERION_CHARS: usize = 1000;
const MAX_NOTE_CHARS: usize = 2000;
const MAX_CHECK_OUTPUT_CHARS: usize = 4000;
const MAX_FAILURE_SIG_CHARS: usize = 500;
const MAX_REWORK_HISTORY: usize = 20;

/// Default rework cap (excluding the initial attempt) when neither the policy nor a
/// Topic's `max_auto_turns_per_human_turn` supplies one.
pub const DEFAULT_MAX_REWORK_ATTEMPTS: u32 = 3;
/// Upper bound accepted for `acceptance.maxReworkAttempts`.
pub const MAX_REWORK_ATTEMPTS: u32 = 100;
/// Consecutive identical unresolved progress fingerprints required to halt rework early.
/// With `2`, attempt N matching attempt N-1 sets `no_progress_streak = 1` (warning/tracking);
/// a third consecutive identical unresolved attempt (`streak == 2`) triggers `NoProgress`.
pub const NO_PROGRESS_STREAK_LIMIT: u32 = 2;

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
    if let Some(max_rework) = policy.max_rework_attempts
        && max_rework > MAX_REWORK_ATTEMPTS
    {
        return Err(format!(
            "acceptance.maxReworkAttempts must be at most {MAX_REWORK_ATTEMPTS}."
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

/// Builds the initial rework state for attempt 1 of a logical task chain.
pub fn initial_rework(
    task_id: &DelegatedTaskId,
    policy: &DelegatedAcceptancePolicy,
    topic_max_auto_turns: Option<u32>,
) -> DelegatedReworkState {
    let max_rework_attempts = policy
        .max_rework_attempts
        .or_else(|| topic_max_auto_turns.filter(|n| *n > 0).map(|n| n.min(MAX_REWORK_ATTEMPTS)))
        .unwrap_or(DEFAULT_MAX_REWORK_ATTEMPTS);
    DelegatedReworkState {
        logical_task_id: task_id.clone(),
        attempt: 1,
        rework_attempts_used: 0,
        max_rework_attempts,
        no_progress_streak: 0,
        stop_reason: None,
        history: Vec::new(),
    }
}

/// Validates and advances rework state for a follow-up task in the same logical chain.
/// A follow-up can tighten `maxReworkAttempts` but can never raise the chain cap or
/// bypass a halted chain.
pub fn next_rework(
    prior: &DelegatedReworkState,
    policy: &DelegatedAcceptancePolicy,
) -> Result<DelegatedReworkState, String> {
    if let Some(reason) = prior.stop_reason {
        return Err(rework_halted_error(prior, reason));
    }
    let effective_max = policy
        .max_rework_attempts
        .map_or(prior.max_rework_attempts, |cap| cap.min(prior.max_rework_attempts));
    let next_attempt = prior.attempt.saturating_add(1);
    let next_rework_used = next_attempt.saturating_sub(1);
    if next_rework_used > effective_max {
        let mut exhausted = prior.clone();
        exhausted.max_rework_attempts = effective_max;
        return Err(rework_halted_error(
            &exhausted,
            DelegatedReworkStopReason::BudgetExhausted,
        ));
    }
    Ok(DelegatedReworkState {
        logical_task_id: prior.logical_task_id.clone(),
        attempt: next_attempt,
        rework_attempts_used: next_rework_used,
        max_rework_attempts: effective_max,
        no_progress_streak: prior.no_progress_streak,
        stop_reason: None,
        history: prior.history.clone(),
    })
}

/// Human-readable error explaining why automated rework cannot continue.
pub fn rework_halted_error(
    rework: &DelegatedReworkState,
    reason: DelegatedReworkStopReason,
) -> String {
    match reason {
        DelegatedReworkStopReason::BudgetExhausted => format!(
            "Rework budget exhausted for logical task {} ({}/{} rework attempts used, {} attempts total). A human decision is required before dispatching further work.",
            rework.logical_task_id,
            rework.rework_attempts_used,
            rework.max_rework_attempts,
            rework.attempt,
        ),
        DelegatedReworkStopReason::NoProgress => format!(
            "Automatic rework stopped for logical task {}: repeated non-progress detected ({} consecutive repeat attempts without advancing, {}/{} reworks used). A human decision is required before dispatching further work.",
            rework.logical_task_id,
            rework.no_progress_streak,
            rework.rework_attempts_used,
            rework.max_rework_attempts,
        ),
    }
}

/// A new pending acceptance record for `policy` and its rework chain state.
pub fn pending(
    policy: DelegatedAcceptancePolicy,
    rework: Option<DelegatedReworkState>,
) -> DelegatedAcceptance {
    DelegatedAcceptance {
        policy,
        state: DelegatedAcceptanceState::Pending,
        evidence: None,
        decision: None,
        reviewer_task_id: None,
        rework,
    }
}

fn canonical_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted = Map::new();
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_unstable();
            for key in keys {
                if let Some(v) = map.get(key) {
                    sorted.insert(key.to_owned(), canonical_json(v));
                }
            }
            Value::Object(sorted)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical_json).collect()),
        other => other.clone(),
    }
}

fn sorted_unique(items: &[String]) -> Vec<String> {
    let mut out: Vec<String> = items.iter().map(|s| s.trim().to_owned()).collect();
    out.sort_unstable();
    out.dedup();
    out
}

fn sha256_hex(payload: &Value) -> String {
    let encoded = serde_json::to_vec(payload).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&encoded);
    hex::encode(hasher.finalize())
}

fn match_iso_timestamp_len(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 19 {
        return None;
    }
    let digits = |range: std::ops::Range<usize>| {
        bytes[range].iter().all(u8::is_ascii_digit)
    };
    if !(digits(0..4)
        && bytes[4] == b'-'
        && digits(5..7)
        && bytes[7] == b'-'
        && digits(8..10)
        && matches!(bytes[10], b'T' | b't' | b' ')
        && digits(11..13)
        && bytes[13] == b':'
        && digits(14..16)
        && bytes[16] == b':'
        && digits(17..19))
    {
        return None;
    }
    let mut len = 19;
    if bytes.get(len) == Some(&b'.') {
        let frac_start = len + 1;
        let mut frac_end = frac_start;
        while bytes.get(frac_end).is_some_and(u8::is_ascii_digit) {
            frac_end += 1;
        }
        if frac_end > frac_start {
            len = frac_end;
        }
    }
    if matches!(bytes.get(len), Some(b'Z' | b'z')) {
        len += 1;
    } else if matches!(bytes.get(len), Some(b'+' | b'-')) {
        if bytes.len() >= len + 6
            && digits(len + 1..len + 3)
            && bytes[len + 3] == b':'
            && digits(len + 4..len + 6)
        {
            len += 6;
        } else if bytes.len() >= len + 5 && digits(len + 1..len + 5) {
            len += 5;
        }
    }
    if bytes.get(len).is_some_and(u8::is_ascii_alphanumeric) {
        return None;
    }
    Some(len)
}

fn is_uuid_prefix(bytes: &[u8]) -> bool {
    if bytes.len() < 36 {
        return false;
    }
    if bytes.get(36).is_some_and(u8::is_ascii_hexdigit) {
        return false;
    }
    for (idx, b) in bytes[..36].iter().enumerate() {
        let is_dash = matches!(idx, 8 | 13 | 18 | 23);
        if is_dash {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn normalize_volatile_tokens(message: &str) -> String {
    let bytes = message.as_bytes();
    let mut out = String::with_capacity(message.len());
    let mut i = 0;
    while i < bytes.len() {
        let prev_byte = if i == 0 { None } else { bytes.get(i - 1) };
        if !prev_byte.is_some_and(u8::is_ascii_digit)
            && let Some(ts_len) = match_iso_timestamp_len(&bytes[i..])
        {
            out.push_str("<ts>");
            i += ts_len;
            continue;
        }
        if !prev_byte.is_some_and(u8::is_ascii_hexdigit) && is_uuid_prefix(&bytes[i..]) {
            out.push_str("<uuid>");
            i += 36;
            continue;
        }
        let ch = message[i..].chars().next().expect("valid utf-8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn normalize_failure_signature(status: RunStatus, message: &str) -> String {
    let normalized = normalize_volatile_tokens(message);
    let collapsed = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    let clipped: String = collapsed.chars().take(MAX_FAILURE_SIG_CHARS).collect();
    format!("{status:?}:{clipped}").to_ascii_lowercase()
}

/// Deterministic progress fingerprint for a completed run's checked evidence.
/// Deliberately excludes `child_run_id`, timestamps, and free-form summary prose.
pub fn evidence_fingerprint(evidence: &DelegatedEvidence) -> String {
    let missing = sorted_unique(&evidence.missing);
    let unverified = sorted_unique(&evidence.unverified);
    let mut commits: Vec<(String, Option<bool>)> = evidence
        .commits
        .iter()
        .map(|c| (c.reference.clone(), c.present))
        .collect();
    commits.sort();
    let mut failing_checks: Vec<(String, Option<i64>)> = evidence
        .checks
        .iter()
        .filter(|c| c.exit_code != Some(0))
        .map(|c| (c.name.clone(), c.exit_code))
        .collect();
    failing_checks.sort();
    let payload = json!({
        "kind": "evidence",
        "revision": evidence.revision,
        "unavailableReason": evidence.unavailable_reason,
        "missing": missing,
        "unverified": unverified,
        "commits": commits,
        "failingChecks": failing_checks,
        "result": evidence.result.as_ref().map(canonical_json),
    });
    sha256_hex(&payload)
}

/// Deterministic progress fingerprint for a failed, interrupted, or cancelled Worker run.
pub fn failure_fingerprint(status: RunStatus, message: &str) -> String {
    let payload = json!({
        "kind": "terminal_error",
        "status": format!("{status:?}"),
        "failureSignature": normalize_failure_signature(status, message),
    });
    sha256_hex(&payload)
}

fn apply_progress_entry(
    acceptance: &mut DelegatedAcceptance,
    entry: DelegatedReworkAttemptSummary,
    unresolved: bool,
) {
    let Some(rework) = acceptance.rework.as_mut() else {
        return;
    };
    if rework.history.iter().any(|h| h.child_run_id == entry.child_run_id) {
        return;
    }
    let prev_fp = rework.history.last().map(|h| h.fingerprint.as_str());
    if unresolved {
        if prev_fp == Some(entry.fingerprint.as_str()) {
            rework.no_progress_streak = rework.no_progress_streak.saturating_add(1);
        } else {
            rework.no_progress_streak = 0;
        }
    } else {
        rework.no_progress_streak = 0;
    }
    rework.history.push(entry);
    if rework.history.len() > MAX_REWORK_HISTORY {
        let drop_count = rework.history.len() - MAX_REWORK_HISTORY;
        rework.history.drain(0..drop_count);
    }
    let has_user_decision = acceptance
        .decision
        .as_ref()
        .is_some_and(|d| d.actor == DelegatedAcceptor::User);
    if unresolved && rework.stop_reason.is_none() {
        if rework.no_progress_streak >= NO_PROGRESS_STREAK_LIMIT {
            rework.stop_reason = Some(DelegatedReworkStopReason::NoProgress);
            if !has_user_decision {
                acceptance.state = DelegatedAcceptanceState::Blocked;
            }
        } else if rework.rework_attempts_used >= rework.max_rework_attempts {
            rework.stop_reason = Some(DelegatedReworkStopReason::BudgetExhausted);
            if !has_user_decision {
                acceptance.state = DelegatedAcceptanceState::Blocked;
            }
        }
    }
}

/// Whether a halted rework chain still awaits a user-authored escalation decision.
pub fn is_escalated_to_user(acceptance: &DelegatedAcceptance) -> bool {
    acceptance
        .rework
        .as_ref()
        .is_some_and(|r| r.stop_reason.is_some())
        && acceptance
            .decision
            .as_ref()
            .is_none_or(|d| d.actor != DelegatedAcceptor::User)
}

/// Records progress from `task.acceptance.evidence` into the rework chain and halts
/// automatic rework when no-progress or budget exhaustion is reached.
pub fn record_evidence_progress(task: &mut DelegatedTaskRecord) {
    let task_id = task.task_id.clone();
    let Some(acceptance) = task.acceptance.as_mut() else {
        return;
    };
    let Some(evidence) = acceptance.evidence.as_ref() else {
        return;
    };
    let attempt = acceptance.rework.as_ref().map_or(1, |r| r.attempt);
    let fingerprint = evidence_fingerprint(evidence);
    let unresolved = !evidence.missing.is_empty();
    let entry = DelegatedReworkAttemptSummary {
        task_id,
        child_run_id: evidence.child_run_id.clone(),
        attempt,
        revision: evidence.revision.clone(),
        fingerprint,
        missing: evidence.missing.clone(),
        unverified: evidence.unverified.clone(),
        failure_signature: None,
    };
    apply_progress_entry(acceptance, entry, unresolved);
}

/// Records progress for a non-completed terminal Worker run (`failed`/`interrupted`/`cancelled`)
/// and halts automatic rework when no-progress or budget exhaustion is reached.
pub fn record_terminal_failure(task: &mut DelegatedTaskRecord, message: &str) {
    let task_id = task.task_id.clone();
    let status = task.status;
    let Some(child_run_id) = task.child_run_id.clone() else {
        return;
    };
    let Some(acceptance) = task.acceptance.as_mut() else {
        return;
    };
    let attempt = acceptance.rework.as_ref().map_or(1, |r| r.attempt);
    let failure_sig = normalize_failure_signature(status, message);
    let entry = DelegatedReworkAttemptSummary {
        task_id,
        child_run_id,
        attempt,
        revision: None,
        fingerprint: failure_fingerprint(status, message),
        missing: Vec::new(),
        unverified: Vec::new(),
        failure_signature: Some(failure_sig),
    };
    apply_progress_entry(acceptance, entry, true);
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
    let halted_for_user = acceptance
        .rework
        .as_ref()
        .is_some_and(|r| r.stop_reason.is_some());
    if halted_for_user {
        if actor != DelegatedAcceptor::User {
            return Err(format!(
                "Rework halted for delegated task {task_id}; only the user can record the escalation decision."
            ));
        }
    } else if actor != acceptance.policy.acceptor {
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
    if state == DelegatedAcceptanceState::ChangesRequested
        && actor != DelegatedAcceptor::User
        && let Some(rework) = acceptance.rework.as_mut()
        && rework.stop_reason.is_none()
        && rework.rework_attempts_used >= rework.max_rework_attempts
    {
        rework.stop_reason = Some(DelegatedReworkStopReason::BudgetExhausted);
    }
    Ok(())
}
