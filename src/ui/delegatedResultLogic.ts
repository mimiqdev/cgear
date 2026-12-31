import type { DelegatedAcceptor, DelegatedTaskRecord, TurnItemId } from "../contracts";

export type ResultTone = "neutral" | "success" | "warning" | "destructive";
export type EvidenceRowState = "ok" | "missing" | "failed" | "unknown";

export interface EvidenceRow {
  kind: "artifact" | "commit" | "check";
  label: string;
  detail: string | null;
  state: EvidenceRowState;
}

/** One requirement the acceptor checks, and where its words came from. */
export interface RequirementRow {
  text: string;
  origin: string;
  /** Lead-thread message the text is quoted from; `null` for the Lead's own wording. */
  sourceItemId: TurnItemId | null;
}

/** What the Topic result card shows for one delegated task with an acceptance policy. */
export interface ResultCardView {
  headline: string;
  tone: ResultTone;
  outcome: string | null;
  revision: string | null;
  evidence: EvidenceRow[];
  requirements: RequirementRow[];
  /** Why the Lead waived the request's labeled requirements, and the lines it waived. */
  waiver: { reason: string; lines: string[] } | null;
  unverified: string[];
  missing: string[];
  notChecked: string | null;
  note: string | null;
  /** Compact rework chain counter (e.g. `attempt 2 · 1/3 reworks`), when beyond attempt 1 or halted. */
  reworkLabel: string | null;
  /** Explanation shown when automatic rework stopped due to budget exhaustion or no progress. */
  reworkReason: string | null;
  /** Set only when the user is the acceptor and owes a decision now. */
  userDecision: { canAccept: boolean } | null;
}

const OUTCOME_MAX_CHARS = 280;

function acceptorName(actor: DelegatedAcceptor): string {
  switch (actor) {
    case "lead":
      return "the Lead";
    case "user":
      return "you";
    case "reviewer":
      return "the reviewer";
  }
}

function clipOutcome(summary: string | undefined): string | null {
  const text = (summary ?? "").replace(/\s+/g, " ").trim();
  if (text === "") return null;
  return text.length <= OUTCOME_MAX_CHARS ? text : `${text.slice(0, OUTCOME_MAX_CHARS - 1)}…`;
}

function presence(present: boolean | null): EvidenceRowState {
  if (present === true) return "ok";
  if (present === false) return "missing";
  return "unknown";
}

