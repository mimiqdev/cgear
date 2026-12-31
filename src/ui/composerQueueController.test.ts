import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, RunRecord, ThreadDetail, ThreadId, ThreadShell } from "../contracts";
import type { ClientRegistry, EnvironmentStore, FollowUpBehavior } from "../runtime";
import { composerContextKey } from "./composerDraftState";
import { createComposerQueueController } from "./composerQueueController";

function makeRun(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    status: "queued",
    ordinal: 1,
    queueOrder: 1,
    requestedAt: "2026-12-30T00:00:00.000Z",
    createdBy: "user",
    creationSource: "client",
    attachments: [],
    followsThreadSelection: true,
    modelSelection: { instanceId: "pi", model: "default" },
    ...overrides,
  } as unknown as RunRecord;
}

function setup(options?: { followUpBehavior?: FollowUpBehavior }) {
  const envId = "env-q" as EnvironmentId;
  const threadId = `th-q-${Math.random().toString(36).slice(2)}` as ThreadId;
  const ctxKey = composerContextKey(envId, threadId);
  const draft = signal("");
  const error = signal<string | null>(null);
  const busyAction = signal<string | null>(null);
  const followUpBehavior = signal<FollowUpBehavior>(options?.followUpBehavior ?? "steer");
  const edits: Array<{ runId: string; text: string }> = [];
  const reorders: string[][] = [];
  const storage = new Map<string, string>();
  const thread = signal<ThreadShell>({
    id: threadId,
    title: "Queue test",
    projectId: "proj-1",
    archivedAt: null,
    status: "running",
    activeRunId: "run-active",
    queueHeld: false,
    runtimeMode: "approval-required",
    modelSelection: { instanceId: "pi", model: "default" },
  } as unknown as ThreadShell);
  const detail = signal<ThreadDetail>({
    thread: thread(),
    runs: [
      makeRun("run-active", { status: "running", ordinal: 0, queueOrder: 0 }),
      makeRun("run-q2", { ordinal: 2, queueOrder: 2, requestedAt: "2026-12-30T00:00:02.000Z" }),
      makeRun("run-q1", { ordinal: 1, queueOrder: 1, requestedAt: "2026-12-30T00:00:01.000Z" }),
    ],
    items: [
      { id: "m1", type: "user_message", runId: "run-q1", text: "first queued" },
      { id: "m2", type: "user_message", runId: "run-q2", text: "second queued" },
    ],
  } as unknown as ThreadDetail);

  const store = {
    modelsByProvider: () => ({}),
    providers: () => [
      {
        instanceId: "pi",
        label: "Pi",
        capabilities: { turns: { supportsActiveSteering: true } },
        models: [],
      },
    ],
  } as unknown as EnvironmentStore;

  const registry = {
    activeEnvironmentId: () => envId,
    activeStore: () => store,
    followUpBehavior,
    getStorageValue: (k: string) => storage.get(k) ?? null,
    setStorageValue: async (k: string, v: string) => {
      storage.set(k, v);
    },
    editQueuedRun: async (_env: string, _tid: string, runId: string, text: string) => {
      edits.push({ runId, text });
      return { status: "accepted" as const };
    },
    reorderQueuedRuns: async (_env: string, _tid: string, ids: string[]) => {
      reorders.push(ids);
      return { status: "accepted" as const };
    },
  } as unknown as ClientRegistry;

  const ctrl = createComposerQueueController({
    registry,
    store: () => store,
    activeContextKey: () => ctxKey,
    currentComposerKey: () => ctxKey,
    activeThread: thread,
    detail,
    modelSelection: () => thread().modelSelection,
    draft,
    error,
    busyAction,
    setContextBusy: () => undefined,
    setPreparingWorktree: () => undefined,
    changeDraft: (v) => draft.set(v),
    setRowDraft: () => undefined,
    focusComposerAtEnd: () => undefined,
    restorePreviewFocus: () => undefined,
  });

  return { ctrl, thread, detail, draft, edits, reorders, followUpBehavior };
}

