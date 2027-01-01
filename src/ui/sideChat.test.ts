import { expect, test } from "nsh/test";

import type { CommandReceipt, OrchestrationCommand, ThreadShell } from "../contracts";
import { CommandRejectedError, type ClientRegistry, type EnvironmentStore } from "../runtime";
import {
  detectComposerCompletionTrigger,
  getAvailableSlashCommands,
  parseSideChatCommand as reexportedParseSideChatCommand,
} from "./composerCompletion";
import {
  composerRunsSideChatLocally,
  createUnconfirmedSideChatForks,
  formatSideChatThreadReference,
  isListedSidebarThread,
  isSideChatUnused,
  parseSideChatCommand,
  resolveSideChatDisabledReason,
  resolveThreadOpenRoute,
  sideChatHasStarted,
  sideChatTurnKey,
  sideThreadKindOf,
  type UnconfirmedSideChatForkStorage,
} from "./sideChat";
import { createSideChatController } from "./useSideChat";

function makeThread(overrides: Partial<ThreadShell> & { id: string }): ThreadShell {
  const modelSelection = overrides.modelSelection ?? { instanceId: "pi", model: "default" };
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? "proj-1",
    title: overrides.title ?? "Thread",
    createdBy: overrides.createdBy ?? "user",
    creationSource: overrides.creationSource ?? "client",
    providerInstanceId: overrides.providerInstanceId ?? modelSelection.instanceId,
    modelSelection,
    runtimeMode: overrides.runtimeMode ?? "approval-required",
    interactionMode: overrides.interactionMode ?? "default",
    lineage: overrides.lineage ?? {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: overrides.id,
    },
    status: overrides.status ?? "idle",
    activeRunId: overrides.activeRunId ?? null,
    latestRunId: overrides.latestRunId ?? null,
    activeProviderThreadId: overrides.activeProviderThreadId ?? null,
    pendingRequestCount: overrides.pendingRequestCount ?? 0,
    itemCount: overrides.itemCount ?? 0,
    lastError: overrides.lastError ?? null,
    latestMessagePreview: overrides.latestMessagePreview ?? null,
    createdAt: overrides.createdAt ?? "2026-12-24T10:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-24T10:00:00Z",
    archivedAt: overrides.archivedAt ?? null,
    ...(overrides.sideChat !== undefined ? { sideChat: overrides.sideChat } : {}),
  };
}

function makeMemoryStorage(): {
  storage: UnconfirmedSideChatForkStorage;
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: (key) => {
        map.delete(key);
      },
    },
  };
}

test("parseSideChatCommand parses /side, /btw, repeated /btw, and rejects non-commands", () => {
  expect(parseSideChatCommand("/side")).toEqual({ prompt: "" });
  expect(parseSideChatCommand("  /side   ")).toEqual({ prompt: "" });
  expect(parseSideChatCommand("/side what does this do?")).toEqual({
    prompt: "what does this do?",
  });
  expect(parseSideChatCommand("/btw quick question")).toEqual({ prompt: "quick question" });
  expect(parseSideChatCommand("/btw")).toEqual({ prompt: "" });
  expect(parseSideChatCommand("/btw /btw /btw nested alias")).toEqual({
    prompt: "nested alias",
  });
  expect(parseSideChatCommand("/side /btw/route")).toEqual({ prompt: "/btw/route" });
  expect(parseSideChatCommand("/side /btw keep it")).toEqual({ prompt: "/btw keep it" });
  expect(parseSideChatCommand("/side   \n  indented\n  line 2")).toEqual({
    prompt: "  indented\n  line 2",
  });
  expect(parseSideChatCommand("/SIDE uppercase")).toEqual({ prompt: "uppercase" });
  expect(parseSideChatCommand("/sidecar not a command")).toBeNull();
  expect(parseSideChatCommand("/btw2 not a command")).toBeNull();
  expect(parseSideChatCommand("hello /side world")).toBeNull();
  expect(parseSideChatCommand("")).toBeNull();
  expect(reexportedParseSideChatCommand("/btw ok")).toEqual({ prompt: "ok" });
  expect(composerRunsSideChatLocally("/side quick check")).toBe(true);
  expect(composerRunsSideChatLocally("/btw quick check")).toBe(true);
  expect(composerRunsSideChatLocally("/side quick check", false)).toBe(false);
  expect(composerRunsSideChatLocally("/goal status")).toBe(false);
});

