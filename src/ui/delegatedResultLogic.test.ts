import { describe, expect, test } from "nsh/test";

import type { DelegatedAcceptance, DelegatedTaskRecord } from "../contracts";
import {
  hasResultCardDetails,
  resultCardView,
  summarizeResultCardDetails,
} from "./delegatedResultLogic";

function makeTask(
  acceptance: DelegatedAcceptance | undefined,
  overrides: Partial<DelegatedTaskRecord> = {},
): DelegatedTaskRecord {
  return {
    taskId: "dt_1",
    parentThreadId: "th_lead",
    parentRunId: "run_lead",
    childThreadId: "th_worker",
    childRunId: "run_2",
    title: "Write report",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    workState: "completed",
    status: "completed",
    summary: "All done. The report is written and verified.",
    hasPendingQuestion: false,
    hasPendingApproval: false,
    acceptance,
    createdAt: "2026-12-28T00:00:00Z",
    updatedAt: "2026-12-28T00:00:00Z",
    completedAt: "2026-12-28T00:01:00Z",
    ...overrides,
  };
}

function userPolicyWithEvidence(childRunId: string, missing: string[]): DelegatedAcceptance {
  return {
    policy: { acceptor: "user", requiredArtifacts: ["docs/report.md"] },
    state: "pending",
    evidence: {
      childRunId,
      revision: "4b825dc642cb6eb9",
      submitted: true,
      artifacts: [{ reference: "docs/report.md", required: true, present: missing.length === 0 }],
      checks: [
        { name: "tests", exitCode: 1 },
        { name: "lint" },
      ],
      unverified: ["Mobile layout"],
      missing,
      recordedAt: "2026-12-28T00:01:05Z",
    },
  };
}

