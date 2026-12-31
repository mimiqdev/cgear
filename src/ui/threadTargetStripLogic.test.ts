import { describe, expect, test } from "nsh/test";

import type { AuthScope, ModelSelection, ProjectShell, ThreadShell } from "../contracts";
import type { ConnectionState } from "../runtime";
import {
  commitMigratedComposerSnapshot,
  composerContextKey,
  getComposerSnapshot,
  hasInFlightAttachmentWork,
  hasStagedAttachments,
  hasWorkspaceRelativeAttachments,
  persistMigratedComposerStash,
} from "./composerDraftState";
import {
  formatTargetServerLabel,
  hasChildThreadsFor,
  isSessionOperable,
  isThreadTargetMutable,
  resolveAvailableTargetProjects,
  resolveAvailableTargetServers,
  resolveContextStripVisibility,
  resolveRetargetModelSelection,
  type TargetServerEntry,
} from "./threadTargetStripLogic";

const baseThread = (overrides: Partial<ThreadShell> = {}): ThreadShell =>
  ({
    id: "thread-1",
    projectId: null,
    title: "New thread",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  }) as ThreadShell;

const emptyDetail = (threadId = "thread-1") => ({
  thread: { id: threadId } as ThreadShell,
  runs: [] as unknown[],
  items: [] as unknown[],
});

const makeEntry = (
  environmentId: string,
  displayName: string,
  host: string,
  port: number,
  connectionState: ConnectionState,
  scopes: readonly AuthScope[] = ["orchestration:read", "orchestration:operate"],
): TargetServerEntry => ({
  environmentId,
  saved: { environmentId, displayName, host, port },
  store: {
    connectionState: () => connectionState,
    sessionScopes: () => scopes,
  },
});

const makeProject = (id: string, title: string): ProjectShell =>
  ({
    id,
    title,
    workspaceRoot: `/repos/${id}`,
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
  }) as ProjectShell;

describe("isThreadTargetMutable", () => {
  test("returns true only for an empty loaded standard local thread", () => {
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail("thread-1"),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(true);
  });

  test("returns false before thread detail finishes loading or when detail is stale", () => {
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: null,
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail("other-thread"),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
  });

  test("returns false once a thread has messages, runs, or an active provider session", () => {
    expect(
      isThreadTargetMutable({
        thread: baseThread({ itemCount: 1 }),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: { ...emptyDetail(), items: [{ id: "item-1" }] },
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread({ activeRunId: "run-1" }),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread({ latestRunId: "run-1" }),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: { ...emptyDetail(), runs: [{ id: "run-1" }] },
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread({ activeProviderThreadId: "prov-1" }),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
  });

  test("returns false for Topic Lead, Topic Worker, Side Chat, child-bearing, read-only, fenced, and busy threads", () => {
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: true,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: true,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: true,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread({ sideChat: true }),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
        isSideChat: true,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
        readOnly: true,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread({
          linkOrigin: {
            sourceEnvironmentId: "peer-1",
            linkId: "link-1",
            fenced: true,
          },
        }),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
      }),
    ).toBe(false);
    expect(
      isThreadTargetMutable({
        thread: baseThread(),
        detail: emptyDetail(),
        activeThreadId: "thread-1",
        isTopicLead: false,
        isTopicWorker: false,
        hasChildThreads: false,
        busy: true,
      }),
    ).toBe(false);
  });
});

describe("hasChildThreadsFor", () => {
  test("detects side chats and child forks while ignoring self and unrelated threads", () => {
    const parent = baseThread({ id: "parent-1" });
    const selfRef = baseThread({
      id: "parent-1",
      lineage: { parentThreadId: "parent-1", relationshipToParent: null, rootThreadId: "parent-1" },
    });
    const unrelated = baseThread({ id: "other-1" });
    const sideChat = baseThread({
      id: "side-1",
      sideChat: true,
      lineage: { parentThreadId: "parent-1", relationshipToParent: "fork", rootThreadId: "parent-1" },
    });

    expect(hasChildThreadsFor([parent, selfRef, unrelated], "parent-1")).toBe(false);
    expect(hasChildThreadsFor([parent, sideChat], "parent-1")).toBe(true);
    expect(hasChildThreadsFor([parent, sideChat], "other-1")).toBe(false);
  });
});

