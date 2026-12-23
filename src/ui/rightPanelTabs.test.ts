import { expect, test } from "nsh/test";

import type { ThreadId } from "../contracts";
import {
  adjacentRightPanelSurfaceId,
  clampRightPanelTabScrollOffset,
  closeRightPanelSurfaces,
  createRightPanelDragPayload,
  moveRightPanelSurfaces,
  moveRightPanelSurfacesByStep,
  parseRightPanelDragPayload,
  planReopenRightPanelSurface,
  pruneRightPanelSelection,
  reopenAllRightPanelSurfaces,
  resolveTabDragAutoScrollDirection,
  rightPanelSelectionIds,
  shiftClickSelection,
  toggleRightPanelSelection,
} from "./rightPanelTabs";
import {
  createRightPanelSessionCache,
  readRightPanelSurfacesForContext,
  rightPanelContextKey,
  sanitizePersistedRightPanelSurfacesByContext,
  writeRightPanelSurfacesForContext,
  type AnyRightPanelSurface,
  type WebStorageLike,
} from "./workspaceLayout";

type TestSurface = AnyRightPanelSurface;

const changes: TestSurface = { id: "changes", kind: "changes" };
const files: TestSurface = { id: "files", kind: "files" };
const terminal: TestSurface = { id: "terminal", kind: "terminal" };
const peers: TestSurface = { id: "peers", kind: "peers" };
const subagents: TestSurface = { id: "subagents", kind: "subagents" };
const subA = "thr-sub-a" as ThreadId;
const subB = "thr-sub-b" as ThreadId;
const threadA = { id: `thread:${subA}`, kind: "thread", threadId: subA } as TestSurface;
const threadB = { id: `thread:${subB}`, kind: "thread", threadId: subB } as TestSurface;

function ids(surfaces: readonly { readonly id: string }[]): string[] {
  return surfaces.map((surface) => surface.id);
}

function createMemoryStorage(): WebStorageLike & { dump: () => Record<string, string> } {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    dump: () => Object.fromEntries(data.entries()),
  };
}

test("selection ranges follow the active tab, scope, and Shift-click toggle", () => {
  const list = [changes, files, terminal, peers];
  expect(rightPanelSelectionIds(list, "files", null, "ctx")).toEqual([]);
  expect(
    rightPanelSelectionIds(list, "files", shiftClickSelection("files", "files", "ctx"), "ctx"),
  ).toEqual([]);
  expect(shiftClickSelection(null, "files", "ctx")).toBeNull();

  const forward = shiftClickSelection("files", "peers", "ctx");
  expect(forward).toEqual({ scope: "ctx", anchorId: "files", endId: "peers" });
  expect(rightPanelSelectionIds(list, "files", forward, "ctx")).toEqual([
    "files",
    "terminal",
    "peers",
  ]);

  const reverse = shiftClickSelection("peers", "files", "ctx");
  expect(rightPanelSelectionIds(list, "peers", reverse, "ctx")).toEqual([
    "files",
    "terminal",
    "peers",
  ]);
  expect(rightPanelSelectionIds(list, "files", forward, "other-ctx")).toEqual([]);
  expect(rightPanelSelectionIds(list, "terminal", forward, "ctx")).toEqual([]);
  expect(
    rightPanelSelectionIds(list, "files", { scope: "ctx", anchorId: "files", endId: "missing" }, "ctx"),
  ).toEqual([]);
});

test("touch selection toggles arbitrary tabs and prunes closed or duplicate ids", () => {
  const toggled = toggleRightPanelSelection([], "files");
  expect(toggled).toEqual(["files"]);
  expect(toggleRightPanelSelection(toggled, "peers")).toEqual(["files", "peers"]);
  expect(toggleRightPanelSelection(["files", "peers"], "files")).toEqual(["peers"]);
  expect(toggleRightPanelSelection(["files"], "files")).toEqual([]);

  expect(
    pruneRightPanelSelection(
      ["files", "closed", "peers", "files", "terminal"],
      ["changes", "files", "peers"],
    ),
  ).toEqual(["files", "peers"]);
  expect(pruneRightPanelSelection(["closed"], ["changes", "files"])).toEqual([]);
});

