import { describe, expect, test } from "nsh/test";

import type { ProjectShell, ThreadShell } from "../contracts";
import {
  DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
  projectIdentityKey,
  threadIdentityKey,
} from "./sidebarOrganization";
import {
  buildOrderedVisibleThreadEntries,
  createBulkCancelToken,
  createRowMoveGuard,
  EMPTY_THREAD_SELECTION,
  executeBulkThreadAction,
  filterTargetsForBulkAction,
  formatBulkOperationFeedback,
  formatThreadIdsForClipboard,
  getThreadKeysToDeselectAfterDelete,
  isSelectionModPress,
  rangeSelectThread,
  reconcileSelectionWithVisible,
  removeFromSelection,
  resolveVisibleBulkTargets,
  selectAllVisibleThreads,
  summarizeBulkSelection,
  toggleThreadSelection,
  type SidebarVisibleThreadEntry,
} from "./sidebarSelection";

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  createdAt = "2026-12-01T00:00:00Z",
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: updatedAt,
    updatedAt,
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/srv/work/app" },
    ...overrides,
  };
}

function makeEntry(
  envId: string,
  envName: string,
  projectId: string,
  thread: ThreadShell,
): SidebarVisibleThreadEntry {
  const key = threadIdentityKey(envId, thread.id);
  return {
    key,
    domId: key,
    environmentId: envId,
    environmentName: envName,
    projectId,
    scopeKey: projectIdentityKey(envId, projectId),
    thread,
  };
}

