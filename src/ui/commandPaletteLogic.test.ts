import { expect, test } from "nsh/test";

import {
  activeSubmenuView,
  buildCommandPaletteItems,
  createPaletteSearchState,
  effectiveSearchQuery,
  foldSearchQuery,
  isActionsOnlyQuery,
  isDefaultVisiblePaletteThread,
  reducePaletteSearchState,
  scoreSearchTerms,
  splitCommandKeywords,
  type CommandPaletteAdapterEntry,
} from "./commandPaletteLogic";
import type { ProjectId, ThreadId, ThreadShell } from "../contracts";

interface SampleEntry extends CommandPaletteAdapterEntry {
  readonly actionTag: string;
}

test("splitCommandKeywords deduplicates tokens across multiple inputs", () => {
  expect(
    splitCommandKeywords("theme dark  light", null, undefined, "dark system  theme", ""),
  ).toEqual(["theme", "dark", "light", "system"]);
  expect(splitCommandKeywords(null, undefined, "   ")).toEqual([]);
});

test("buildCommandPaletteItems maps entries to native CommandItem shape and deduplicates ids", () => {
  const entries: SampleEntry[] = [
    {
      id: "action:disabled",
      label: "Disabled action",
      group: "Quick actions",
      disabled: true,
      actionTag: "d",
    },
    {
      id: "thread:1",
      label: "Fix layout",
      keywords: ["studio", "main"],
      group: "Threads (1)",
      checked: true,
      actionTag: "t1",
    },
    {
      id: "thread:1",
      label: "Duplicate id ignored",
      group: "Threads (1)",
      actionTag: "dup",
    },
    {
      id: "action:settings",
      label: "Open Settings",
      keywords: ["preferences"],
      group: "Quick actions",
      shortcut: "mod+,",
      actionTag: "settings",
    },
  ];

  const mapped = buildCommandPaletteItems(entries);
  expect(mapped.firstEnabledId).toBe("thread:1");
  expect(mapped.items).toEqual([
    {
      id: "action:disabled",
      label: "Disabled action",
      group: "Quick actions",
      disabled: true,
    },
    {
      id: "thread:1",
      label: "Fix layout",
      keywords: ["studio", "main"],
      group: "Threads (1)",
      checked: true,
    },
    {
      id: "action:settings",
      label: "Open Settings",
      keywords: ["preferences"],
      group: "Quick actions",
      shortcut: "mod+,",
    },
  ]);
  expect(mapped.byId.get("thread:1")?.actionTag).toBe("t1");
  expect(mapped.byId.get("action:settings")?.actionTag).toBe("settings");
  expect(mapped.byId.size).toBe(3);
});

test("buildCommandPaletteItems returns null firstEnabledId when empty or all disabled", () => {
  expect(buildCommandPaletteItems([]).firstEnabledId).toBeNull();
  expect(
    buildCommandPaletteItems([
      { id: "a", label: "A", disabled: true },
      { id: "b", label: "B", disabled: true },
    ]).firstEnabledId,
  ).toBeNull();
});

test("palette search state handles actions-only prefix, folding, and submenu stack", () => {
  expect(isActionsOnlyQuery(">theme")).toBe(true);
  expect(effectiveSearchQuery(">theme")).toBe("theme");
  expect(isActionsOnlyQuery("theme")).toBe(false);
  expect(foldSearchQuery("  Café   Menu ")).toBe("cafe menu");

  const prefix = scoreSearchTerms("open", "Open Settings");
  const subseq = scoreSearchTerms("oset", "Open Settings");
  expect(prefix).not.toBeNull();
  expect(subseq).not.toBeNull();
  expect(prefix!.quality).toBeGreaterThan(subseq!.quality);

  let state = createPaletteSearchState("theme");
  state = reducePaletteSearchState(state, {
    type: "push",
    view: { id: "change-theme", title: "Change theme" },
  });
  expect(activeSubmenuView(state)?.id).toBe("change-theme");
  expect(state.query).toBe("");
  state = reducePaletteSearchState(state, { type: "query", query: "dark" });
  expect(state.query).toBe("dark");
  state = reducePaletteSearchState(state, { type: "back" });
  expect(activeSubmenuView(state)).toBeNull();
  expect(state.query).toBe("theme");
});

function makeThreadShell(overrides: Partial<ThreadShell> = {}): ThreadShell {
  return {
    id: (overrides.id ?? "thread-1") as ThreadId,
    projectId: (overrides.projectId ?? "proj-1") as ProjectId,
    title: overrides.title ?? "Thread",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "codex",
    modelSelection: {
      instanceId: "codex",
      model: "gpt-6.3-astra",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: overrides.lineage ?? {
      parentThreadId: null,
      rootThreadId: (overrides.id ?? "thread-1") as ThreadId,
      relationshipToParent: null,
    },
    status: overrides.status ?? "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
    archivedAt: overrides.archivedAt ?? null,
    ...overrides,
  };
}

test("isDefaultVisiblePaletteThread hides archived, settled, and inactive subagent children on empty query", () => {
  const activeTop = makeThreadShell({ id: "t-active" as ThreadId });
  const activeFork = makeThreadShell({
    id: "t-fork" as ThreadId,
    lineage: {
      parentThreadId: "t-active" as ThreadId,
      rootThreadId: "t-active" as ThreadId,
      relationshipToParent: "fork",
    },
  });
  const settledTop = makeThreadShell({
    id: "t-settled" as ThreadId,
    settledOverride: "settled",
  });
  const archivedTop = makeThreadShell({
    id: "t-archived" as ThreadId,
    archivedAt: "2026-12-29T01:00:00Z",
  });
  const completedSubagent = makeThreadShell({
    id: "t-sub-idle" as ThreadId,
    status: "idle",
    lineage: {
      parentThreadId: "t-active" as ThreadId,
      rootThreadId: "t-active" as ThreadId,
      relationshipToParent: "subagent",
    },
  });
  const runningSubagent = makeThreadShell({
    id: "t-sub-running" as ThreadId,
    status: "running",
    lineage: {
      parentThreadId: "t-active" as ThreadId,
      rootThreadId: "t-active" as ThreadId,
      relationshipToParent: "subagent",
    },
  });
  const pinnedSubagent = makeThreadShell({
    id: "t-sub-pinned" as ThreadId,
    status: "idle",
    pinnedAt: "2026-12-29T02:00:00Z",
    lineage: {
      parentThreadId: "t-active" as ThreadId,
      rootThreadId: "t-active" as ThreadId,
      relationshipToParent: "subagent",
    },
  });

  expect(isDefaultVisiblePaletteThread(activeTop)).toBe(true);
  expect(isDefaultVisiblePaletteThread(activeFork)).toBe(true);
  expect(isDefaultVisiblePaletteThread(runningSubagent)).toBe(true);
  expect(isDefaultVisiblePaletteThread(pinnedSubagent)).toBe(true);
  expect(isDefaultVisiblePaletteThread(settledTop)).toBe(false);
  expect(isDefaultVisiblePaletteThread(archivedTop)).toBe(false);
  expect(isDefaultVisiblePaletteThread(completedSubagent)).toBe(false);
  expect(isDefaultVisiblePaletteThread(completedSubagent, { isCurrent: true })).toBe(true);
  expect(isDefaultVisiblePaletteThread(settledTop, { isCurrent: true })).toBe(true);
});