test("sideThreadKindOf and isListedSidebarThread classify side chats, subagents, and normal threads", () => {
  const normal = makeThread({ id: "t-main" });
  const fork = makeThread({
    id: "t-fork",
    lineage: { parentThreadId: "t-main", relationshipToParent: "fork", rootThreadId: "t-main" },
  });
  const sideChat = makeThread({
    id: "t-side",
    sideChat: true,
    lineage: { parentThreadId: "t-main", relationshipToParent: "fork", rootThreadId: "t-main" },
  });
  const orphanSideChat = makeThread({ id: "t-side-orphan", sideChat: true });
  const subagent = makeThread({
    id: "t-sub",
    lineage: {
      parentThreadId: "t-main",
      relationshipToParent: "subagent",
      rootThreadId: "t-main",
    },
  });

  expect(sideThreadKindOf(normal)).toBeNull();
  expect(sideThreadKindOf(fork)).toBeNull();
  expect(sideThreadKindOf(sideChat)).toBe("side-chat");
  expect(sideThreadKindOf(orphanSideChat)).toBeNull();
  expect(sideThreadKindOf(subagent)).toBe("subagent");
  expect(sideThreadKindOf(null)).toBeNull();

  expect(isListedSidebarThread(normal)).toBe(true);
  expect(isListedSidebarThread(fork)).toBe(true);
  expect(isListedSidebarThread(subagent)).toBe(true);
  expect(isListedSidebarThread(sideChat)).toBe(false);
  expect(isListedSidebarThread(orphanSideChat)).toBe(false);
});

test("isSideChatUnused and sideChatHasStarted detect empty vs used side chats", () => {
  const emptySideChat = makeThread({ id: "s1", sideChat: true });
  const withItem = makeThread({ id: "s2", sideChat: true, itemCount: 1 });
  const withLatestRun = makeThread({ id: "s3", sideChat: true, latestRunId: "r1" });
  const withActiveRun = makeThread({ id: "s4", sideChat: true, activeRunId: "r2" });
  const normalEmpty = makeThread({ id: "t1" });

  expect(isSideChatUnused(emptySideChat)).toBe(true);
  expect(isSideChatUnused(withItem)).toBe(false);
  expect(isSideChatUnused(withLatestRun)).toBe(false);
  expect(isSideChatUnused(withActiveRun)).toBe(false);
  expect(isSideChatUnused(normalEmpty)).toBe(false);
  expect(isSideChatUnused(null)).toBe(false);

  expect(sideChatHasStarted(emptySideChat)).toBe(false);
  expect(sideChatHasStarted(withItem)).toBe(true);
  expect(sideChatHasStarted(withLatestRun)).toBe(true);
  expect(sideChatHasStarted(withActiveRun)).toBe(true);
});

test("resolveSideChatDisabledReason explains eligibility accurately", () => {
  const normal = makeThread({ id: "t1" });
  const sideChat = makeThread({
    id: "s1",
    sideChat: true,
    lineage: { parentThreadId: "t1", relationshipToParent: "fork", rootThreadId: "t1" },
  });
  const subagent = makeThread({
    id: "sub1",
    lineage: { parentThreadId: "t1", relationshipToParent: "subagent", rootThreadId: "t1" },
  });
  const archived = makeThread({ id: "a1", archivedAt: "2026-12-24T11:00:00Z" });

  expect(resolveSideChatDisabledReason(normal)).toBeNull();
  expect(resolveSideChatDisabledReason(null)).toBe("Send or create the thread first.");
  expect(resolveSideChatDisabledReason(normal, { isServerThread: false })).toBe(
    "Send or create the thread first.",
  );
  expect(resolveSideChatDisabledReason(sideChat)).toBe(
    "Side chats cannot open inside a side chat.",
  );
  expect(resolveSideChatDisabledReason(subagent)).toBe("Subagents cannot start a side chat.");
  expect(resolveSideChatDisabledReason(archived)).toBe(
    "Archived threads cannot start a side chat.",
  );
  expect(resolveSideChatDisabledReason(normal, { poppedOut: true })).toBe(
    "Return to the main window to start a side chat.",
  );
});

test("resolveThreadOpenRoute routes side chats to their parent panel", () => {
  const normal = makeThread({ id: "t1" });
  const sideChat = makeThread({
    id: "s1",
    sideChat: true,
    lineage: { parentThreadId: "t1", relationshipToParent: "fork", rootThreadId: "t1" },
  });
  const orphanSideChat = makeThread({ id: "s2", sideChat: true });

  expect(resolveThreadOpenRoute(normal)).toEqual({
    targetThreadId: "t1",
    openSideChatId: null,
  });
  expect(resolveThreadOpenRoute(sideChat)).toEqual({
    targetThreadId: "t1",
    openSideChatId: "s1",
  });
  expect(resolveThreadOpenRoute(orphanSideChat)).toEqual({
    targetThreadId: "s2",
    openSideChatId: null,
  });
});