describe("sidebarSelection", () => {
  test("detects platform modifier keys cleanly", () => {
    expect(isSelectionModPress({ platform: true, control: false }, "MacIntel")).toBe(true);
    expect(isSelectionModPress({ platform: false, control: true }, "MacIntel")).toBe(false);
    expect(isSelectionModPress({ platform: false, control: true }, "Linux x86_64")).toBe(true);
    expect(isSelectionModPress({ platform: true, control: false }, "Linux x86_64")).toBe(false);
    expect(isSelectionModPress(undefined, "Linux x86_64")).toBe(false);
  });

  test("toggleThreadSelection isolates duplicate thread IDs and handles open-thread seeding", () => {
    const alphaShared = threadIdentityKey("env-alpha", "shared-thr");
    const betaShared = threadIdentityKey("env-beta", "shared-thr");
    const alphaOther = threadIdentityKey("env-alpha", "other-thr");

    // Touch toggle (no open-thread seeding) selects only the tapped row.
    let state = toggleThreadSelection(EMPTY_THREAD_SELECTION, betaShared, {
      openThreadKey: alphaShared,
      seedOpenThread: false,
    });
    expect(Array.from(state.selectedKeys)).toEqual([betaShared]);
    expect(state.selectedKeys.has(alphaShared)).toBe(false);
    expect(state.anchorKey).toBe(betaShared);

    // Desktop Cmd/Ctrl+click seeds the visible open thread on first selection.
    state = toggleThreadSelection(EMPTY_THREAD_SELECTION, alphaOther, {
      openThreadKey: alphaShared,
      seedOpenThread: true,
    });
    expect(state.selectedKeys.has(alphaShared)).toBe(true);
    expect(state.selectedKeys.has(alphaOther)).toBe(true);
    expect(state.anchorKey).toBe(alphaOther);

    // Deselecting the anchor clears anchorKey without disturbing remaining selection.
    state = toggleThreadSelection(state, alphaOther, { seedOpenThread: false });
    expect(Array.from(state.selectedKeys)).toEqual([alphaShared]);
    expect(state.anchorKey).toBeNull();
  });

  test("rangeSelectThread follows visible order strictly and ignores hidden anchors", () => {
    const k1 = threadIdentityKey("env-alpha", "t1");
    const k2 = threadIdentityKey("env-alpha", "shared");
    const k3 = threadIdentityKey("env-beta", "shared");
    const k4 = threadIdentityKey("env-beta", "t4");
    const hidden = threadIdentityKey("env-alpha", "collapsed-hidden");
    const visibleOrder = [k1, k2, k3, k4];

    // Forward range across duplicate raw thread IDs in separate environments.
    let state = toggleThreadSelection(EMPTY_THREAD_SELECTION, k1);
    state = rangeSelectThread(state, k3, visibleOrder);
    expect(Array.from(state.selectedKeys)).toEqual([k1, k2, k3]);
    expect(state.anchorKey).toBe(k1);

    // Reverse range from k4 back to k2.
    state = toggleThreadSelection(EMPTY_THREAD_SELECTION, k4);
    state = rangeSelectThread(state, k2, visibleOrder);
    expect(state.selectedKeys.has(k2)).toBe(true);
    expect(state.selectedKeys.has(k3)).toBe(true);
    expect(state.selectedKeys.has(k4)).toBe(true);
    expect(state.selectedKeys.has(k1)).toBe(false);
    expect(state.selectedKeys.has(hidden)).toBe(false);

    // If anchor is hidden/not in visibleOrder, only targetKey is added and anchor resets.
    state = { selectedKeys: new Set([k1]), anchorKey: hidden };
    state = rangeSelectThread(state, k3, visibleOrder);
    expect(state.selectedKeys.has(k3)).toBe(true);
    expect(state.selectedKeys.has(k2)).toBe(false);
    expect(state.anchorKey).toBe(k3);
  });

  test("reconcileSelectionWithVisible prunes collapsed/filtered/deleted keys and clears stale anchor", () => {
    const k1 = threadIdentityKey("env-alpha", "t1");
    const k2 = threadIdentityKey("env-alpha", "t2");
    const k3 = threadIdentityKey("env-beta", "t2");
    const initial = selectAllVisibleThreads([k1, k2, k3]);
    const reconciled = reconcileSelectionWithVisible(
      { ...initial, anchorKey: k2 },
      new Set([k1, k3]),
    );
    expect(reconciled.removedKeys).toEqual([k2]);
    expect(reconciled.anchorCleared).toBe(true);
    expect(Array.from(reconciled.state.selectedKeys)).toEqual([k1, k3]);
    expect(reconciled.state.anchorKey).toBeNull();

    const afterDelete = getThreadKeysToDeselectAfterDelete(
      [k1, k2, k3],
      new Set([k1]),
      (key) => key === k3,
    );
    expect(afterDelete).toEqual([k1, k2]);

    const trimmed = removeFromSelection(initial, [k1]);
    expect(trimmed.selectedKeys.has(k1)).toBe(false);
    expect(trimmed.selectedKeys.has(k2)).toBe(true);
    expect(trimmed.anchorKey).toBeNull();
  });

  test("buildOrderedVisibleThreadEntries excludes collapsed, filtered, and out-of-scope threads", () => {
    const envAProj1 = makeProject("p1", "Work", "/srv/work/app");
    const envAProj2 = makeProject("p2", "Docs", "/srv/docs");
    const envBProj1 = makeProject("p1-b", "Work", "/srv/work/app");

    const threadsByEnv = new Map<string, readonly ThreadShell[]>([
      [
        "env-alpha",
        [
          makeThread("shared", "p1", "Alpha Work", "2026-12-23T10:00:00Z", {
            pinnedAt: "2026-12-23T10:00:00Z",
          }),
          makeThread("t-running", "p1", "Alpha Run", "2026-12-23T09:00:00Z", {
            status: "running",
          }),
          makeThread("t-arch", "p1", "Alpha Archived", "2026-12-23T08:00:00Z", {
            archivedAt: "2026-12-23T08:00:00Z",
          }),
          makeThread("t-docs", "p2", "Docs Hidden", "2026-12-23T07:00:00Z"),
        ],
      ],
      [
        "env-beta",
        [
          makeThread("shared", "p1-b", "Beta Work", "2026-12-23T11:00:00Z"),
        ],
      ],
    ]);

    const environments = [
      {
        environmentId: "env-alpha",
        environmentName: "Alpha",
        connectionState: "connected" as const,
        projects: [envAProj1, envAProj2],
      },
      {
        environmentId: "env-beta",
        environmentName: "Beta",
        connectionState: "connected" as const,
        projects: [envBProj1],
      },
    ];

    // Separate mode with p2 collapsed omits Docs Hidden and archived thread.
    const sep = buildOrderedVisibleThreadEntries({
      environments,
      threadsByEnv,
      orgPrefs: DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
      searchQuery: "",
      threadFilter: "all",
      scopedProject: null,
      collapsedProjects: { "env-alpha:p2": true },
      activeEnvironmentId: "env-alpha",
    });
    expect(sep.map((e) => e.key)).toEqual([
      threadIdentityKey("env-alpha", "shared"),
      threadIdentityKey("env-alpha", "t-running"),
      threadIdentityKey("env-beta", "shared"),
    ]);

    // Filter to running keeps only t-running.
    const running = buildOrderedVisibleThreadEntries({
      environments,
      threadsByEnv,
      orgPrefs: DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
      searchQuery: "",
      threadFilter: "running",
      scopedProject: null,
      collapsedProjects: {},
      activeEnvironmentId: "env-alpha",
    });
    expect(running.map((e) => e.thread.title)).toEqual(["Alpha Run"]);

    // Grouped mode merges /srv/work/app across environments without collapsing duplicate IDs.
    const grouped = buildOrderedVisibleThreadEntries({
      environments,
      threadsByEnv,
      orgPrefs: {
        ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
        projectGroupingMode: "repository_path",
        collapsedGroups: { "path:/srv/docs": true },
      },
      searchQuery: "",
      threadFilter: "all",
      scopedProject: null,
      collapsedProjects: {},
      activeEnvironmentId: "env-alpha",
    });
    expect(grouped.map((e) => `${e.environmentId}:${e.thread.id}`)).toEqual([
      "env-alpha:shared",
      "env-beta:shared",
      "env-alpha:t-running",
    ]);
  });

  test("summarizeBulkSelection and formatThreadIdsForClipboard disambiguate duplicate raw IDs", () => {
    const a = makeEntry(
      "env-alpha",
      "Alpha",
      "p1",
      makeThread("shared", "p1", "Alpha", "2026-12-23T10:00:00Z", {
        pinnedAt: "2026-12-23T10:00:00Z",
      }),
    );
    const b = makeEntry(
      "env-beta",
      "Beta",
      "p2",
      makeThread("shared", "p2", "Beta", "2026-12-23T09:00:00Z", {
        archivedAt: "2026-12-23T09:00:00Z",
      }),
    );
    const summary = summarizeBulkSelection([a, b]);
    expect(summary.total).toBe(2);
    expect(summary.pinnedCount).toBe(1);
    expect(summary.unpinnedCount).toBe(1);
    expect(summary.archivableCount).toBe(1);
    expect(summary.restorableCount).toBe(1);
    expect(summary.environmentCount).toBe(2);
    expect(summary.hasDuplicateRawIds).toBe(true);

    expect(formatThreadIdsForClipboard([a, b])).toBe("env-alpha:shared\nenv-beta:shared");
    expect(formatThreadIdsForClipboard([a])).toBe("shared");
    expect(filterTargetsForBulkAction("pin", [a, b]).map((x) => x.key)).toEqual([b.key]);
    expect(filterTargetsForBulkAction("archive", [a, b]).map((x) => x.key)).toEqual([a.key]);
    expect(filterTargetsForBulkAction("unarchive", [a, b]).map((x) => x.key)).toEqual([b.key]);
  });

  test("executeBulkThreadAction handles partial failure, mid-batch cancel, and hidden targets", async () => {
    const e1 = makeEntry("env-alpha", "Alpha", "p1", makeThread("t1", "p1", "One", "2026-12-23T01:00:00Z"));
    const e2 = makeEntry("env-alpha", "Alpha", "p1", makeThread("t2", "p1", "Two", "2026-12-23T02:00:00Z"));
    const e3 = makeEntry("env-beta", "Beta", "p2", makeThread("t3", "p2", "Three", "2026-12-23T03:00:00Z"));
    const hiddenKey = threadIdentityKey("env-beta", "hidden");

    // 1. Partial failure + pre-existing hidden key skipped.
    const liveMap1 = new Map([
      [e1.key, e1],
      [e2.key, e2],
      [e3.key, e3],
    ]);
    const calls1: string[] = [];
    const partial = await executeBulkThreadAction({
      action: "archive",
      candidateKeys: [e1.key, e2.key, e3.key, hiddenKey, e1.key],
      getVisibleByKey: () => liveMap1,
      cancelToken: createBulkCancelToken(),
      executeOne: async (entry) => {
        calls1.push(entry.key);
        if (entry.key === e2.key) throw new Error("server busy");
      },
    });
    expect(calls1).toEqual([e1.key, e2.key, e3.key]);
    expect(partial.succeededKeys).toEqual([e1.key, e3.key]);
    expect(partial.failedItems.map((f) => `${f.title}:${f.error}`)).toEqual(["Two:server busy"]);
    expect(partial.skippedKeys).toEqual([hiddenKey]);
    const partialBanner = formatBulkOperationFeedback(partial);
    expect(partialBanner.tone).toBe("warning");
    expect(partialBanner.message).toContain("Archived 2 of 3 threads");
    expect(partialBanner.message).toContain("1 failed");
    expect(partialBanner.message).toContain("1 skipped");

    // 2. Mid-batch cancellation skips remaining items.
    const cancelToken = createBulkCancelToken();
    const calls2: string[] = [];
    const cancelled = await executeBulkThreadAction({
      action: "pin",
      candidateKeys: [e1.key, e2.key, e3.key],
      getVisibleByKey: () => liveMap1,
      cancelToken,
      executeOne: async (entry) => {
        calls2.push(entry.key);
        if (entry.key === e1.key) cancelToken.cancel();
      },
    });
    expect(calls2).toEqual([e1.key]);
    expect(cancelled.succeededKeys).toEqual([e1.key]);
    expect(cancelled.cancelledKeys).toEqual([e2.key, e3.key]);
    expect(formatBulkOperationFeedback(cancelled).message).toContain("Cancelled pin: 1 succeeded, 2 remaining");

    // 3. Target disappearing mid-batch is skipped instead of silently mutating.
    const liveMap3 = new Map([
      [e1.key, e1],
      [e2.key, e2],
    ]);
    const calls3: string[] = [];
    const dynamicSkip = await executeBulkThreadAction({
      action: "delete",
      candidateKeys: [e1.key, e2.key],
      getVisibleByKey: () => liveMap3,
      cancelToken: createBulkCancelToken(),
      executeOne: async (entry) => {
        calls3.push(entry.key);
        liveMap3.delete(e2.key);
      },
    });
    expect(calls3).toEqual([e1.key]);
    expect(dynamicSkip.succeededKeys).toEqual([e1.key]);
    expect(dynamicSkip.skippedKeys).toEqual([e2.key]);

    // 4. resolveVisibleBulkTargets never returns hidden keys.
    const resolved = resolveVisibleBulkTargets(new Set([hiddenKey, e1.key]), [e1]);
    expect(resolved.targets.map((t) => t.key)).toEqual([e1.key]);
    expect(resolved.skippedKeys).toEqual([hiddenKey]);
  });

  test("createRowMoveGuard blocks presses on unsolicited moved rows only within delay window", () => {
    let clock = 1_000;
    const guard = createRowMoveGuard({ now: () => clock, movedDelayMs: 500, ownInputWindowMs: 500 });

    // Initial fill from empty does not guard presses.
    guard.updateOrder(["a", "b", "c"]);
    expect(guard.shouldIgnorePress("a")).toBe(false);

    // Background reorder after idle period guards moved rows only.
    clock = 2_000;
    guard.updateOrder(["b", "a", "c"]);
    expect(guard.shouldIgnorePress("a")).toBe(true);
    expect(guard.shouldIgnorePress("b")).toBe(true);
    expect(guard.shouldIgnorePress("c")).toBe(false);

    // After 500ms delay elapses, presses are allowed again.
    clock = 2_500;
    expect(guard.shouldIgnorePress("a")).toBe(false);

    // User-triggered reorder within ownInputWindowMs does NOT block presses.
    clock = 3_000;
    guard.recordUserInput();
    clock = 3_100;
    guard.updateOrder(["c", "b", "a"]);
    expect(guard.shouldIgnorePress("c")).toBe(false);
    expect(guard.shouldIgnorePress("a")).toBe(false);
  });
});

test("bulk settlement skips archived, matching and newly settled targets before dispatch", async () => {
  const entry = (id: string, patch: Partial<ThreadShell> = {}) =>
    makeEntry("env", "Local", "proj", makeThread(id, "proj", id, "2026-12-24T01:00:00Z", patch));
  const rows = [entry("a"), entry("b"), entry("c", { settledOverride: "settled" }),
    entry("d", { archivedAt: "2026-12-24T02:00:00Z" })];
  const summary = summarizeBulkSelection(rows);
  expect(summary.settleCount).toBe(2);
  expect(summary.unsettleCount).toBe(1);
  const live = new Map(rows.map(row => [row.key, row]));
  const sent: string[] = [];
  for (const action of ["settle", "unsettle"] as const) {
    await executeBulkThreadAction({
      action, candidateKeys: rows.map(row => row.key), getVisibleByKey: () => live,
      cancelToken: createBulkCancelToken(),
      executeOne: async row => {
        sent.push(action + "/" + row.thread.id);
        live.set(rows[1]!.key, entry("b", { settledOverride: "settled" }));
      },
    });
  }
  expect(sent).toEqual(["settle/a", "unsettle/b", "unsettle/c"]);
});