describe("retarget composer migration helpers", () => {
  test("detects staged and in-flight attachments", () => {
    expect(hasStagedAttachments({ attachments: [], pendingImages: 0 })).toBe(false);
    expect(hasStagedAttachments({ attachments: [], pendingImages: 1 })).toBe(true);
    expect(
      hasStagedAttachments({
        attachments: [{ id: "att-1", name: "a.png", mimeType: "image/png" }],
        pendingImages: 0,
      }),
    ).toBe(true);

    expect(hasInFlightAttachmentWork({ pendingImages: 0, attachmentStatuses: {} })).toBe(false);
    expect(hasInFlightAttachmentWork({ pendingImages: 1, attachmentStatuses: {} })).toBe(true);
    expect(
      hasInFlightAttachmentWork({
        pendingImages: 0,
        attachmentStatuses: { "att-1": { status: "uploading" } },
      }),
    ).toBe(true);
    expect(
      hasInFlightAttachmentWork({
        pendingImages: 0,
        attachmentStatuses: { "att-1": { status: "ready", source: "uploaded" } },
      }),
    ).toBe(false);
  });

  test("detects workspace-relative file attachments without flagging uploaded or inline attachments", () => {
    expect(
      hasWorkspaceRelativeAttachments({
        attachments: [],
        attachmentStatuses: {},
      }),
    ).toBe(false);
    expect(
      hasWorkspaceRelativeAttachments({
        attachments: [{ id: "att-up", name: "shot.png", mimeType: "image/png" }],
        attachmentStatuses: { "att-up": { status: "ready", source: "uploaded" } },
      }),
    ).toBe(false);
    expect(
      hasWorkspaceRelativeAttachments({
        attachments: [
          { id: "att-inline", name: "p.png", mimeType: "image/png", dataBase64: "YQ==" },
        ],
        attachmentStatuses: { "att-inline": { status: "ready", source: "inline-image" } },
      }),
    ).toBe(false);
    expect(
      hasWorkspaceRelativeAttachments({
        attachments: [
          { id: "att-ws", name: "blank.txt", mimeType: "text/plain", filePath: "   " },
        ],
        attachmentStatuses: {},
      }),
    ).toBe(false);
    expect(
      hasWorkspaceRelativeAttachments({
        attachments: [
          { id: "att-ws", name: "lib.rs", mimeType: "text/x-rust", filePath: "src/lib.rs" },
        ],
        attachmentStatuses: {},
      }),
    ).toBe(true);
    expect(
      hasWorkspaceRelativeAttachments({
        attachments: [{ id: "att-ws-status", name: "notes.md", mimeType: "text/markdown" }],
        attachmentStatuses: { "att-ws-status": { status: "ready", source: "workspace" } },
      }),
    ).toBe(true);
  });

  test("migrates attachments, statuses, and upload sources on same-server retarget and clears source", () => {
    const registry = {};
    const srcKey = composerContextKey("env-1", "th-old");
    const dstKey = composerContextKey("env-1", "th-new");
    const src = getComposerSnapshot(registry, srcKey);
    src.attachments = [{ id: "att-1", name: "spec.md", mimeType: "text/markdown" }];
    src.attachmentStatuses = { "att-1": { status: "failed", reason: "offline" } };
    src.pendingUploadSources.set("att-1", {
      name: "spec.md",
      mimeType: "text/markdown",
      dataBase64: "YQ==",
    });
    src.lastUploadErrorMessage = "offline";
    src.lastSendBlockError = "blocked";
    src.attachError = "attach err";
    const initialGen = src.attachmentGeneration;

    commitMigratedComposerSnapshot(registry, srcKey, dstKey, { includeAttachments: true });

    const dst = getComposerSnapshot(registry, dstKey);
    expect(dst.attachments).toEqual([{ id: "att-1", name: "spec.md", mimeType: "text/markdown" }]);
    expect(dst.attachmentStatuses).toEqual({ "att-1": { status: "failed", reason: "offline" } });
    expect(dst.pendingUploadSources.get("att-1")?.name).toBe("spec.md");
    expect(dst.lastUploadErrorMessage).toBe("offline");
    expect(dst.lastSendBlockError).toBe("blocked");
    expect(dst.attachError).toBe("attach err");

    expect(src.attachments).toEqual([]);
    expect(src.attachmentStatuses).toEqual({});
    expect(src.pendingUploadSources.size).toBe(0);
    expect(src.attachmentGeneration).toBe(initialGen + 1);
  });

  test("migrates stashed prompts and pins uploaded attachment entries to source server on cross-server retarget", async () => {
    const registry = {};
    const srcKey = composerContextKey("env-1", "th-old");
    const dstKey = composerContextKey("env-2", "th-new");
    const src = getComposerSnapshot(registry, srcKey);
    src.stashLoaded = true;
    src.stashDirty = true;
    src.stashedDrafts = [
      {
        id: "st-1",
        createdAt: "2026-12-31T00:00:00.000Z",
        prompt: "plain stash",
        attachments: [],
        droppedImageNames: [],
        unreadableImageNames: [],
      },
      {
        id: "st-2",
        createdAt: "2026-12-31T00:01:00.000Z",
        prompt: "uploaded stash",
        attachments: [
          {
            id: "att-up",
            name: "shot.png",
            mimeType: "image/png",
            kind: "image",
            uploaded: true,
          },
        ],
        droppedImageNames: [],
        unreadableImageNames: [],
      },
    ];

    const res = await persistMigratedComposerStash(registry, srcKey, dstKey, {
      sourceEnvironmentId: "env-1",
      sameServer: false,
    });
    expect(res.hasStash).toBe(true);

    const dst = getComposerSnapshot(registry, dstKey);
    expect(dst.stashedDrafts.map((entry) => entry.id)).toEqual(["st-1", "st-2"]);
    expect(dst.stashedDrafts[0]?.environmentId).toBeUndefined();
    expect(dst.stashedDrafts[1]?.environmentId).toBe("env-1");
  });

  test("skips attachment migration on cross-server retarget while clearing source", () => {
    const registry = {};
    const srcKey = composerContextKey("env-1", "th-old");
    const dstKey = composerContextKey("env-2", "th-new");
    const src = getComposerSnapshot(registry, srcKey);
    src.attachments = [{ id: "att-1", name: "a.png", mimeType: "image/png" }];
    src.attachmentStatuses = { "att-1": { status: "ready", source: "uploaded" } };

    commitMigratedComposerSnapshot(registry, srcKey, dstKey, { includeAttachments: false });

    const dst = getComposerSnapshot(registry, dstKey);
    expect(dst.attachments).toEqual([]);
    expect(dst.attachmentStatuses).toEqual({});
    expect(src.attachments).toEqual([]);
  });
});