describe("resultCardView", () => {
  test("hides the card for delegations without an acceptance policy", () => {
    expect(resultCardView(makeTask(undefined))).toBe(null);
  });

  test("a delivered result with a missing artifact still needs the user and cannot be accepted", () => {
    const missing = ["Required artifact `docs/report.md` does not exist in the result."];
    const view = resultCardView(makeTask(userPolicyWithEvidence("run_2", missing), { workState: "completed" }));
    expect(view?.headline).toBe("Needs your decision");
    expect(view?.userDecision).toEqual({ canAccept: false });
    expect(view?.missing).toEqual(missing);
    expect(view?.revision).toBe("4b825dc6");
    expect(view?.unverified).toEqual(["Mobile layout"]);
    expect(view?.evidence.map((row) => [row.label, row.state])).toEqual([
      ["docs/report.md", "missing"],
      ["tests", "failed"],
      ["lint", "unknown"],
    ]);
  });

  test("evidence from an earlier run is not shown as this result's evidence", () => {
    const view = resultCardView(makeTask(userPolicyWithEvidence("run_1", [])));
    expect(view?.headline).toBe("Checking evidence");
    expect(view?.userDecision).toBe(null);
    expect(view?.revision).toBe(null);
    expect(view?.evidence).toEqual([
      { kind: "artifact", label: "docs/report.md", detail: "required", state: "unknown" },
    ]);
  });

  test("names who decided and keeps their note", () => {
    const view = resultCardView(
      makeTask({
        policy: { acceptor: "reviewer" },
        state: "changes_requested",
        decision: {
          state: "changes_requested",
          actor: "reviewer",
          childRunId: "run_2",
          note: "Missing the auth endpoints.",
          decidedAt: "2026-12-28T00:02:00Z",
        },
      }),
    );
    expect(view?.headline).toBe("Changes requested by the reviewer");
    expect(view?.tone).toBe("warning");
    expect(view?.note).toBe("Missing the auth endpoints.");
    expect(view?.userDecision).toBe(null);
  });

  test("a failed Worker can be marked blocked by the user but never accepted", () => {
    const view = resultCardView(
      makeTask({ policy: { acceptor: "user" }, state: "pending" }, { status: "failed" }),
    );
    expect(view?.headline).toBe("Worker failed, not accepted");
    expect(view?.userDecision).toEqual({ canAccept: false });
  });

  test("a Lead-owned pending result asks nothing of the user", () => {
    const view = resultCardView(
      makeTask({ ...userPolicyWithEvidence("run_2", []), policy: { acceptor: "lead" } }),
    );
    expect(view?.headline).toBe("Waiting for the Lead to decide");
    expect(view?.userDecision).toBe(null);
  });

  test("requirements show which user message each quote came from", () => {
    const view = resultCardView(
      makeTask({
        policy: {
          acceptor: "lead",
          criteria: ["Benchmarks run on the CI box"],
          fromRequest: [
            {
              quote: " imports finish under 10s ",
              source: { itemId: "ti_request", role: "request", sentAt: "2026-12-28T00:00:00Z" },
            },
            {
              quote: "keep the CLI flags unchanged",
              source: { itemId: "ti_later", role: "correction", sentAt: "2026-12-28T00:00:30Z" },
            },
          ],
          waive: { reason: "Docs come later", lines: ["changelog entry"] },
        },
        state: "pending",
      }),
    );
    expect(view?.requirements).toEqual([
      { text: "imports finish under 10s", origin: "From your request", sourceItemId: "ti_request" },
      { text: "keep the CLI flags unchanged", origin: "From your later message", sourceItemId: "ti_later" },
      { text: "Benchmarks run on the CI box", origin: "Added by the Lead", sourceItemId: null },
    ]);
    expect(view?.waiver).toEqual({ reason: "Docs come later", lines: ["changelog entry"] });
  });

  test("summarizes and detects expandable details for collapsed result cards", () => {
    const detailed = resultCardView(makeTask(userPolicyWithEvidence("run_2", ["docs/report.md missing"])))!;
    expect(hasResultCardDetails(detailed)).toBe(true);
    expect(summarizeResultCardDetails(detailed)).toBe("1 file · 2 checks · 1 missing · 1 unverified");

    const reqOnly = resultCardView(
      makeTask({
        policy: { acceptor: "lead", criteria: ["Check CLI flags"] },
        state: "pending",
      }),
    )!;
    expect(hasResultCardDetails(reqOnly)).toBe(true);
    expect(summarizeResultCardDetails(reqOnly)).toBe("1 requirement");

    const minimal = resultCardView(
      makeTask({
        policy: { acceptor: "lead" },
        state: "pending",
      }),
    )!;
    expect(hasResultCardDetails(minimal)).toBe(false);
    expect(summarizeResultCardDetails(minimal)).toBe(null);

    const noteOnly = resultCardView(
      makeTask({
        policy: { acceptor: "lead" },
        state: "accepted",
        decision: {
          state: "accepted",
          actor: "lead",
          childRunId: "run_2",
          note: "Looks good",
          decidedAt: "2026-12-28T00:02:00Z",
        },
      }),
    )!;
    expect(hasResultCardDetails(noteOnly)).toBe(true);
    expect(summarizeResultCardDetails(noteOnly)).toBe("note");
  });

  test("escalates halted rework chains to the user with attempt count and stop reason", () => {
    const budgetView = resultCardView(
      makeTask({
        ...userPolicyWithEvidence("run_2", ["Required artifact `docs/report.md` missing."]),
        policy: { acceptor: "lead", requiredArtifacts: ["docs/report.md"] },
        state: "blocked",
        rework: {
          logicalTaskId: "dt_root",
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 2,
          noProgressStreak: 0,
          stopReason: "budget_exhausted",
        },
      }),
    )!;
    expect(budgetView.headline).toBe("Rework limit reached — needs your decision");
    expect(budgetView.tone).toBe("destructive");
    expect(budgetView.reworkLabel).toBe("attempt 3 · 2/2 reworks");
    expect(budgetView.reworkReason).toBe(
      "Rework budget exhausted (2/2 reworks used) — human decision required.",
    );
    expect(budgetView.userDecision).toEqual({ canAccept: false });

    const noProgressView = resultCardView(
      makeTask({
        policy: { acceptor: "lead" },
        state: "blocked",
        rework: {
          logicalTaskId: "dt_root",
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 5,
          noProgressStreak: 2,
          stopReason: "no_progress",
        },
      }),
    )!;
    expect(noProgressView.headline).toBe("No progress detected — needs your decision");
    expect(noProgressView.reworkLabel).toBe("attempt 3 · 2/5 reworks");
    expect(noProgressView.reworkReason).toBe(
      "Stopped after 3 consecutive attempts with no progress — human decision required.",
    );
    expect(noProgressView.userDecision).toEqual({ canAccept: false });

    const resolvedBudgetView = resultCardView(
      makeTask({
        policy: { acceptor: "lead" },
        state: "blocked",
        decision: {
          state: "blocked",
          actor: "user",
          childRunId: "run_2",
          note: "Stopped after review.",
          decidedAt: "2026-12-28T00:02:00Z",
        },
        rework: {
          logicalTaskId: "dt_root",
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 2,
          noProgressStreak: 0,
          stopReason: "budget_exhausted",
        },
      }),
    )!;
    expect(resolvedBudgetView.headline).toBe("Blocked by you");
    expect(resolvedBudgetView.userDecision).toBe(null);
    expect(resolvedBudgetView.reworkReason).toBe("Rework budget exhausted (2/2 reworks used).");

    const resolvedNoProgressView = resultCardView(
      makeTask({
        policy: { acceptor: "lead" },
        state: "changes_requested",
        decision: {
          state: "changes_requested",
          actor: "user",
          childRunId: "run_2",
          note: "Try a different approach.",
          decidedAt: "2026-12-28T00:02:00Z",
        },
        rework: {
          logicalTaskId: "dt_root",
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 5,
          noProgressStreak: 2,
          stopReason: "no_progress",
        },
      }),
    )!;
    expect(resolvedNoProgressView.headline).toBe("Changes requested by you");
    expect(resolvedNoProgressView.userDecision).toBe(null);
    expect(resolvedNoProgressView.reworkReason).toBe(
      "Stopped after 3 consecutive attempts with no progress.",
    );

    const priorLeadBlockedView = resultCardView(
      makeTask({
        ...userPolicyWithEvidence("run_2", ["Required artifact `docs/report.md` missing."]),
        policy: { acceptor: "lead", requiredArtifacts: ["docs/report.md"] },
        state: "blocked",
        decision: {
          state: "blocked",
          actor: "lead",
          childRunId: "run_2",
          note: "Lead marked blocked before evidence finished.",
          decidedAt: "2026-12-28T00:01:02Z",
        },
        rework: {
          logicalTaskId: "dt_root",
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 2,
          noProgressStreak: 0,
          stopReason: "budget_exhausted",
        },
      }),
    )!;
    expect(priorLeadBlockedView.headline).toBe("Rework limit reached — needs your decision");
    expect(priorLeadBlockedView.tone).toBe("destructive");
    expect(priorLeadBlockedView.userDecision).toEqual({ canAccept: false });
    expect(priorLeadBlockedView.note).toBe("Lead marked blocked before evidence finished.");

    const priorLeadChangesRequestedView = resultCardView(
      makeTask({
        policy: { acceptor: "lead" },
        state: "changes_requested",
        decision: {
          state: "changes_requested",
          actor: "lead",
          childRunId: "run_2",
          note: "Lead asked for another pass at the cap.",
          decidedAt: "2026-12-28T00:01:02Z",
        },
        rework: {
          logicalTaskId: "dt_root",
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 2,
          noProgressStreak: 2,
          stopReason: "no_progress",
        },
      }),
    )!;
    expect(priorLeadChangesRequestedView.headline).toBe(
      "No progress detected — needs your decision",
    );
    expect(priorLeadChangesRequestedView.userDecision).toEqual({ canAccept: false });
  });
});