test("formatSideChatThreadReference formats structured cgear_thread_read reference", () => {
  const ref = formatSideChatThreadReference({ id: "side-123", title: "Debug cache" });
  expect(ref).toContain("Debug cache");
  expect(ref).toContain("side-123");
  expect(ref).toContain("cgear_thread_read");
});

test("createUnconfirmedSideChatForks persists, reuses, clears, and handles async removeItem", async () => {
  const { storage, map } = makeMemoryStorage();
  const parent = { environmentId: "env-1", threadId: "t-parent" };
  const store = createUnconfirmedSideChatForks(storage);

  store.write(parent, { targetThreadId: "side-1", commandId: "cmd-1" });
  expect(store.read(parent)).toEqual({ targetThreadId: "side-1", commandId: "cmd-1" });
  expect(map.size).toBe(1);

  // A second instance reading the same storage recovers the persisted fork.
  const reloaded = createUnconfirmedSideChatForks(storage);
  expect(reloaded.readReusable(parent, () => null)).toEqual({
    targetThreadId: "side-1",
    commandId: "cmd-1",
  });

  // Clearing with the wrong commandId leaves the entry intact.
  reloaded.clear(parent, "cmd-wrong");
  expect(reloaded.read(parent)).toEqual({ targetThreadId: "side-1", commandId: "cmd-1" });

  // Once the side chat has started, readReusable drops the stale fork entry.
  expect(reloaded.readReusable(parent, () => ({ itemCount: 1 }))).toBeNull();
  await Promise.resolve();
  expect(reloaded.read(parent)).toBeNull();

  // Per-turn entries persist messageId and do not collide with edited drafts.
  const keyA = sideChatTurnKey({ text: "first", attachmentIds: ["a1"] });
  const keyB = sideChatTurnKey({ text: "edited", attachmentIds: ["a1"] });
  expect(keyA).not.toBe(keyB);
  reloaded.write(parent, { targetThreadId: "side-2", commandId: "cmd-2", messageId: "run-2" }, keyA);
  expect(reloaded.readReusable(parent, () => null, keyA)).toEqual({
    targetThreadId: "side-2",
    commandId: "cmd-2",
    messageId: "run-2",
    turnKey: keyA,
  });
  expect(reloaded.readReusable(parent, () => null, keyB)).toBeNull();
});

test("createUnconfirmedSideChatForks handles throwing storage gracefully", () => {
  const brokenStorage: UnconfirmedSideChatForkStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  const store = createUnconfirmedSideChatForks(brokenStorage);
  const parent = { environmentId: "env-1", threadId: "t1" };
  store.write(parent, { targetThreadId: "s1", commandId: "c1" });
  expect(store.read(parent)).toEqual({ targetThreadId: "s1", commandId: "c1" });
  store.clear(parent, "c1");
  expect(store.read(parent)).toBeNull();
});

test("slash completion includes /side and /btw while running in steer mode and gates on eligibility", () => {
  const trigger = detectComposerCompletionTrigger("/", 1);
  expect(trigger).not.toBeNull();
  if (trigger === null || trigger.kind !== "slash-command") return;

  const runningParent = makeThread({ id: "t1", status: "running", activeRunId: "r1" });
  const items = getAvailableSlashCommands(
    {
      thread: runningParent,
      runs: [{ status: "running" }],
      attachmentCount: 0,
      hasPendingQuote: false,
      effectiveRunningMode: "steer",
      sideChatAvailable: true,
    },
    trigger,
  );
  expect(items.some((item) => item.id === "side")).toBe(true);
  expect(items.some((item) => item.id === "btw")).toBe(true);

  const sideChatThread = makeThread({
    id: "s1",
    sideChat: true,
    lineage: { parentThreadId: "t1", relationshipToParent: "fork", rootThreadId: "t1" },
  });
  const disabledItems = getAvailableSlashCommands(
    {
      thread: sideChatThread,
      runs: [],
      attachmentCount: 0,
      hasPendingQuote: false,
      effectiveRunningMode: "steer",
    },
    trigger,
  );
  expect(disabledItems.some((item) => item.id === "side")).toBe(false);
  expect(disabledItems.some((item) => item.id === "btw")).toBe(false);
});