describe("resolveAvailableTargetServers and labels", () => {
  test("returns only connected operable servers and disambiguates duplicate names", () => {
    const entries: TargetServerEntry[] = [
      makeEntry("env-1", "AgentHome", "10.0.0.1", 7319, "connected"),
      makeEntry("env-2", "AgentHome", "10.0.0.2", 7319, "connected", []),
      makeEntry("env-3", "OfflineBox", "10.0.0.3", 7319, "reconnecting"),
      makeEntry("env-4", "ReadOnlyBox", "10.0.0.4", 7319, "connected", ["orchestration:read"]),
      makeEntry("env-5", "   ", "127.0.0.1", 7320, "connected"),
    ];

    expect(resolveAvailableTargetServers(entries)).toEqual([
      { environmentId: "env-1", label: "AgentHome (10.0.0.1:7319)" },
      { environmentId: "env-2", label: "AgentHome (10.0.0.2:7319)" },
      { environmentId: "env-5", label: "127.0.0.1:7320" },
    ]);
    expect(isSessionOperable(["orchestration:read"])).toBe(false);
    expect(isSessionOperable(["orchestration:operate"])).toBe(true);
    expect(isSessionOperable([])).toBe(true);
    expect(
      formatTargetServerLabel({ displayName: "Dev", host: "127.0.0.1", port: 7319 }),
    ).toBe("Dev");
  });
});