test("group and keyboard moves match T3 insertion order", () => {
  const list = [changes, files, terminal, peers];
  expect(ids(moveRightPanelSurfaces(list, [terminal.id], changes.id))).toEqual([
    "terminal",
    "changes",
    "files",
    "peers",
  ]);
  expect(ids(moveRightPanelSurfaces(list, [changes.id], peers.id))).toEqual([
    "files",
    "terminal",
    "peers",
    "changes",
  ]);
  expect(ids(moveRightPanelSurfaces(list, [files.id, terminal.id], changes.id))).toEqual([
    "files",
    "terminal",
    "changes",
    "peers",
  ]);
  expect(ids(moveRightPanelSurfaces(list, [files.id, terminal.id], peers.id))).toEqual([
    "changes",
    "peers",
    "files",
    "terminal",
  ]);
  expect(ids(moveRightPanelSurfaces(list, [files.id], files.id))).toEqual(ids(list));
  expect(ids(moveRightPanelSurfaces(list, [files.id], "missing"))).toEqual(ids(list));
  expect(ids(moveRightPanelSurfaces(list, [], changes.id))).toEqual(ids(list));

  expect(ids(moveRightPanelSurfacesByStep(list, [files.id, terminal.id], -1))).toEqual([
    "files",
    "terminal",
    "changes",
    "peers",
  ]);
  expect(ids(moveRightPanelSurfacesByStep(list, [files.id, terminal.id], 1))).toEqual([
    "changes",
    "peers",
    "files",
    "terminal",
  ]);
  expect(ids(moveRightPanelSurfacesByStep(list, [changes.id], -1))).toEqual(ids(list));
  expect(ids(moveRightPanelSurfacesByStep(list, [peers.id], 1))).toEqual(ids(list));
  expect(ids(moveRightPanelSurfacesByStep(list, [], 1))).toEqual(ids(list));

  expect(adjacentRightPanelSurfaceId(list, "changes", -1)).toBe("peers");
  expect(adjacentRightPanelSurfaceId(list, "peers", 1)).toBe("changes");
  expect(adjacentRightPanelSurfaceId(list, "files", 1)).toBe("terminal");
  expect(adjacentRightPanelSurfaceId([], "files", 1)).toBeNull();
});

test("drag payload carries selected groups and rejects malformed values", () => {
  expect(createRightPanelDragPayload("terminal", ["files", "terminal", "peers"])).toEqual({
    type: "right-panel-tabs",
    draggedId: "terminal",
    ids: ["files", "terminal", "peers"],
    wasSelected: true,
  });
  expect(createRightPanelDragPayload("terminal", ["files"])).toEqual({
    type: "right-panel-tabs",
    draggedId: "terminal",
    ids: ["terminal"],
    wasSelected: false,
  });
  expect(
    parseRightPanelDragPayload({
      type: "right-panel-tabs",
      draggedId: "terminal",
      ids: ["files", "terminal", "files"],
      wasSelected: true,
    }),
  ).toEqual({
    type: "right-panel-tabs",
    draggedId: "terminal",
    ids: ["files", "terminal"],
    wasSelected: true,
  });
  expect(parseRightPanelDragPayload(null)).toBeNull();
  expect(parseRightPanelDragPayload({ type: "other", draggedId: "a", ids: ["a"] })).toBeNull();
  expect(parseRightPanelDragPayload({ type: "right-panel-tabs", draggedId: "a", ids: [] })).toBeNull();
  expect(
    parseRightPanelDragPayload({ type: "right-panel-tabs", draggedId: "a", ids: ["b"] }),
  ).toBeNull();
  expect(
    parseRightPanelDragPayload({ type: "right-panel-tabs", draggedId: "a", ids: ["a", ""] }),
  ).toBeNull();
});

