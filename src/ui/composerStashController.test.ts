import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { composerContextKey, getComposerSnapshot } from "./composerDraftState";
import {
  STASH_ROW_HEIGHT,
  STASH_VIEWPORT_HEIGHT,
  computeStashScrollOffset,
  createComposerStashController,
  formatQuotedPrefix,
} from "./composerStashController";

function createTestRegistry(envId: EnvironmentId, threadId: ThreadId) {
  const drafts = new Map<string, string>();
  const storage = new Map<string, string>();
  const key = (e: EnvironmentId, t: ThreadId) => `${e}:${t}`;
  const registry = {
    activeEnvironmentId: () => envId,
    activeThreadId: () => threadId,
    getConnection: () => ({ id: "conn-1" }),
    getDraft: (e: EnvironmentId, t: ThreadId) => drafts.get(key(e, t)) ?? "",
    setDraft: async (e: EnvironmentId, t: ThreadId, v: string) => {
      drafts.set(key(e, t), v);
    },
    getStorageValue: (k: string) => storage.get(k) ?? null,
    setStorageValue: async (k: string, v: string) => {
      storage.set(k, v);
    },
    verifyAttachment: async () => "ok" as const,
  };
  return { registry: registry as unknown as ClientRegistry, drafts };
}

function setup() {
  const envId = "env-stash" as EnvironmentId;
  const threadId = `th-stash-${Math.random().toString(36).slice(2)}` as ThreadId;
  const ctxKey = composerContextKey(envId, threadId);
  const { registry } = createTestRegistry(envId, threadId);
  const draft = signal("");
  const imeComposing = signal(false);
  const composerFocusWithin = signal(true);
  const mentionMenuOpen = signal(false);
  let clearedCount = 0;
  let focusedCount = 0;
  const selectionUpdates: Array<unknown> = [];

  const ctrl = createComposerStashController({
    registry,
    currentComposerKey: () => ctxKey,
    targetThreadId: () => threadId,
    draft,
    getPendingQuote: () => null,
    mentionMenuOpen,
    imeComposing,
    composerFocusWithin,
    changeDraft: (v) => draft.set(v),
    clearComposer: () => {
      clearedCount += 1;
      draft.set("");
    },
    dismissCompletion: () => undefined,
    focusComposer: () => {
      focusedCount += 1;
    },
    commitComposition: () => undefined,
    focusComposerAtEnd: () => {
      focusedCount += 1;
    },
    setRowDraft: () => undefined,
    setComposerSelection: (r) => selectionUpdates.push(r),
    setDismissedCompletionKey: () => undefined,
    setSnapshotAttachments: (k, v) => {
      getComposerSnapshot(registry, k).attachments = v;
    },
    setSnapshotStatuses: (k, v) => {
      getComposerSnapshot(registry, k).attachmentStatuses = v;
    },
  });

  return {
    ctrl,
    registry,
    ctxKey,
    draft,
    imeComposing,
    mentionMenuOpen,
    getClearedCount: () => clearedCount,
    getFocusedCount: () => focusedCount,
    selectionUpdates,
  };
}

describe("composerStashController helpers", () => {
  test("computeStashScrollOffset keeps highlighted row inside viewport", () => {
    expect(computeStashScrollOffset(0, 120)).toBe(0);
    expect(computeStashScrollOffset(1, 0)).toBe(0);
    const farIndex = Math.ceil(STASH_VIEWPORT_HEIGHT / STASH_ROW_HEIGHT) + 2;
    expect(computeStashScrollOffset(farIndex, 0)).toBe(
      (farIndex + 1) * STASH_ROW_HEIGHT - STASH_VIEWPORT_HEIGHT,
    );
  });

  test("formatQuotedPrefix prefixes every line and appends blank line", () => {
    expect(formatQuotedPrefix("line 1\nline 2")).toBe("> line 1\n> line 2\n\n");
  });
});

describe("createComposerStashController", () => {
  test("navigates sent history up and down and restores draft on exit", async () => {
    const s = setup();
    s.ctrl.recordSentHistoryForContext(s.ctxKey, "first prompt");
    s.ctrl.recordSentHistoryForContext(s.ctxKey, "second prompt");
    expect(s.ctrl.sentHistory()).toEqual(["first prompt", "second prompt"]);
    expect(s.ctrl.historyUpArmed()).toBe(true);
    expect(s.ctrl.historyDownArmed()).toBe(false);

    expect(s.ctrl.navigateHistory("up")).toBe(true);
    expect(s.draft()).toBe("second prompt");
    expect(s.ctrl.historyIndex()).toBe(1);
    expect(s.ctrl.historyDownArmed()).toBe(true);

    await Promise.resolve();
    expect(s.ctrl.navigateHistory("up")).toBe(true);
    expect(s.draft()).toBe("first prompt");

    await Promise.resolve();
    expect(s.ctrl.navigateHistory("down")).toBe(true);
    expect(s.draft()).toBe("second prompt");

    await Promise.resolve();
    expect(s.ctrl.navigateHistory("down")).toBe(true);
    expect(s.draft()).toBe("");
    expect(s.ctrl.historyIndex()).toBe(-1);
  });

  test("stashDraft, moveStashHighlight, restoreStashedDraft, and deleteStashedDraft round-trip", async () => {
    const s = setup();
    s.draft.set("  keep indent\nsecond line  ");
    await s.ctrl.stashDraft();
    expect(s.getClearedCount()).toBe(1);
    expect(s.ctrl.stashedDrafts().length).toBe(1);
    expect(s.ctrl.stashedDrafts()[0]?.prompt).toBe("  keep indent\nsecond line");

    s.draft.set("another draft");
    await s.ctrl.stashDraft();
    expect(s.ctrl.stashedDrafts().length).toBe(2);

    s.ctrl.toggleStashPanel();
    expect(s.ctrl.stashMenuOpen()).toBe(true);
    expect(s.ctrl.activeStashIndex()).toBe(0);
    s.ctrl.moveStashHighlight(1);
    expect(s.ctrl.activeStashIndex()).toBe(1);
    s.ctrl.moveStashHighlight(1);
    expect(s.ctrl.activeStashIndex()).toBe(0);

    s.mentionMenuOpen.set(true);
    expect(s.ctrl.stashMenuOpen()).toBe(false);
    s.mentionMenuOpen.set(false);

    await s.ctrl.restoreStashedDraft(0);
    expect(s.draft()).toBe("another draft");
    expect(s.ctrl.stashedDrafts().length).toBe(1);
    expect(s.selectionUpdates.length).toBeGreaterThan(0);

    await s.ctrl.deleteStashedDraft(0);
    expect(s.ctrl.stashedDrafts()).toEqual([]);
    expect(s.ctrl.stashPanelOpen()).toBe(false);
    expect(s.getFocusedCount()).toBeGreaterThan(0);
  });
});