describe("resolveAvailableTargetProjects", () => {
  test("returns an empty list when store is missing and copies store projects otherwise", () => {
    expect(resolveAvailableTargetProjects(null)).toEqual([]);
    const list = [makeProject("p1", "Alpha"), makeProject("p2", "Beta")];
    const result = resolveAvailableTargetProjects({ projects: () => list });
    expect(result.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(result).not.toBe(list);
  });
});

describe("resolveContextStripVisibility", () => {
  test("hides the strip for an unbound Topic Lead in a single-server setup", () => {
    expect(
      resolveContextStripVisibility({
        hasActiveThread: true,
        effectiveProjectId: null,
        isTopicLead: true,
        isTopicWorker: false,
        isSideChat: false,
        totalServerCount: 1,
        availableServerCount: 1,
        isTargetMutable: false,
        canRetargetServer: true,
        canRetargetProject: true,
        hasServerLabel: true,
      }),
    ).toEqual({
      showServerPicker: false,
      showServerIndicator: false,
      showProjectPicker: false,
      showProjectIndicator: false,
      showGitControls: false,
      showStrip: false,
    });
  });

  test("shows server and project pickers without git controls on a multi-server unsent standalone thread", () => {
    expect(
      resolveContextStripVisibility({
        hasActiveThread: true,
        effectiveProjectId: null,
        isTopicLead: false,
        isTopicWorker: false,
        isSideChat: false,
        totalServerCount: 2,
        availableServerCount: 2,
        isTargetMutable: true,
        canRetargetServer: true,
        canRetargetProject: true,
        hasServerLabel: true,
      }),
    ).toEqual({
      showServerPicker: true,
      showServerIndicator: false,
      showProjectPicker: true,
      showProjectIndicator: false,
      showGitControls: false,
      showStrip: true,
    });
  });

  test("falls back to read-only server indicator when only one paired server is operable", () => {
    expect(
      resolveContextStripVisibility({
        hasActiveThread: true,
        effectiveProjectId: null,
        isTopicLead: false,
        isTopicWorker: false,
        isSideChat: false,
        totalServerCount: 2,
        availableServerCount: 1,
        isTargetMutable: true,
        canRetargetServer: true,
        canRetargetProject: true,
        hasServerLabel: true,
      }),
    ).toEqual({
      showServerPicker: false,
      showServerIndicator: true,
      showProjectPicker: true,
      showProjectIndicator: false,
      showGitControls: false,
      showStrip: true,
    });
  });

  test("locks started standalone and project threads into read-only indicators", () => {
    expect(
      resolveContextStripVisibility({
        hasActiveThread: true,
        effectiveProjectId: null,
        isTopicLead: false,
        isTopicWorker: false,
        isSideChat: false,
        totalServerCount: 2,
        availableServerCount: 2,
        isTargetMutable: false,
        canRetargetServer: true,
        canRetargetProject: true,
        hasServerLabel: true,
      }),
    ).toEqual({
      showServerPicker: false,
      showServerIndicator: true,
      showProjectPicker: false,
      showProjectIndicator: true,
      showGitControls: false,
      showStrip: true,
    });

    expect(
      resolveContextStripVisibility({
        hasActiveThread: true,
        effectiveProjectId: "p1",
        isTopicLead: false,
        isTopicWorker: false,
        isSideChat: false,
        totalServerCount: 2,
        availableServerCount: 2,
        isTargetMutable: false,
        canRetargetServer: true,
        canRetargetProject: true,
        hasServerLabel: true,
      }),
    ).toEqual({
      showServerPicker: false,
      showServerIndicator: true,
      showProjectPicker: false,
      showProjectIndicator: false,
      showGitControls: true,
      showStrip: true,
    });
  });

  test("never shows pickers on Topic Worker or Side Chat threads", () => {
    for (const special of [
      { isTopicWorker: true, isSideChat: false },
      { isTopicWorker: false, isSideChat: true },
    ]) {
      const visibility = resolveContextStripVisibility({
        hasActiveThread: true,
        effectiveProjectId: "p1",
        isTopicLead: false,
        ...special,
        totalServerCount: 2,
        availableServerCount: 2,
        isTargetMutable: true,
        canRetargetServer: true,
        canRetargetProject: true,
        hasServerLabel: true,
      });
      expect(visibility.showServerPicker).toBe(false);
      expect(visibility.showProjectPicker).toBe(false);
      expect(visibility.showServerIndicator).toBe(true);
      expect(visibility.showGitControls).toBe(true);
    }
  });
});

describe("resolveRetargetModelSelection", () => {
  const current: ModelSelection = { instanceId: "codex", model: "gpt-6", options: [] };
  const preferred: ModelSelection = { instanceId: "pi", model: "preferred", options: [] };
  const fallback: ModelSelection = { instanceId: "pi", model: "fallback", options: [] };

  test("preserves current model on same-server project switch and resolves target model across servers", () => {
    expect(
      resolveRetargetModelSelection({
        sameServer: true,
        currentModelSelection: current,
        preferredTargetModel: preferred,
        fallbackTargetModel: fallback,
      }),
    ).toBe(current);
    expect(
      resolveRetargetModelSelection({
        sameServer: false,
        currentModelSelection: current,
        preferredTargetModel: preferred,
        fallbackTargetModel: fallback,
      }),
    ).toBe(preferred);
    expect(
      resolveRetargetModelSelection({
        sameServer: false,
        currentModelSelection: current,
        preferredTargetModel: null,
        fallbackTargetModel: fallback,
      }),
    ).toBe(fallback);
  });
});