test("batch close records T3 reopen order, resets to Changes, and honors active constraints", () => {
  const base = {
    surfaces: [changes, files, terminal, peers],
    activeSurfaceId: files.id,
    closedSurfaces: [] as TestSurface[],
    fallbackSurface: changes,
    maxClosed: 10,
  };
  const selected = closeRightPanelSurfaces({ ...base, closingIds: [files.id, peers.id] });
  expect(ids(selected.surfaces)).toEqual(["changes", "terminal"]);
  expect(selected.activeSurfaceId).toBe("terminal");
  expect(selected.closedPanel).toBe(false);
  expect(selected.closedActive).toBe(true);
  expect(ids(selected.closedSurfaces)).toEqual(["peers", "files"]);

  const closedAll = closeRightPanelSurfaces({
    surfaces: [changes, files, terminal, peers],
    activeSurfaceId: peers.id,
    closedSurfaces: [],
    closingIds: [changes.id, files.id, terminal.id, peers.id],
    fallbackSurface: changes,
    maxClosed: 10,
  });
  expect(ids(closedAll.surfaces)).toEqual(["changes"]);
  expect(closedAll.activeSurfaceId).toBe("changes");
  expect(closedAll.closedPanel).toBe(true);
  expect(closedAll.closedActive).toBe(true);
  expect(ids(closedAll.closedSurfaces)).toEqual(["files", "terminal", "peers"]);

  const closeActiveWithNeighbor = closeRightPanelSurfaces({
    surfaces: [changes, files, terminal, peers],
    activeSurfaceId: terminal.id,
    closedSurfaces: [],
    closingIds: [files.id, terminal.id],
    fallbackSurface: changes,
    maxClosed: 10,
  });
  expect(ids(closeActiveWithNeighbor.surfaces)).toEqual(["changes", "peers"]);
  expect(closeActiveWithNeighbor.activeSurfaceId).toBe("peers");
  expect(ids(closeActiveWithNeighbor.closedSurfaces)).toEqual(["files", "terminal"]);

  const closeDefaultWithSurvivor = closeRightPanelSurfaces({
    surfaces: [changes, files],
    activeSurfaceId: changes.id,
    closedSurfaces: [],
    closingIds: [changes.id],
    fallbackSurface: changes,
    maxClosed: 10,
  });
  expect(ids(closeDefaultWithSurvivor.surfaces)).toEqual(["files"]);
  expect(closeDefaultWithSurvivor.activeSurfaceId).toBe("files");
  expect(ids(closeDefaultWithSurvivor.closedSurfaces)).toEqual(["changes"]);

  const closeOthers = closeRightPanelSurfaces({
    surfaces: [changes, files, terminal, peers],
    activeSurfaceId: peers.id,
    closedSurfaces: [],
    closingIds: [changes.id, terminal.id, peers.id],
    fallbackSurface: changes,
    maxClosed: 10,
    forcedActiveId: files.id,
  });
  expect(ids(closeOthers.surfaces)).toEqual(["files"]);
  expect(closeOthers.activeSurfaceId).toBe("files");
  expect(ids(closeOthers.closedSurfaces)).toEqual(["changes", "terminal", "peers"]);

  const closeRight = closeRightPanelSurfaces({
    surfaces: [changes, files, terminal, peers],
    activeSurfaceId: peers.id,
    closedSurfaces: [],
    closingIds: [terminal.id, peers.id],
    fallbackSurface: changes,
    maxClosed: 10,
    fallbackActiveId: files.id,
  });
  expect(ids(closeRight.surfaces)).toEqual(["changes", "files"]);
  expect(closeRight.activeSurfaceId).toBe("files");
  expect(ids(closeRight.closedSurfaces)).toEqual(["terminal", "peers"]);

  const capped = closeRightPanelSurfaces({
    surfaces: [changes, files, terminal, peers],
    activeSurfaceId: peers.id,
    closedSurfaces: [subagents],
    closingIds: [files.id, terminal.id],
    fallbackSurface: changes,
    maxClosed: 2,
  });
  expect(ids(capped.closedSurfaces)).toEqual(["files", "terminal"]);
});

test("reopen pops newest closed tab, skips open/unavailable tabs, and reopens all in order", () => {
  const plan = planReopenRightPanelSurface(
    [changes, files],
    [terminal, peers, files],
    () => true,
  );
  expect(plan.surface?.id).toBe("peers");
  expect(ids(plan.closedSurfaces)).toEqual(["terminal"]);

  const skipUnavailable = planReopenRightPanelSurface(
    [changes],
    [files, threadA, threadB],
    (surface) => surface.kind !== "thread" || surface.threadId === subB,
  );
  expect(skipUnavailable.surface?.id).toBe(threadB.id);
  expect(ids(skipUnavailable.closedSurfaces)).toEqual(["files", threadA.id]);

  const skipOpen = planReopenRightPanelSurface(
    [changes, peers],
    [terminal, peers],
    () => true,
  );
  expect(skipOpen.surface?.id).toBe("terminal");
  expect(skipOpen.closedSurfaces).toEqual([]);

  expect(planReopenRightPanelSurface([changes], [], () => true)).toEqual({
    surface: null,
    closedSurfaces: [],
  });
  expect(planReopenRightPanelSurface([changes], [threadA], () => false)).toEqual({
    surface: null,
    closedSurfaces: [],
  });

  const all = reopenAllRightPanelSurfaces({
    surfaces: [changes],
    activeSurfaceId: changes.id,
    closedSurfaces: [files, threadA, terminal, files],
    canReopen: (surface) => surface.kind !== "thread",
  });
  expect(ids(all.surfaces)).toEqual(["changes", "files", "terminal"]);
  expect(all.activeSurfaceId).toBe("terminal");
  expect(all.closedSurfaces).toEqual([]);
  expect(all.reopenedIds).toEqual(["files", "terminal"]);

  const none = reopenAllRightPanelSurfaces({
    surfaces: [changes],
    activeSurfaceId: changes.id,
    closedSurfaces: [files, files],
    canReopen: () => true,
  });
  expect(ids(none.surfaces)).toEqual(["changes", "files"]);
});

