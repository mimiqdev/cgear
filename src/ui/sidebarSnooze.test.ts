import { describe, expect, test } from "nsh/test";
import { Storage } from "nsh";

import type { ThreadShell } from "../contracts";
import {
  DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
  matchesThreadFilter,
  threadIdentityKey,
} from "./sidebarOrganization";
import { buildOrderedVisibleThreadEntries, summarizeBulkSelection } from "./sidebarSelection";
import {
  applySnoozeToEntries,
  buildEffectiveSnoozedKeySet,
  canSnoozeLocal,
  computeNextSnoozeWakeDelayMs,
  computeSidebarFilterCounts,
  computeSnoozeTickDelayMs,
  INDEFINITE_SNOOZE_UNTIL,
  isEffectivelySnoozedLocal,
  isIndefiniteSnooze,
  loadSnoozeState,
  MAX_TIMEOUT_DELAY_MS,
  pickSnoozePreset,
  pruneExpiredSnoozeEntries,
  removeSnoozeKeys,
  resolveSnoozePresets,
  sanitizePersistedSnoozeState,
  saveSnoozeState,
  SIDEBAR_SNOOZE_STORAGE_KEY,
  snoozeWakeLabel,
  validateCustomSnooze,
  type AsyncStorageLike,
  type ThreadSnoozeRecord,
} from "./sidebarSnooze";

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

function makeMemoryAsyncStorage(initial?: Record<string, string>): AsyncStorageLike & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => {
      data.set(key, value);
    },
    removeItem: async (key) => {
      data.delete(key);
    },
  };
}

