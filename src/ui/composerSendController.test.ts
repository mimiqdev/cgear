import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";

import type { ChatAttachment, EnvironmentId, ThreadDetail, ThreadId, ThreadShell } from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import { composerContextKey } from "./composerDraftState";
import { createComposerSendController } from "./composerSendController";
import type { TopicRecipient, TopicRecipientWorkerOption } from "./topicRecipientLogic";

function setup(options: {
  running?: boolean;
  effectiveRunningMode?: "steer" | "queue";
  runningSendMode?: "steer" | "queue";
  supportsActiveSteering?: boolean;
  extraThreads?: ThreadShell[];
  providers?: Array<{
    instanceId: string;
    capabilities?: { turns?: { supportsActiveSteering?: boolean } };
  }>;
  topicRecipient?: TopicRecipient;
  topicWorkers?: TopicRecipientWorkerOption[];
  dispatch?: (env: string, command: Record<string, unknown>) => Promise<void>;
  onSideChat?: (input: { prompt: string }) => Promise<boolean>;
} = {}) {
  const envId = "env-send" as EnvironmentId;
  const threadId = `th-send-${Math.random().toString(36).slice(2)}` as ThreadId;
  const ctxKey = composerContextKey(envId, threadId);
  const draft = signal("");
  const error = signal<string | null>(null);
  const attachments = signal<ChatAttachment[]>([]);
  const attachmentStatuses = signal<Record<string, { status: "ready"; source: "uploaded" }>>({});
  const pendingImages = signal(0);
  const imeComposing = signal(false);
  const mentionMenuOpen = signal(false);
  const dispatched: Array<Record<string, unknown>> = [];
  const optimisticAdded: string[] = [];
  const optimisticRemoved: string[] = [];
  const historyRecorded: string[] = [];
  let clearCount = 0;

  const thread = signal<ThreadShell>({
    id: threadId,
    title: "Send test",
    projectId: "proj-1",
    archivedAt: null,
    status: options.running ? "running" : "idle",
    activeRunId: options.running ? "run-active" : null,
    queueHeld: false,
    runtimeMode: "approval-required",
    modelSelection: { instanceId: "pi", model: "default" },
    workspace: { mode: "local" },
  } as unknown as ThreadShell);

  const detail = signal<ThreadDetail>({
    thread: thread(),
    runs: options.running ? [{ id: "run-active", status: "running" }] : [],
    items: [],
  } as unknown as ThreadDetail);

  const store = {
    providers: () => options.providers ?? [],
    threads: () => [thread(), ...(options.extraThreads ?? [])],
    addOptimisticUserMessage: (_tid: string, runId: string) => {
      optimisticAdded.push(runId);
      return runId;
    },
    removeOptimisticUserMessage: (_tid: string, runId: string) => {
      optimisticRemoved.push(runId);
    },
  } as unknown as EnvironmentStore;

  const registry = {
    activeEnvironmentId: () => envId,
    getConnection: () => ({ id: "conn-1" }),
    getDraft: () => draft(),
    setDraft: async (_e: string, _t: string, v: string) => {
      draft.set(v);
    },
    dispatchCommand: async (env: string, command: Record<string, unknown>) => {
      dispatched.push(command);
      if (options.dispatch) await options.dispatch(env, command);
      return { status: "accepted" };
    },
  } as unknown as ClientRegistry;

  const ctrl = createComposerSendController({
    registry,
    store: () => store,
    activeContextKey: () => ctxKey,
    currentComposerKey: () => ctxKey,
    targetThreadId: () => threadId,
    activeThread: thread,
    detail,
    draft,
    error,
    attachments,
    attachmentStatuses,
    pendingImages,
    composerAttachmentBlockReason: () => null,
    effortState: () => null,
    supportsActiveSteering: () => options.supportsActiveSteering ?? true,
    effectiveRunningMode: () => options.effectiveRunningMode ?? "steer",
    getRunningSendMode: options.runningSendMode
      ? () => options.runningSendMode!
      : undefined,
    queueHeld: () => false,
    queuedCount: () => 0,
    canPromoteHeadQueued: () => false,
    imeComposing,
    mentionMenuOpen,
    acceptMention: () => undefined,
    getPendingQuote: () => null,
    getPendingTerminalContexts: () => [],
    getOnSideChat: () => options.onSideChat,
    getSideChatDisabledReason: () => null,
    getTopicRecipient: options.topicRecipient ? () => options.topicRecipient! : undefined,
    getTopicWorkers: options.topicWorkers ? () => options.topicWorkers! : undefined,
    clearComposer: (_clearAtt, target) => {
      clearCount += 1;
      if (target?.clearDraftText !== false) draft.set("");
      if (_clearAtt) attachments.set([]);
    },
    recordSentHistoryForContext: (_k, text) => historyRecorded.push(text),
    setRowDraft: () => undefined,
  });

  return {
    ctrl,
    draft,
    error,
    attachments,
    attachmentStatuses,
    dispatched,
    optimisticAdded,
    optimisticRemoved,
    historyRecorded,
    getClearCount: () => clearCount,
  };
}