test("createSideChatController reuses unconfirmed forks, cleans up failed sends, and guards concurrency", async () => {
  const threads: ThreadShell[] = [makeThread({ id: "t-parent", itemCount: 2 })];
  const drafts = new Map<string, string>();
  const dispatched: Array<Record<string, unknown>> = [];
  const deleted: Array<{ threadId: string; onlyIfUnused?: boolean }> = [];
  const opened: Array<{ threadId: string; initialDraft?: string }> = [];
  const errors: string[] = [];
  const { storage } = makeMemoryStorage();

  let forkBehavior: "ok" | "network-error" = "network-error";
  let sendBehavior: "ok" | "reject" = "ok";

  const fakeStore = {
    threads: () => threads,
  } as unknown as EnvironmentStore;

  const makeReceipt = (
    commandId: string,
    commandType: string,
    aggregateId: string,
    resultSequence: number,
    status: "accepted" | "rejected" = "accepted",
    error?: string,
  ): CommandReceipt => ({
    commandId,
    aggregateKind: "thread",
    aggregateId,
    commandType,
    acceptedAt: "2026-12-24T10:00:00Z",
    resultSequence,
    status,
    ...(error !== undefined ? { error } : {}),
  });

  const fakeRegistry = {
    getStore: () => fakeStore,
    getDraft: (envId: string, tid: string) => drafts.get(`${envId}:${tid}`) ?? "",
    setDraft: (envId: string, tid: string, text: string) => {
      drafts.set(`${envId}:${tid}`, text);
    },
    dispatchCommand: async (_envId: string, cmd: Record<string, unknown>): Promise<CommandReceipt> => {
      dispatched.push(cmd);
      if (cmd.type === "threadFork") {
        if (forkBehavior === "network-error") {
          throw new Error("Socket dropped");
        }
        threads.push(
          makeThread({
            id: cmd.newThreadId as string,
            sideChat: true,
            title: (cmd.title as string) ?? "Side chat",
            lineage: {
              parentThreadId: cmd.sourceThreadId as string,
              relationshipToParent: "fork",
              rootThreadId: cmd.sourceThreadId as string,
            },
          }),
        );
        return makeReceipt(cmd.commandId as string, "threadFork", cmd.newThreadId as string, 1);
      }
      if (cmd.type === "runSendMessage") {
        if (sendBehavior === "reject") {
          throw new CommandRejectedError(
            { code: "provider_unavailable", message: "Provider unavailable", retryable: false },
            makeReceipt(
              cmd.commandId as string,
              "runSendMessage",
              cmd.threadId as string,
              2,
              "rejected",
              "Provider unavailable",
            ),
          );
        }
        return makeReceipt(cmd.commandId as string, "runSendMessage", cmd.threadId as string, 2);
      }
      return makeReceipt(
        (cmd as unknown as OrchestrationCommand & { commandId?: string }).commandId ?? "x",
        String(cmd.type ?? "unknown"),
        String(cmd.threadId ?? "t-parent"),
        3,
      );
    },
    deleteThread: async (
      _envId: string,
      threadId: string,
      options?: { onlyIfUnused?: boolean },
    ): Promise<CommandReceipt> => {
      deleted.push({ threadId, ...(options?.onlyIfUnused !== undefined ? { onlyIfUnused: options.onlyIfUnused } : {}) });
      return makeReceipt("del", "threadDelete", threadId, 4);
    },
  } as unknown as ClientRegistry;

  const controller = createSideChatController({
    registry: fakeRegistry,
    getParentRef: () => ({ environmentId: "env-1", threadId: "t-parent" }),
    onOpenSideChatTab: (req) => opened.push(req),
    onError: (msg) => errors.push(msg),
    storage,
  });

  // First attempt fails with a network drop — keeps targetThreadId/commandId for retry.
  const firstOk = await controller.open({ prompt: "Hello side chat" });
  expect(firstOk).toBe(false);
  expect(errors.length).toBe(1);
  const firstFork = dispatched[0]!;
  expect(firstFork.type).toBe("threadFork");

  // Retry succeeds and reuses the exact same newThreadId and commandId.
  forkBehavior = "ok";
  const secondOk = await controller.open({ prompt: "Hello side chat" });
  expect(secondOk).toBe(true);
  const secondFork = dispatched[1]!;
  expect(secondFork.newThreadId).toBe(firstFork.newThreadId);
  expect(secondFork.commandId).toBe(firstFork.commandId);
  expect(opened.length).toBe(1);
  expect(opened[0]!.threadId).toBe(firstFork.newThreadId);

  // Send failure on a fresh fork discards the unused side chat with onlyIfUnused: true.
  sendBehavior = "reject";
  const thirdOk = await controller.open({ prompt: "Will fail" });
  expect(thirdOk).toBe(false);
  expect(deleted.length).toBe(1);
  expect(deleted[0]!.onlyIfUnused).toBe(true);

  // openDraft creates an empty side chat and pre-fills its draft without sending.
  const draftOk = await controller.openDraft({ draft: "Draft question" });
  expect(draftOk).toBe(true);
  const lastOpened = opened[opened.length - 1]!;
  expect(lastOpened.initialDraft).toBe("Draft question");
  expect(drafts.get(`env-1:${lastOpened.threadId}`)).toBe("Draft question");

  // Closing an unused side chat deletes it with onlyIfUnused: true.
  const closed = await controller.closeUnusedSideChat("env-1", lastOpened.threadId);
  expect(closed).toBe(true);
  expect(deleted.length).toBe(2);
  expect(deleted[1]).toEqual({ threadId: lastOpened.threadId, onlyIfUnused: true });
});