test("scroll clamping and drag auto-scroll edges stay bounded", () => {
  expect(clampRightPanelTabScrollOffset(-20, 500, 300)).toBe(0);
  expect(clampRightPanelTabScrollOffset(80, 500, 300)).toBe(80);
  expect(clampRightPanelTabScrollOffset(400, 500, 300)).toBe(200);
  expect(clampRightPanelTabScrollOffset(Number.NaN, 500, 300)).toBe(0);

  const scroll = { offsetX: 0, contentWidth: 600, viewportWidth: 300 };
  expect(
    resolveTabDragAutoScrollDirection({ pointerViewportX: 290, scroll }),
  ).toBe(1);
  expect(
    resolveTabDragAutoScrollDirection({ pointerViewportX: 20, scroll }),
  ).toBe(0);
  expect(
    resolveTabDragAutoScrollDirection({
      pointerViewportX: 290,
      scroll: { ...scroll, offsetX: 300 },
    }),
  ).toBe(0);
  expect(
    resolveTabDragAutoScrollDirection({
      pointerViewportX: 10,
      scroll: { ...scroll, offsetX: 100 },
    }),
  ).toBe(-1);
  expect(
    resolveTabDragAutoScrollDirection({
      pointerViewportX: 290,
      scroll: { ...scroll, contentWidth: 300 },
    }),
  ).toBe(0);
});

test("per-thread right-panel persistence isolates environments, threads, and transient subagent tabs", () => {
  const storage = createMemoryStorage();
  const cache = createRightPanelSessionCache(storage);
  const keyA = rightPanelContextKey("env-a", "thread-A");
  const keyB = rightPanelContextKey("env-a", "thread-B");
  const keyOtherEnv = rightPanelContextKey("env-b", "thread-A");

  cache.save(keyA, {
    surfaces: [files, threadA, changes] as TestSurface[],
    activeSurfaceId: threadA.id,
    closedSurfaces: [terminal, threadB] as TestSurface[],
  });
  cache.save(keyB, {
    surfaces: [terminal, changes] as TestSurface[],
    activeSurfaceId: terminal.id,
    closedSurfaces: [peers] as TestSurface[],
  });

  // In-memory session keeps the full subagent state for its own thread.
  const loadedA = cache.load(keyA);
  expect(ids(loadedA.surfaces)).toEqual(["files", threadA.id, "changes"]);
  expect(loadedA.activeSurfaceId).toBe(threadA.id);
  expect(ids(loadedA.closedSurfaces)).toEqual(["terminal", threadB.id]);

  // Persisted state drops subagent tabs and keeps each thread separate.
  const persistedA = readRightPanelSurfacesForContext(keyA, storage);
  expect(ids(persistedA.surfaces)).toEqual(["files", "changes"]);
  expect(persistedA.activeSurfaceId).toBe("files");
  expect(ids(persistedA.closedSurfaces)).toEqual(["terminal"]);
  const persistedB = readRightPanelSurfacesForContext(keyB, storage);
  expect(ids(persistedB.surfaces)).toEqual(["terminal", "changes"]);
  expect(persistedB.activeSurfaceId).toBe("terminal");
  expect(ids(persistedB.closedSurfaces)).toEqual(["peers"]);
  expect(readRightPanelSurfacesForContext(keyOtherEnv, storage)).toEqual({
    surfaces: [{ id: "changes", kind: "changes" }],
    activeSurfaceId: "changes",
    closedSurfaces: [],
  });

  // New cache (reload) reads each thread's own persisted layout only.
  const reloaded = createRightPanelSessionCache(storage);
  expect(ids(reloaded.load(keyA).surfaces)).toEqual(["files", "changes"]);
  expect(ids(reloaded.load(keyB).surfaces)).toEqual(["terminal", "changes"]);
  expect(reloaded.load(keyOtherEnv).surfaces).toEqual([changes]);

  // A later write to another environment never overwrites env-a's thread.
  writeRightPanelSurfacesForContext(
    keyOtherEnv,
    {
      surfaces: [peers, terminal],
      activeSurfaceId: terminal.id,
      closedSurfaces: [files],
    },
    storage,
  );
  expect(ids(readRightPanelSurfacesForContext(keyA, storage).surfaces)).toEqual([
    "files",
    "changes",
  ]);
  expect(readRightPanelSurfacesForContext(keyOtherEnv, storage)).toEqual({
    surfaces: [peers, terminal],
    activeSurfaceId: "terminal",
    closedSurfaces: [files],
  });

  // Persisted storage is a versionless context map and contains no thread tabs.
  const raw = storage.dump();
  expect(Object.keys(raw)).toHaveLength(1);
  expect(JSON.stringify(raw)).not.toContain("thread:");
  expect(sanitizePersistedRightPanelSurfacesByContext({ byContext: [] })).toEqual({
    byContext: {},
  });
  expect(sanitizePersistedRightPanelSurfacesByContext("bad")).toEqual({ byContext: {} });
});