describe("sidebarSnooze", () => {
  test("resolveSnoozePresets sorts soonest-first, omits past today, deduplicates minute, appends indefinite", () => {
    // Local 2026-12-23 17:30 -> 18:00 today is ahead (30m), 1h = 18:30, 3h = 20:30
    const now = new Date(2026, 11, 23, 17, 30, 0);
    const presets = resolveSnoozePresets(now, { formatTime: (d) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}` });
    expect(presets[0]?.id).toBe("at:today:18:00");
    expect(presets[0]?.label).toBe("This evening");
    expect(presets[1]?.id).toBe("after:60");
    expect(presets[2]?.id).toBe("after:180");
    expect(presets[presets.length - 1]?.id).toBe("indefinite");
    expect(presets[presets.length - 1]?.snoozedUntil).toBe(INDEFINITE_SNOOZE_UNTIL);

    // Local 2026-12-23 19:00 -> 18:00 today is omitted; duplicate 60m presets deduped
    const late = new Date(2026, 11, 23, 19, 0, 0);
    const latePresets = resolveSnoozePresets(late, {
      presets: [
        { kind: "after", minutes: 60 },
        { kind: "after", minutes: 60 },
        { kind: "at", day: "today", time: "18:00" },
        { kind: "at", day: "tomorrow", time: "09:00" },
      ],
    });
    expect(latePresets.map((p) => p.id)).toEqual(["after:60", "at:tomorrow:09:00", "indefinite"]);
  });

  test("pickSnoozePreset re-resolves duration presets from pick time and rejects expired fixed times", () => {
    const shownAt = new Date(2026, 11, 23, 17, 0, 0);
    const shown = resolveSnoozePresets(shownAt);

    // Pick duration 5 minutes later -> starts from 17:05
    const pickedDuration = pickSnoozePreset(
      shown,
      "after:60",
      new Date(2026, 11, 23, 17, 5, 0),
    );
    expect(pickedDuration?.snoozedUntil).toBe(new Date(2026, 11, 23, 18, 5, 0).toISOString());

    // Fixed time 18:00 picked at 18:01 -> rejected
    const expiredFixed = pickSnoozePreset(
      shown,
      "at:today:18:00",
      new Date(2026, 11, 23, 18, 1, 0),
    );
    expect(expiredFixed).toBeNull();

    // Indefinite always stays valid
    const pickedIndef = pickSnoozePreset(
      shown,
      "indefinite",
      new Date(2026, 11, 23, 18, 1, 0),
    );
    expect(pickedIndef?.snoozedUntil).toBe(INDEFINITE_SNOOZE_UNTIL);
    expect(isIndefiniteSnooze(INDEFINITE_SNOOZE_UNTIL)).toBe(true);
  });

  test("validateCustomSnooze validates dates, times, rollover, past values, and durations with field attribution", () => {
    const now = new Date(2026, 11, 23, 14, 0, 0);

    // Valid future date & time
    const okDate = validateCustomSnooze({ mode: "date", date: "2026-12-24", time: "09:30" }, now);
    expect(okDate.ok).toBe(true);
    if (okDate.ok) {
      expect(okDate.snoozedUntil).toBe(new Date(2026, 11, 24, 9, 30, 0).toISOString());
    }

    // Past date -> field "date"
    const pastDate = validateCustomSnooze({ mode: "date", date: "2026-12-22", time: "15:00" }, now);
    expect(pastDate.ok).toBe(false);
    if (!pastDate.ok) expect(pastDate.field).toBe("date");

    // Past time today -> field "time"
    const pastTime = validateCustomSnooze({ mode: "date", date: "2026-12-23", time: "13:59" }, now);
    expect(pastTime.ok).toBe(false);
    if (!pastTime.ok) expect(pastTime.field).toBe("time");

    // Calendar rollover (Feb 30) -> rejected on "date"
    const rollover = validateCustomSnooze({ mode: "date", date: "2026-02-30", time: "10:00" }, now);
    expect(rollover.ok).toBe(false);
    if (!rollover.ok) expect(rollover.field).toBe("date");

    // Malformed time -> rejected on "time"
    const badTime = validateCustomSnooze({ mode: "date", date: "2026-12-24", time: "25:00" }, now);
    expect(badTime.ok).toBe(false);
    if (!badTime.ok) expect(badTime.field).toBe("time");

    // Valid decimal comma duration
    const okDuration = validateCustomSnooze({ mode: "duration", amount: "1,5", unit: "hours" }, now);
    expect(okDuration.ok).toBe(true);
    if (okDuration.ok) {
      expect(okDuration.snoozedUntil).toBe(new Date(now.getTime() + 90 * 60_000).toISOString());
    }

    // Zero, negative, garbage, and overflowing durations
    for (const bad of ["", "0", "-3", "abc", "12h", "NaN", "1e10"]) {
      const res = validateCustomSnooze({ mode: "duration", amount: bad, unit: "days" }, now);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.field).toBe("amount");
    }
  });

  test("canSnoozeLocal and isEffectivelySnoozedLocal enforce approval/error/archive/expiry rules", () => {
    const nowMs = Date.parse("2026-12-23T12:00:00Z");
    const normal = makeThread("t1", "p1", "Normal", "2026-12-23T11:00:00Z");
    const approval = makeThread("t2", "p1", "Approval", "2026-12-23T11:00:00Z", {
      status: "waiting_approval",
    });
    const archived = makeThread("t3", "p1", "Archived", "2026-12-23T11:00:00Z", {
      archivedAt: "2026-12-23T11:05:00Z",
    });
    const freshError = makeThread("t4", "p1", "Error", "2026-12-23T12:01:00Z", {
      status: "error",
    });
    const oldError = makeThread("t5", "p1", "Old Error", "2026-12-23T11:00:00Z", {
      status: "error",
    });
    const subagent = makeThread("t6", "p1", "Sub", "2026-12-23T11:00:00Z", {
      lineage: { parentThreadId: "t1", relationshipToParent: "subagent", rootThreadId: "t1" },
    });

    expect(canSnoozeLocal(normal)).toBe(true);
    expect(canSnoozeLocal(approval)).toBe(false);
    expect(canSnoozeLocal(archived)).toBe(false);
    expect(canSnoozeLocal(subagent)).toBe(false);

    const recFuture: ThreadSnoozeRecord = {
      environmentId: "env-a",
      threadId: "t1",
      snoozedAt: "2026-12-23T11:30:00Z",
      snoozedUntil: "2026-12-23T13:00:00Z",
    };
    const recExpired: ThreadSnoozeRecord = {
      ...recFuture,
      snoozedUntil: "2026-12-23T12:00:00Z",
    };

    expect(isEffectivelySnoozedLocal(normal, recFuture, nowMs)).toBe(true);
    expect(isEffectivelySnoozedLocal(normal, recExpired, nowMs)).toBe(false);
    expect(isEffectivelySnoozedLocal(approval, recFuture, nowMs)).toBe(false);
    const key = threadIdentityKey("env-a", "t1");
    const early = pruneExpiredSnoozeEntries({ [key]: recFuture }, nowMs,
      new Map([["env-a", [{ ...approval, id: "t1" }]]]));
    expect(early.changed).toBe(true);
    expect(isEffectivelySnoozedLocal(normal, early.entries[key], nowMs)).toBe(false);
    expect(isEffectivelySnoozedLocal(archived, recFuture, nowMs)).toBe(false);
    expect(isEffectivelySnoozedLocal(freshError, recFuture, nowMs)).toBe(false);
    expect(isEffectivelySnoozedLocal(oldError, recFuture, nowMs)).toBe(true);
    expect(isEffectivelySnoozedLocal(subagent, recFuture, nowMs)).toBe(false);
  });

  test("snoozeWakeLabel, wake delay caps, and pruning work deterministically", () => {
    const nowMs = Date.parse("2026-12-23T12:00:00Z");
    expect(snoozeWakeLabel(INDEFINITE_SNOOZE_UNTIL, nowMs)).toBe("∞");
    expect(snoozeWakeLabel("2026-12-23T11:59:00Z", nowMs)).toBe("now");
    expect(snoozeWakeLabel("2026-12-23T12:25:00Z", nowMs)).toBe("25m");
    expect(snoozeWakeLabel("2026-12-23T14:30:00Z", nowMs)).toBe("3h");
    expect(snoozeWakeLabel("2026-12-26T12:00:00Z", nowMs)).toBe("3d");

    expect(computeNextSnoozeWakeDelayMs({}, nowMs)).toBeNull();
    expect(computeSnoozeTickDelayMs({}, nowMs)).toBeNull();

    const indefOnly = applySnoozeToEntries(
      {},
      [{ environmentId: "env-a", threadId: "t1" }],
      INDEFINITE_SNOOZE_UNTIL,
      "2026-12-23T12:00:00Z",
    );
    expect(computeNextSnoozeWakeDelayMs(indefOnly, nowMs)).toBeNull();

    const farFuture = applySnoozeToEntries(
      {},
      [{ environmentId: "env-a", threadId: "t1" }],
      "2027-06-01T00:00:00Z",
      "2026-12-23T12:00:00Z",
    );
    expect(computeNextSnoozeWakeDelayMs(farFuture, nowMs)).toBe(MAX_TIMEOUT_DELAY_MS);

    const mixed = applySnoozeToEntries(
      applySnoozeToEntries(
        {},
        [{ environmentId: "env-a", threadId: "expired" }],
        "2026-12-23T11:55:00Z",
        "2026-12-23T11:00:00Z",
      ),
      [{ environmentId: "env-b", threadId: "active" }],
      "2026-12-23T12:00:10Z",
      "2026-12-23T11:59:00Z",
    );
    const pruned = pruneExpiredSnoozeEntries(mixed, nowMs);
    expect(pruned.changed).toBe(true);
    expect(pruned.expiredEntries.map((r) => r.threadId)).toEqual(["expired"]);
    expect(Object.keys(pruned.entries)).toEqual([threadIdentityKey("env-b", "active")]);

    const shortDelay = computeSnoozeTickDelayMs(pruned.entries, nowMs);
    expect(shortDelay).toBe(10_000);
  });

  test("NSH Storage persistence isolates duplicate thread IDs across environments and survives corrupt data", async () => {
    await Storage.clear();
    const nowMs = Date.parse("2026-12-23T12:00:00Z");
    const entries = applySnoozeToEntries(
      {},
      [{ environmentId: "env-alpha", threadId: "shared-thr" }],
      "2026-12-23T14:00:00Z",
      "2026-12-23T12:00:00Z",
    );
    expect(await saveSnoozeState({ entries, shelfExpanded: true })).toBe(true);

    const loaded = await loadSnoozeState(undefined, nowMs);
    expect(loaded.state.shelfExpanded).toBe(true);
    expect(loaded.state.entries[threadIdentityKey("env-alpha", "shared-thr")]).toBeDefined();
    expect(loaded.state.entries[threadIdentityKey("env-beta", "shared-thr")]).toBeUndefined();

    // Removing alpha leaves empty map without touching anything else.
    const removed = removeSnoozeKeys(loaded.state.entries, [
      threadIdentityKey("env-beta", "shared-thr"),
    ]);
    expect(removed.removedCount).toBe(0);
    expect(Object.keys(removed.entries)).toHaveLength(1);

    // Corrupt entry dropped while valid entry is preserved, expired entry pruned.
    const goodKey = threadIdentityKey("env-alpha", "good");
    const expiredKey = threadIdentityKey("env-alpha", "old");
    const mem = makeMemoryAsyncStorage({
      [SIDEBAR_SNOOZE_STORAGE_KEY]: JSON.stringify({
        shelfExpanded: true,
        entries: {
          [goodKey]: {
            environmentId: "env-alpha",
            threadId: "good",
            snoozedAt: "2026-12-23T11:00:00Z",
            snoozedUntil: "2026-12-23T15:00:00Z",
          },
          [expiredKey]: {
            environmentId: "env-alpha",
            threadId: "old",
            snoozedAt: "2026-12-23T10:00:00Z",
            snoozedUntil: "2026-12-23T11:30:00Z",
          },
          "mismatched-key": {
            environmentId: "env-alpha",
            threadId: "bad",
            snoozedAt: "2026-12-23T10:00:00Z",
            snoozedUntil: "2026-12-23T15:00:00Z",
          },
          [threadIdentityKey("env-alpha", "invalid-date")]: {
            environmentId: "env-alpha",
            threadId: "invalid-date",
            snoozedAt: "nope",
            snoozedUntil: "nope",
          },
        },
      }),
    });
    const repaired = await loadSnoozeState(mem, nowMs);
    expect(repaired.pruned).toBe(true);
    expect(repaired.expiredEntries.map((r) => r.threadId)).toEqual(["old"]);
    expect(Object.keys(repaired.state.entries)).toEqual([goodKey]);
    expect(repaired.state.shelfExpanded).toBe(true);

    // Invalid JSON and throwing storage return safe defaults.
    expect(sanitizePersistedSnoozeState("oops")).toEqual({ entries: {}, shelfExpanded: false });
    const throwing: AsyncStorageLike = {
      getItem: async () => {
        throw new Error("denied");
      },
      setItem: async () => {
        throw new Error("quota");
      },
    };
    expect((await loadSnoozeState(throwing, nowMs)).state).toEqual({
      entries: {},
      shelfExpanded: false,
    });
    expect(await saveSnoozeState({ entries, shelfExpanded: false }, throwing)).toBe(false);
    await Storage.clear();
  });

  test("filter counts, matchesThreadFilter, and A02 visible entries respect snooze state", () => {
    const nowMs = Date.parse("2026-12-23T12:00:00Z");
    const tAlphaShared = makeThread("shared", "p1", "Alpha Shared", "2026-12-23T10:00:00Z", {
      status: "running",
      pinnedAt: "2026-12-23T10:00:00Z",
    });
    const tBetaShared = makeThread("shared", "p2", "Beta Shared", "2026-12-23T11:00:00Z");
    const tArchived = makeThread("arch", "p1", "Archived", "2026-12-23T09:00:00Z", {
      archivedAt: "2026-12-23T09:30:00Z",
    });
    const tSubagent = makeThread("sub", "p1", "Sub", "2026-12-23T10:00:00Z", {
      lineage: { parentThreadId: "shared", relationshipToParent: "subagent", rootThreadId: "shared" },
    });

    const threadsByEnv = new Map<string, readonly ThreadShell[]>([
      ["env-alpha", [tAlphaShared, tArchived, tSubagent]],
      ["env-beta", [tBetaShared]],
    ]);
    const snoozeEntries = applySnoozeToEntries(
      {},
      [{ environmentId: "env-alpha", threadId: "shared" }],
      "2026-12-23T15:00:00Z",
      "2026-12-23T12:00:00Z",
    );
    const snoozedKeys = buildEffectiveSnoozedKeySet(threadsByEnv, snoozeEntries, nowMs);
    expect(snoozedKeys.has(threadIdentityKey("env-alpha", "shared"))).toBe(true);
    expect(snoozedKeys.has(threadIdentityKey("env-beta", "shared"))).toBe(false);

    const counts = computeSidebarFilterCounts(
      [
        { environmentId: "env-alpha", thread: tAlphaShared },
        { environmentId: "env-alpha", thread: tArchived },
        { environmentId: "env-alpha", thread: tSubagent },
        { environmentId: "env-beta", thread: { ...tBetaShared, settledOverride: "settled" } },
      ],
      snoozeEntries,
      nowMs,
    );
    expect(counts).toEqual({ all: 1, running: 0, pinned: 0, snoozed: 1, settled: 1, archived: 1 });

    expect(matchesThreadFilter(tAlphaShared, "all", true)).toBe(false);
    expect(matchesThreadFilter(tAlphaShared, "running", true)).toBe(false);
    expect(matchesThreadFilter(tAlphaShared, "pinned", true)).toBe(false);
    expect(matchesThreadFilter(tAlphaShared, "snoozed", true)).toBe(true);
    expect(matchesThreadFilter(tBetaShared, "all", false)).toBe(true);

    const environments = [
      {
        environmentId: "env-alpha",
        environmentName: "Alpha",
        connectionState: "connected" as const,
        projects: [
          {
            id: "p1",
            title: "Work",
            workspaceRoot: "/srv/work/app",
            defaultModelSelection: null,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
            archivedAt: null,
          },
        ],
      },
      {
        environmentId: "env-beta",
        environmentName: "Beta",
        connectionState: "connected" as const,
        projects: [
          {
            id: "p2",
            title: "Work",
            workspaceRoot: "/srv/work/app",
            defaultModelSelection: null,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
            archivedAt: null,
          },
        ],
      },
    ];

    const visibleAll = buildOrderedVisibleThreadEntries({
      environments,
      threadsByEnv,
      orgPrefs: DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
      searchQuery: "",
      threadFilter: "all",
      scopedProject: null,
      collapsedProjects: {},
      activeEnvironmentId: "env-alpha",
      snoozedKeys,
    });
    expect(visibleAll.map((e) => `${e.environmentId}:${e.thread.id}`)).toEqual(["env-beta:shared"]);

    const visibleSnoozed = buildOrderedVisibleThreadEntries({
      environments,
      threadsByEnv,
      orgPrefs: { ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES, projectGroupingMode: "repository_path" },
      searchQuery: "",
      threadFilter: "snoozed",
      scopedProject: null,
      collapsedProjects: {},
      activeEnvironmentId: "env-alpha",
      snoozedKeys,
    });
    expect(visibleSnoozed.map((e) => `${e.environmentId}:${e.thread.id}`)).toEqual([
      "env-alpha:shared",
    ]);

    const summary = summarizeBulkSelection(visibleSnoozed, snoozedKeys);
    expect(summary.snoozedCount).toBe(1);
    expect(summary.snoozableCount).toBe(1);
  });
});
