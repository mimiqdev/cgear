import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, ThreadDetail, ThreadId, ThreadShell } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { createComposerCompletionController } from "./composerCompletionController";
import { composerContextKey } from "./composerDraftState";

function makeThread(id: ThreadId, title: string, archivedAt: string | null = null): ThreadShell {
  return {
    id,
    title,
    archivedAt,
    projectId: "proj-1",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    status: "idle",
    activeRunId: null,
    queueHeld: false,
  } as unknown as ThreadShell;
}

function setup() {
  const envId = "env-comp" as EnvironmentId;
  const threadId = `th-comp-${Math.random().toString(36).slice(2)}` as ThreadId;
  const ctxKey = composerContextKey(envId, threadId);
  const draft = signal("");
  const composerFocusWithin = signal(false);
  const threads = signal<ThreadShell[]>([
    makeThread(threadId, "Current thread"),
    makeThread("th-alpha" as ThreadId, "Alpha review"),
    makeThread("th-beta" as ThreadId, "Beta deploy"),
    makeThread("th-arch" as ThreadId, "Archived thread", "2026-01-01T00:00:00.000Z"),
  ]);
  const chipCalls: Array<unknown> = [];
  const selectionCalls: Array<{ start: number; end: number }> = [];
  let focusCalls = 0;
  const storage = new Map<string, string>();
  const registry = {
    activeEnvironmentId: () => envId,
    listFiles: async () => [],
    searchFiles: async () => ({ matches: [] }),
    getStorageValue: (k: string) => storage.get(k) ?? null,
    setStorageValue: async (k: string, v: string) => {
      storage.set(k, v);
    },
  } as unknown as ClientRegistry;

  const ctrl = createComposerCompletionController({
    registry,
    currentComposerKey: () => ctxKey,
    targetThreadId: () => threadId,
    draft,
    threads,
    activeThread: () => threads()[0] ?? null,
    detail: () => ({ thread: threads()[0]!, runs: [], items: [] }) as unknown as ThreadDetail,
    attachmentCount: () => 0,
    getPendingQuote: () => null,
    effectiveRunningMode: () => "steer",
    getSideChatAvailable: () => true,
    getSideChatDisabledReason: () => null,
    composerFocusWithin,
    changeDraft: (v) => draft.set(v),
    setRowDraft: () => undefined,
    getActiveRowKey: () => ctxKey,
    replaceRangeWithContextChip: (rangeStart, rangeEnd, chip, trailingSpace) => {
      chipCalls.push({ rangeStart, rangeEnd, chip, trailingSpace });
      return false;
    },
    setEditorSelection: (start, end) => selectionCalls.push({ start, end }),
    focusEditor: () => {
      focusCalls += 1;
    },
  });

  return {
    ctrl,
    draft,
    chipCalls,
    selectionCalls,
    getFocusCalls: () => focusCalls,
  };
}

describe("createComposerCompletionController", () => {
  test("filters thread mentions excluding current and archived threads", () => {
    const s = setup();
    s.draft.set("check @thread:al");
    expect(s.ctrl.isThreadMentionQuery()).toBe(true);
    expect(s.ctrl.threadSuggestions().map((t) => t.threadId)).toEqual(["th-alpha"]);
    expect(s.ctrl.mentionMenuOpen()).toBe(true);

    s.ctrl.dismissCompletion();
    expect(s.ctrl.activeTrigger()).toBeNull();
    expect(s.ctrl.mentionMenuOpen()).toBe(false);
  });

  test("cycles completion highlight with moveMention and inserts fallback text on applyCompletion", async () => {
    const s = setup();
    s.draft.set("see @thread:");
    expect(s.ctrl.completionItems().length).toBe(2);
    expect(s.ctrl.activeCompletionIndex()).toBe(0);

    s.ctrl.moveMention(1);
    expect(s.ctrl.activeCompletionIndex()).toBe(1);
    s.ctrl.moveMention(1);
    expect(s.ctrl.activeCompletionIndex()).toBe(0);

    s.ctrl.acceptMention();
    expect(s.chipCalls.length).toBe(1);
    expect(s.draft()).toBe("see @thread:th-alpha ");
    expect(s.ctrl.mentionMenuOpen()).toBe(false);

    await Promise.resolve();
    expect(s.selectionCalls.length).toBe(1);
    expect(s.getFocusCalls()).toBe(1);
  });

  test("keeps menu open and skips dismissal when drilling into a directory", () => {
    const s = setup();
    s.draft.set("@src");
    s.ctrl.mentionSuggestions.set([{ path: "src/ui", source: "dir" }]);
    s.ctrl.applyCompletion({
      id: "path:dir:src/ui",
      kind: "path",
      item: { path: "src/ui", source: "dir" },
    });
    expect(s.draft()).toBe("@src/ui/");
    expect(s.ctrl.dismissedCompletionKey()).toBeNull();
  });

  test("detects slash command trigger and surfaces matching commands", () => {
    const s = setup();
    s.draft.set("/side");
    expect(s.ctrl.activeTrigger()?.kind).toBe("slash-command");
    expect(s.ctrl.slashCommandSuggestions().length).toBeGreaterThan(0);
    expect(s.ctrl.mentionMenuOpen()).toBe(true);
  });
});