describe("createComposerQueueController", () => {
  test("orders queued runs by queueOrder and computes steering/promotion flags", () => {
    const s = setup();
    expect(s.ctrl.queuedEntries().map((e) => e.run.id)).toEqual(["run-q1", "run-q2"]);
    expect(s.ctrl.supportsActiveSteering()).toBe(true);
    expect(s.ctrl.effectiveRunningMode()).toBe("steer");
    expect(s.ctrl.canPromoteHeadQueued()).toBe(true);

    s.ctrl.runningSendMode.set("queue");
    expect(s.ctrl.effectiveRunningMode()).toBe("queue");
  });

  test("inline edit saves, creates undo offer, and undoes back to previous text", async () => {
    const s = setup();
    s.ctrl.startEditQueuedRun("run-q1", "first queued");
    expect(s.ctrl.editingQueuedRunId()).toBe("run-q1");
    expect(s.ctrl.editingQueuedText()).toBe("first queued");

    s.ctrl.updateEditingQueuedText("run-q1", "updated queued");
    expect(s.ctrl.queueSavedEditDrafts()["run-q1"]?.text).toBe("updated queued");

    await s.ctrl.saveEditQueuedRun("run-q1");
    expect(s.edits).toEqual([{ runId: "run-q1", text: "updated queued" }]);
    expect(s.ctrl.editingQueuedRunId()).toBeNull();
    expect(s.ctrl.queueUndoOffer()?.previousText).toBe("first queued");

    await s.ctrl.undoQueuedEdit();
    expect(s.edits).toEqual([
      { runId: "run-q1", text: "updated queued" },
      { runId: "run-q1", text: "first queued" },
    ]);
    expect(s.ctrl.queueUndoOffer()).toBeNull();
  });

  test("recovers unsaved inline edit into composer or conflict notice when run leaves queue", () => {
    const s = setup();
    s.ctrl.startEditQueuedRun("run-q1", "first queued");
    s.ctrl.updateEditingQueuedText("run-q1", "my unsaved edit");

    s.detail.set({
      ...s.detail(),
      runs: [makeRun("run-active", { status: "running", ordinal: 0, queueOrder: 0 })],
    } as unknown as ThreadDetail);
    s.ctrl.reconcileDepartedRuns();

    expect(s.draft()).toBe("my unsaved edit");
    expect(s.ctrl.queueRecoveryNotice()?.kind).toBe("moved-to-composer");

    // Test conflict case when composer already has draft text.
    s.detail.set({
      ...s.detail(),
      runs: [
        makeRun("run-active", { status: "running", ordinal: 0, queueOrder: 0 }),
        makeRun("run-q3", { ordinal: 3, queueOrder: 3 }),
      ],
      items: [{ id: "m3", type: "user_message", runId: "run-q3", text: "third" }],
    } as unknown as ThreadDetail);
    s.ctrl.startEditQueuedRun("run-q3", "third");
    s.ctrl.updateEditingQueuedText("run-q3", "third edited");
    s.draft.set("existing composer text");

    s.detail.set({
      ...s.detail(),
      runs: [makeRun("run-active", { status: "running", ordinal: 0, queueOrder: 0 })],
    } as unknown as ThreadDetail);
    s.ctrl.reconcileDepartedRuns();

    expect(s.ctrl.queueRecoveryNotice()?.kind).toBe("draft-conflict");
    s.ctrl.appendRecoveredQueuedEdit();
    expect(s.draft()).toContain("existing composer text");
    expect(s.draft()).toContain("third edited");
    expect(s.ctrl.queueRecoveryNotice()).toBeNull();
  });

  test("moveQueuedRun dispatches reordered IDs and reconcileStopRequest clears stale run", async () => {
    const s = setup();
    await s.ctrl.moveQueuedRun("run-q2", -1);
    expect(s.reorders).toEqual([["run-q2", "run-q1"]]);

    s.ctrl.stopRequestedForRunId.set("run-old");
    s.ctrl.reconcileStopRequest();
    expect(s.ctrl.stopRequestedForRunId()).toBeNull();
  });

  test("preserves runningSendMode per context across A -> B -> A transitions", () => {
    const s = setup();
    const envId = "env-q" as EnvironmentId;
    const keyA = composerContextKey(envId, `th-a-${Math.random().toString(36).slice(2)}` as ThreadId);
    const keyB = composerContextKey(envId, `th-b-${Math.random().toString(36).slice(2)}` as ThreadId);

    // Start in thread A, default steer -> switch to queue.
    s.ctrl.restoreFromSnapshot(keyA);
    expect(s.ctrl.runningSendMode()).toBe("steer");
    expect(s.ctrl.effectiveRunningMode()).toBe("steer");
    s.ctrl.runningSendMode.set("queue");
    expect(s.ctrl.effectiveRunningMode()).toBe("queue");

    // Switch A -> B: B should NOT inherit queue from A; stays steer.
    s.ctrl.saveContextState(keyA);
    s.ctrl.restoreFromSnapshot(keyB);
    expect(s.ctrl.runningSendMode()).toBe("steer");
    expect(s.ctrl.effectiveRunningMode()).toBe("steer");

    // Keep B on steer and switch B -> A: A must restore queue (not B's steer).
    s.ctrl.runningSendMode.set("steer");
    s.ctrl.saveContextState(keyB);
    s.ctrl.restoreFromSnapshot(keyA);
    expect(s.ctrl.runningSendMode()).toBe("queue");
    expect(s.ctrl.effectiveRunningMode()).toBe("queue");

    // Switch A -> empty context: resets to steer.
    s.ctrl.saveContextState(keyA);
    s.ctrl.resetEmpty();
    expect(s.ctrl.runningSendMode()).toBe("steer");
    expect(s.ctrl.effectiveRunningMode()).toBe("steer");

    // Verify B remained steer after A was saved and reset.
    s.ctrl.restoreFromSnapshot(keyB);
    expect(s.ctrl.runningSendMode()).toBe("steer");
    expect(s.ctrl.effectiveRunningMode()).toBe("steer");
  });

  test("initializes and syncs runningSendMode from registry.followUpBehavior", () => {
    const s = setup({ followUpBehavior: "queue" });
    const envId = "env-q" as EnvironmentId;
    const keyA = composerContextKey(envId, `th-fa-${Math.random().toString(36).slice(2)}` as ThreadId);
    const keyB = composerContextKey(envId, `th-fb-${Math.random().toString(36).slice(2)}` as ThreadId);

    // Starts on saved default ("queue").
    expect(s.ctrl.runningSendMode()).toBe("queue");
    expect(s.ctrl.effectiveRunningMode()).toBe("queue");

    // New context inherits saved default.
    s.ctrl.restoreFromSnapshot(keyA);
    expect(s.ctrl.runningSendMode()).toBe("queue");

    // Temporary toolbar toggle stays sticky for thread A while default is unchanged.
    s.ctrl.runningSendMode.set("steer");
    s.ctrl.syncFollowUpBehavior();
    expect(s.ctrl.runningSendMode()).toBe("steer");
    s.ctrl.saveContextState(keyA);

    // Unvisited thread B still starts on saved default ("queue").
    s.ctrl.restoreFromSnapshot(keyB);
    expect(s.ctrl.runningSendMode()).toBe("queue");

    // Returning to thread A restores its temporary override ("steer").
    s.ctrl.restoreFromSnapshot(keyA);
    expect(s.ctrl.runningSendMode()).toBe("steer");

    // Changing default in Settings syncs active composer and invalidates stale overrides.
    s.followUpBehavior.set("steer");
    s.ctrl.syncFollowUpBehavior();
    expect(s.ctrl.runningSendMode()).toBe("steer");

    s.followUpBehavior.set("queue");
    s.ctrl.syncFollowUpBehavior();
    expect(s.ctrl.runningSendMode()).toBe("queue");

    // Stale override saved under an older default is cleared when restoring.
    s.ctrl.runningSendMode.set("steer");
    s.ctrl.saveContextState(keyA);
    s.followUpBehavior.set("steer");
    s.ctrl.restoreFromSnapshot(keyA);
    expect(s.ctrl.runningSendMode()).toBe("steer");
    s.followUpBehavior.set("queue");
    s.ctrl.restoreFromSnapshot(keyA);
    expect(s.ctrl.runningSendMode()).toBe("queue");

    // Empty reset also reflects current saved default.
    s.ctrl.resetEmpty();
    expect(s.ctrl.runningSendMode()).toBe("queue");
  });
});