export function resultCardView(task: DelegatedTaskRecord): ResultCardView | null {
  const acceptance = task.acceptance;
  if (acceptance === undefined) return null;
  const evidence =
    acceptance.evidence !== undefined && acceptance.evidence.childRunId === task.childRunId
      ? acceptance.evidence
      : undefined;
  const finished = task.status !== "queued" && task.status !== "running";
  const acceptor = acceptance.policy.acceptor;
  const rework = acceptance.rework;
  const escalatedToUser =
    rework?.stopReason !== undefined &&
    ((acceptance.state === "blocked" && acceptance.decision === undefined) ||
      (acceptance.state === "changes_requested" && acceptance.decision?.actor !== "user"));

  let headline: string;
  let tone: ResultTone;
  let userDecision: ResultCardView["userDecision"] = null;
  const decidedBy = acceptance.decision !== undefined ? acceptorName(acceptance.decision.actor) : "";
  if (escalatedToUser) {
    headline =
      rework?.stopReason === "no_progress"
        ? "No progress detected — needs your decision"
        : "Rework limit reached — needs your decision";
    tone = "destructive";
    userDecision = {
      canAccept:
        task.status === "completed" &&
        evidence !== undefined &&
        (evidence.missing ?? []).length === 0,
    };
  } else switch (acceptance.state) {
    case "accepted":
      headline = `Accepted by ${decidedBy}`;
      tone = "success";
      break;
    case "changes_requested":
      headline = `Changes requested by ${decidedBy}`;
      tone = "warning";
      break;
    case "blocked":
      headline = `Blocked by ${decidedBy}`;
      tone = "destructive";
      break;
    case "pending":
      if (!finished) {
        headline = "Working";
        tone = "neutral";
      } else if (task.status !== "completed") {
        headline = `Worker ${task.status}, not accepted`;
        tone = "destructive";
        if (acceptor === "user") userDecision = { canAccept: false };
      } else if (evidence === undefined) {
        headline = "Checking evidence";
        tone = "neutral";
      } else if (acceptor === "user") {
        headline = "Needs your decision";
        tone = "warning";
        userDecision = { canAccept: (evidence.missing ?? []).length === 0 };
      } else {
        headline = `Waiting for ${acceptorName(acceptor)} to decide`;
        tone = "neutral";
      }
      break;
  }

  const rows: EvidenceRow[] = [];
  if (evidence !== undefined) {
    for (const artifact of evidence.artifacts ?? []) {
      rows.push({
        kind: "artifact",
        label: artifact.reference,
        detail: artifact.required ? "required" : null,
        state: presence(artifact.present),
      });
    }
    for (const commit of evidence.commits ?? []) {
      rows.push({
        kind: "commit",
        label: commit.reference.slice(0, 10),
        detail: null,
        state: presence(commit.present),
      });
    }
    for (const check of evidence.checks ?? []) {
      const code = check.exitCode;
      rows.push({
        kind: "check",
        label: check.name,
        detail: code === undefined ? "exit code not reported" : `exit ${code}, reported`,
        state: code === undefined ? "unknown" : code === 0 ? "ok" : "failed",
      });
    }
  } else {
    for (const path of acceptance.policy.requiredArtifacts ?? []) {
      rows.push({ kind: "artifact", label: path, detail: "required", state: "unknown" });
    }
  }

  const requirements: RequirementRow[] = [];
  for (const criterion of acceptance.policy.fromRequest ?? []) {
    const source = criterion.source;
    requirements.push({
      text: criterion.quote.trim(),
      origin: source?.role === "correction" ? "From your later message" : "From your request",
      sourceItemId: source?.itemId ?? null,
    });
  }
  for (const criterion of acceptance.policy.criteria ?? []) {
    requirements.push({ text: criterion, origin: "Added by the Lead", sourceItemId: null });
  }
  const waive = acceptance.policy.waive;
  const reworkLabel =
    rework !== undefined && (rework.attempt > 1 || rework.stopReason !== undefined)
      ? `attempt ${rework.attempt} · ${rework.reworkAttemptsUsed}/${rework.maxReworkAttempts} reworks`
      : null;
  const reworkReasonSuffix = escalatedToUser ? " — human decision required." : ".";
  const reworkReason =
    rework?.stopReason === "budget_exhausted"
      ? `Rework budget exhausted (${rework.reworkAttemptsUsed}/${rework.maxReworkAttempts} reworks used)${reworkReasonSuffix}`
      : rework?.stopReason === "no_progress"
        ? `Stopped after ${(rework.noProgressStreak ?? 0) + 1} consecutive attempts with no progress${reworkReasonSuffix}`
        : null;

  return {
    headline,
    tone,
    outcome: clipOutcome(task.summary),
    revision: evidence?.revision?.slice(0, 8) ?? null,
    evidence: rows,
    requirements,
    waiver: waive === undefined ? null : { reason: waive.reason, lines: waive.lines ?? [] },
    unverified: evidence?.unverified ?? [],
    missing: evidence?.missing ?? [],
    notChecked: evidence?.unavailableReason ?? null,
    note: acceptance.decision?.note ?? null,
    reworkLabel,
    reworkReason,
    userDecision,
  };
}

export function hasResultCardDetails(view: ResultCardView): boolean {
  return (
    view.requirements.length > 0 ||
    view.waiver !== null ||
    view.evidence.length > 0 ||
    view.notChecked !== null ||
    view.unverified.length > 0 ||
    view.missing.length > 0 ||
    view.note !== null
  );
}

export function summarizeResultCardDetails(view: ResultCardView): string | null {
  const parts: string[] = [];
  if (view.requirements.length > 0) {
    parts.push(
      `${view.requirements.length} ${view.requirements.length === 1 ? "requirement" : "requirements"}`,
    );
  }
  let artifacts = 0;
  let commits = 0;
  let checks = 0;
  for (const row of view.evidence) {
    if (row.kind === "artifact") artifacts += 1;
    else if (row.kind === "commit") commits += 1;
    else if (row.kind === "check") checks += 1;
  }
  if (artifacts > 0) parts.push(`${artifacts} ${artifacts === 1 ? "file" : "files"}`);
  if (commits > 0) parts.push(`${commits} ${commits === 1 ? "commit" : "commits"}`);
  if (checks > 0) parts.push(`${checks} ${checks === 1 ? "check" : "checks"}`);
  if (view.missing.length > 0) parts.push(`${view.missing.length} missing`);
  if (view.unverified.length > 0) parts.push(`${view.unverified.length} unverified`);
  if (view.waiver !== null) parts.push("waived");
  if (view.notChecked !== null) parts.push("not checked");
  if (parts.length === 0 && view.note !== null) parts.push("note");
  return parts.length > 0 ? parts.join(" · ") : null;
}
