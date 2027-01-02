import { describe, expect, test } from "nsh/test";

import type {
  DelegationContextRecord,
  ThreadShell,
  TopicMemoryCandidate,
  TopicShell,
} from "../contracts";
import {
  buildCandidateConfirmPayload,
  candidateHasConflict,
  computeLineDiff,
  formatCandidateSourceLabel,
  initialCandidateDraft,
  isCandidateConflictError,
  resolveProposeTopicMemoryTopicId,
} from "./topicMemoryCandidateLogic";

function makeTopic(overrides: Partial<TopicShell> = {}): TopicShell {
  return {
    id: "topic_1",
    slug: "alpha",
    title: "Alpha",
    briefMd: "",
    briefRevision: 1,
    leadThreadId: "thread_lead",
    leadMode: "read_only",
    strictEnforcement: false,
    workerRuntimeCeiling: "full-access",
    autoDreamEnabled: true,
    lastDreamRunOrdinal: 0,
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 10,
    status: "active",
    revision: 1,
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadShell> = {}): ThreadShell {
  return {
    id: "thread_worker",
    projectId: "proj_1",
    title: "Worker 1",
    createdBy: "agent",
    creationSource: "mcp",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "m" },
    runtimeMode: "auto",
    interactionMode: "default",
    lineage: {
      parentThreadId: "thread_lead",
      relationshipToParent: "subagent",
      rootThreadId: "thread_lead",
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
    archivedAt: null,
    unreadOverride: false,
    sideChat: false,
    queueHeld: false,
    sessionEpoch: 1,
    contextPolicy: "normal",
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<TopicMemoryCandidate> = {}): TopicMemoryCandidate {
  return {
    candidateId: "tmemc_1",
    topicId: "topic_1",
    sourceThreadId: "thread_worker",
    sourceMessageId: "item_1",
    slug: "use-sqlite-wal",
    kind: "decision",
    summary: "Use SQLite WAL mode.",
    injectionScope: "on_demand",
    content: "Use SQLite WAL mode.",
    status: "pending",
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
    ...overrides,
  };
}

describe("topicMemoryCandidateLogic", () => {
  test("resolveProposeTopicMemoryTopicId allows Lead and non-blind Topic Workers, hides blind and non-Topic", () => {
    const topic = makeTopic();
    const lead = makeThread({
      id: "thread_lead",
      projectId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread_lead" },
    });
    expect(
      resolveProposeTopicMemoryTopicId({ thread: lead, topicByLeadThread: topic }),
    ).toBe("topic_1");

    const worker = makeThread({ contextPolicy: "normal" });
    expect(
      resolveProposeTopicMemoryTopicId({
        thread: worker,
        topicByLeadThread: null,
        topicByParentLeadThread: topic,
      }),
    ).toBe("topic_1");

    const ctx = { topicId: "topic_ctx" } as unknown as DelegationContextRecord;
    expect(
      resolveProposeTopicMemoryTopicId({
        thread: worker,
        topicByLeadThread: null,
        delegationContexts: [ctx],
      }),
    ).toBe("topic_ctx");

    const attached = makeThread({ attachedTopicId: "topic_att" });
    expect(
      resolveProposeTopicMemoryTopicId({
        thread: attached,
        topicByLeadThread: null,
      }),
    ).toBe("topic_att");

    const blindWorker = makeThread({ contextPolicy: "blind", attachedTopicId: "topic_1" });
    expect(
      resolveProposeTopicMemoryTopicId({
        thread: blindWorker,
        topicByLeadThread: null,
        topicByParentLeadThread: topic,
        delegationContexts: [ctx],
      }),
    ).toBeNull();

    const regularThread = makeThread({
      id: "thread_plain",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread_plain" },
    });
    expect(
      resolveProposeTopicMemoryTopicId({
        thread: regularThread,
        topicByLeadThread: null,
      }),
    ).toBeNull();

    expect(
      resolveProposeTopicMemoryTopicId({
        readOnly: true,
        thread: lead,
        topicByLeadThread: topic,
      }),
    ).toBeNull();
  });

  test("buildCandidateConfirmPayload preserves expectedRevision unless slug changed and clears projectId cleanly", () => {
    const cand = makeCandidate({
      existingEntryId: "tmem_9",
      expectedRevision: 3,
      projectId: "proj_1",
    });

    const sameSlug = buildCandidateConfirmPayload(cand, {
      ...initialCandidateDraft(cand),
      content: "Updated decision.",
      projectId: "",
    });
    expect(sameSlug.expectedRevision).toBe(3);
    expect(sameSlug.clearProjectId).toBe(true);
    expect(sameSlug.projectId).toBeUndefined();
    expect(sameSlug.content).toBe("Updated decision.");

    const renamed = buildCandidateConfirmPayload(cand, {
      ...initialCandidateDraft(cand),
      slug: "new-slug",
      projectId: "proj_2",
    });
    expect(renamed.expectedRevision).toBeUndefined();
    expect(renamed.clearProjectId).toBe(false);
    expect(renamed.projectId).toBe("proj_2");

    // When the candidate has no pre-populated projectId and the user leaves scope blank,
    // clearProjectId stays false so the backend can preserve an existing entry's scope on slug match.
    const unscopedCand = makeCandidate({ projectId: undefined });
    const draft = initialCandidateDraft(unscopedCand);
    expect(draft.projectId).toBe("");
    const unscopedPayload = buildCandidateConfirmPayload(unscopedCand, {
      ...draft,
      slug: "scoped-existing-slug",
    });
    expect(unscopedPayload.projectId).toBeUndefined();
    expect(unscopedPayload.clearProjectId).toBe(false);
  });

  test("computeLineDiff reports unchanged, removed, and added lines", () => {
    const rows = computeLineDiff("line 1\nold line\nline 3", "line 1\nnew line\nline 3");
    expect(rows).toEqual([
      { kind: "same", text: "line 1" },
      { kind: "remove", text: "old line" },
      { kind: "add", text: "new line" },
      { kind: "same", text: "line 3" },
    ]);
  });

  test("conflict detection, conflict error matching, and source labeling", () => {
    const fresh = makeCandidate();
    expect(candidateHasConflict(fresh)).toBe(false);

    const conflict = makeCandidate({ existingEntryId: "tmem_1", expectedRevision: 2 });
    expect(candidateHasConflict(conflict)).toBe(true);

    expect(isCandidateConflictError("memory entry `foo` revision conflict: expected 1, actual 2")).toBe(true);
    expect(isCandidateConflictError("memory entry `foo` already exists at revision 2; expectedRevision is required")).toBe(true);
    expect(isCandidateConflictError("network timeout")).toBe(false);

    const titles = new Map([["thread_worker", "Investigate WAL"]]);
    expect(formatCandidateSourceLabel(conflict, titles, "thread_lead")).toBe("Investigate WAL");
    expect(
      formatCandidateSourceLabel(makeCandidate({ sourceThreadId: "thread_lead" }), titles, "thread_lead"),
    ).toBe("Lead thread");
  });
});