describe("createComposerSendController", () => {
  test("send dispatches runSendMessage, records history, and rolls back on failure", async () => {
    let fail = false;
    const s = setup({
      dispatch: async () => {
        if (fail) throw new Error("server rejected");
      },
    });
    expect(s.ctrl.canSend()).toBe(false);

    s.draft.set("hello world");
    expect(s.ctrl.canSend()).toBe(true);
    await s.ctrl.runAction("send");
    expect(s.dispatched.length).toBe(1);
    expect(s.dispatched[0]?.type).toBe("runSendMessage");
    expect(s.optimisticAdded.length).toBe(1);
    expect(s.historyRecorded).toEqual(["hello world"]);
    expect(s.draft()).toBe("");

    fail = true;
    s.draft.set("retry me");
    await s.ctrl.runAction("send");
    expect(s.optimisticRemoved.length).toBe(1);
    expect(s.draft()).toBe("retry me");
    expect(s.error()).toContain("server rejected");
  });

  test("steer blocks attachments and queue allows attachments while running", async () => {
    const s = setup({ running: true, effectiveRunningMode: "steer" });
    s.draft.set("follow up");
    s.attachments.set([{ id: "a1", name: "a.txt", mimeType: "text/plain" }]);
    s.attachmentStatuses.set({ a1: { status: "ready", source: "uploaded" } });

    await s.ctrl.runAction("steer");
    expect(s.error()).toBe("Steering only sends text. Queue the message to include attachments.");
    expect(s.dispatched.length).toBe(0);

    await s.ctrl.runAction("queue");
    expect(s.dispatched.length).toBe(1);
    expect(s.dispatched[0]?.queueIfRunning).toBe(true);
    expect(s.getClearCount()).toBe(1);
  });

  test("submitFromKeyboard routes /side command to onSideChat even when running", async () => {
    const sidePrompts: string[] = [];
    const s = setup({
      running: true,
      onSideChat: async ({ prompt }) => {
        sidePrompts.push(prompt);
        return true;
      },
    });
    s.draft.set("/side explain this");
    s.ctrl.submitFromKeyboard();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sidePrompts).toEqual(["explain this"]);
    expect(s.dispatched.length).toBe(0);
    expect(s.draft()).toBe("");
  });

  test("handleRedactSecrets replaces matched secret text in draft", () => {
    const s = setup();
    const token = "sk-proj-1234567890abcdefghijklmnop123456";
    s.draft.set(`key=${token}`);
    const secrets = s.ctrl.detectedSecrets();
    expect(secrets.length).toBeGreaterThan(0);
    const ok = s.ctrl.handleRedactSecrets(secrets, () => "[REDACTED]");
    expect(ok).toBe(true);
    expect(s.draft()).toBe("key=[REDACTED]");
  });

  test("unifies Enter and toolbar submit routing for busy and idle worker recipients", async () => {
    const workerId = "th-worker-busy" as ThreadId;
    const workerThread = {
      id: workerId,
      title: "Backend Worker",
      projectId: "proj-1",
      archivedAt: null,
      status: "running",
      activeRunId: "run-worker-active",
      queueHeld: false,
      runtimeMode: "approval-required",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "default" },
    } as unknown as ThreadShell;
    const workerOption: TopicRecipientWorkerOption = {
      threadId: workerId,
      label: "backend",
      fullTitle: "Backend Worker",
      role: "backend",
      status: "running",
      providerId: "codex",
      isRunning: true,
    };

    // Lead does NOT support steering, worker DOES support steering and user mode is steer.
    const steerCase = setup({
      running: false,
      supportsActiveSteering: false,
      effectiveRunningMode: "queue",
      runningSendMode: "steer",
      extraThreads: [workerThread],
      providers: [
        { instanceId: "codex", capabilities: { turns: { supportsActiveSteering: true } } },
      ],
      topicRecipient: { kind: "worker", threadId: workerId },
      topicWorkers: [workerOption],
    });
    steerCase.draft.set("check edge case");
    expect(steerCase.ctrl.targetRunning()).toBe(true);
    expect(steerCase.ctrl.targetSupportsActiveSteering()).toBe(true);
    expect(steerCase.ctrl.targetRunningMode()).toBe("steer");
    expect(steerCase.ctrl.resolveSubmitAction()).toBe("steer");
    expect(steerCase.ctrl.sendHint().primaryLabel).toBe("Steer @backend (Enter)");

    // Both keyboard Enter and toolbar action route to runSteer on the busy worker.
    steerCase.ctrl.submitFromKeyboard();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(steerCase.dispatched.length).toBe(1);
    expect(steerCase.dispatched[0]?.type).toBe("runSteer");
    expect(steerCase.dispatched[0]?.threadId).toBe(workerId);
    expect(steerCase.dispatched[0]?.targetRunId).toBe("run-worker-active");
    expect(steerCase.optimisticAdded.length).toBe(0);

    // Steering a busy worker with text + attachments surfaces an error instead of silently queueing.
    steerCase.draft.set("see file");
    steerCase.attachments.set([{ id: "att-1", name: "x.txt", mimeType: "text/plain" }]);
    steerCase.attachmentStatuses.set({ "att-1": { status: "ready", source: "uploaded" } });
    await steerCase.ctrl.runAction("steer");
    expect(steerCase.error()).toBe(
      "Steering only sends text. Queue the message to include attachments.",
    );
    expect(steerCase.dispatched.length).toBe(1);

    // Attachment-only submission on a busy steer-capable worker resolves to queue
    // consistently for both Enter and the toolbar button.
    steerCase.error.set(null);
    steerCase.draft.set("");
    expect(steerCase.ctrl.hasContent()).toBe(true);
    expect(steerCase.ctrl.canSend()).toBe(true);
    expect(steerCase.ctrl.resolveSubmitAction()).toBe("queue");
    expect(steerCase.ctrl.sendHint().primaryLabel).toBe("Queue for @backend (Enter)");
    steerCase.ctrl.submitFromKeyboard();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(steerCase.dispatched.length).toBe(2);
    expect(steerCase.dispatched[1]?.type).toBe("runSendMessage");
    expect(steerCase.dispatched[1]?.threadId).toBe(workerId);
    expect(steerCase.dispatched[1]?.queueIfRunning).toBe(true);
    expect(steerCase.dispatched[1]?.attachments).toEqual([
      { id: "att-1", name: "x.txt", mimeType: "text/plain" },
    ]);

    // Worker provider does NOT support steering even though Lead does -> falls back to queue.
    const queueCase = setup({
      running: true,
      supportsActiveSteering: true,
      effectiveRunningMode: "steer",
      runningSendMode: "steer",
      extraThreads: [workerThread],
      providers: [
        { instanceId: "codex", capabilities: { turns: { supportsActiveSteering: false } } },
      ],
      topicRecipient: { kind: "worker", threadId: workerId },
      topicWorkers: [workerOption],
    });
    queueCase.draft.set("queued for worker");
    expect(queueCase.ctrl.targetRunning()).toBe(true);
    expect(queueCase.ctrl.targetSupportsActiveSteering()).toBe(false);
    expect(queueCase.ctrl.targetRunningMode()).toBe("queue");
    expect(queueCase.ctrl.resolveSubmitAction()).toBe("queue");
    expect(queueCase.ctrl.sendHint().primaryLabel).toBe("Queue for @backend (Enter)");
    queueCase.ctrl.submitFromKeyboard();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(queueCase.dispatched.length).toBe(1);
    expect(queueCase.dispatched[0]?.type).toBe("runSendMessage");
    expect(queueCase.dispatched[0]?.threadId).toBe(workerId);
    expect(queueCase.dispatched[0]?.queueIfRunning).toBe(true);

    // Idle worker while Lead is busy -> targetRunning is false and submits as send.
    const idleWorkerId = "th-worker-idle" as ThreadId;
    const idleWorkerThread = {
      ...workerThread,
      id: idleWorkerId,
      status: "idle",
      activeRunId: null,
    } as unknown as ThreadShell;
    const idleCase = setup({
      running: true,
      supportsActiveSteering: true,
      effectiveRunningMode: "steer",
      extraThreads: [idleWorkerThread],
      topicRecipient: { kind: "worker", threadId: idleWorkerId },
      topicWorkers: [{ ...workerOption, threadId: idleWorkerId, isRunning: false, status: "idle" }],
    });
    idleCase.draft.set("ping idle worker");
    expect(idleCase.ctrl.targetRunning()).toBe(false);
    expect(idleCase.ctrl.resolveSubmitAction()).toBe("send");
    expect(idleCase.ctrl.sendHint().primaryLabel).toBe("Send to @backend (Enter)");
  });
});