test("createSideChatController allocates fresh IDs when switching between shared and sandbox modes", async () => {
  const { storage } = makeMemoryStorage();
  const threads: ThreadShell[] = [makeThread({ id: "t-parent" })];
  const dispatched: Array<Record<string, unknown>> = [];
  let failNextFork = true;

  const fakeStore = {
    threads: () => threads,
  } as unknown as EnvironmentStore;

  const makeReceipt = (commandId: string, commandType: string, aggregateId: string): CommandReceipt => ({
    commandId,
    aggregateKind: "thread",
    aggregateId,
    commandType,
    acceptedAt: "2027-01-01T10:00:00Z",
    resultSequence: 1,
    status: "accepted",
  });

  const fakeRegistry = {
    getStore: () => fakeStore,
    getDraft: () => "",
    setDraft: () => undefined,
    dispatchCommand: async (_envId: string, cmd: Record<string, unknown>): Promise<CommandReceipt> => {
      dispatched.push(cmd);
      if (cmd.type === "threadFork" && failNextFork) {
        failNextFork = false;
        throw new Error("Socket dropped");
      }
      if (cmd.type === "threadFork") {
        threads.push(
          makeThread({
            id: cmd.newThreadId as string,
            sideChat: true,
            title: (cmd.title as string) ?? "Side chat",
            lineage: {
              parentThreadId: cmd.sourceThreadId as string,
              relationshipToParent: "fork",
              rootThreadId: cmd.sourceThreadId as string,
            },
          }),
        );
      }
      return makeReceipt(cmd.commandId as string, String(cmd.type), String(cmd.newThreadId ?? cmd.threadId));
    },
    deleteThread: async (_envId: string, threadId: string): Promise<CommandReceipt> =>
      makeReceipt("del", "threadDelete", threadId),
  } as unknown as ClientRegistry;

  const controller = createSideChatController({
    registry: fakeRegistry,
    getParentRef: () => ({ environmentId: "env-1", threadId: "t-parent" }),
    onOpenSideChatTab: () => undefined,
    onError: () => undefined,
    storage,
  });

  // 1. Shared fork drops mid-flight, leaving an unconfirmed shared attempt.
  expect(await controller.open({ sandbox: false })).toBe(false);
  const sharedFork = dispatched[0]!;
  expect(sharedFork.workspaceMode).toBeUndefined();
  expect(sharedFork.workspaceBackend).toBeUndefined();

  // 2. Switching to sandbox allocates fresh IDs and sends isolated LayerFS fields.
  expect(await controller.open({ sandbox: true })).toBe(true);
  const sandboxFork = dispatched[1]!;
  expect(sandboxFork.newThreadId).not.toBe(sharedFork.newThreadId);
  expect(sandboxFork.commandId).not.toBe(sharedFork.commandId);
  expect(sandboxFork.workspaceMode).toBe("worktree");
  expect(sandboxFork.workspaceBackend).toBe("layerfs");

  // 3. Unconfirmed sandbox fork followed by shared request also allocates fresh IDs.
  failNextFork = true;
  expect(await controller.open({ sandbox: true })).toBe(false);
  const droppedSandboxFork = dispatched[2]!;
  expect(droppedSandboxFork.workspaceMode).toBe("worktree");

  expect(await controller.open({ sandbox: false })).toBe(true);
  const retrySharedFork = dispatched[3]!;
  expect(retrySharedFork.newThreadId).toBe(sharedFork.newThreadId);
  expect(retrySharedFork.commandId).toBe(sharedFork.commandId);
  expect(retrySharedFork.newThreadId).not.toBe(droppedSandboxFork.newThreadId);
  expect(retrySharedFork.commandId).not.toBe(droppedSandboxFork.commandId);
  expect(retrySharedFork.workspaceMode).toBeUndefined();
  expect(retrySharedFork.workspaceBackend).toBeUndefined();
});
