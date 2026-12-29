import { expect, test } from "nsh/test";

import type { ProjectShell, ThreadShell } from "../contracts";
import {
  DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
  SIDEBAR_ORGANIZATION_STORAGE_KEY,
  buildSidebarProjectGroups,
  loadSidebarOrganizationPreferences,
  makeSidebarProjectEntry,
  projectIdentityKey,
  sanitizeSidebarOrganizationPreferences,
  saveSidebarOrganizationPreferences,
  sortSidebarProjectEntries,
  threadIdentityKey,
  type WebStorageLike,
} from "./sidebarOrganization";
import {
  extractDatePickerDate,
  formatSnoozeDateTriggerLabel,
  normalizeTimeFieldValue,
  validateCustomSnooze,
} from "./sidebarSnooze";
import {
  SETTLED_SHELF_EXPANDED_STORAGE_KEY,
  SETTLED_SHELF_PAGE_SIZE,
  getVisibleUnifiedEntries,
  isSubagentChildThread,
  loadSettledShelfExpanded,
  partitionSidebarThreadSections,
  saveSettledShelfExpanded,
  type SidebarThreadSectionEnvironment,
} from "./sidebarThreadSections";

function memoryStorage(initial?: Record<string, string>): WebStorageLike & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function makeProject(overrides: Partial<ProjectShell> & { id: string; title: string }): ProjectShell {
  return {
    workspaceRoot: `/workspace/${overrides.id}`,
    defaultModelSelection: {
      instanceId: "pi-default",
      model: "auto/default",
    },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeThread(
  overrides: Partial<ThreadShell> & { id: string; projectId: string; title: string },
): ThreadShell {
  return {
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi-default",
    modelSelection: {
      instanceId: "pi-default",
      model: "auto/default",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: overrides.id,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeEnv(
  environmentId: string,
  environmentName: string,
  projects: ProjectShell[],
  threads: ThreadShell[],
): SidebarThreadSectionEnvironment {
  return { environmentId, environmentName, projects, threads };
}

test("threadListMode defaults to unified and round-trips through organization storage", () => {
  expect(DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES.threadListMode).toBe("unified");
  expect(sanitizeSidebarOrganizationPreferences(null).threadListMode).toBe("unified");
  expect(
    sanitizeSidebarOrganizationPreferences({ threadListMode: "invalid" }).threadListMode,
  ).toBe("unified");

  const storage = memoryStorage();
  expect(loadSidebarOrganizationPreferences(storage).threadListMode).toBe("unified");

  saveSidebarOrganizationPreferences(
    { ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES, threadListMode: "projects" },
    storage,
  );
  expect(storage.data.has(SIDEBAR_ORGANIZATION_STORAGE_KEY)).toBe(true);
  expect(loadSidebarOrganizationPreferences(storage).threadListMode).toBe("projects");
});

test("settled shelf expanded state persists and defaults to collapsed", () => {
  const storage = memoryStorage();
  expect(loadSettledShelfExpanded(storage)).toBe(false);
  expect(saveSettledShelfExpanded(true, storage)).toBe(true);
  expect(storage.data.get(SETTLED_SHELF_EXPANDED_STORAGE_KEY)).toBe("true");
  expect(loadSettledShelfExpanded(storage)).toBe(true);
  saveSettledShelfExpanded(false, storage);
  expect(loadSettledShelfExpanded(storage)).toBe(false);
});

test("partitions threads into pinned, active, snoozed, settled and excludes archived", () => {
  const proj = makeProject({ id: "p1", title: "Core" });
  const pinnedOlder = makeThread({
    id: "pin-1",
    projectId: "p1",
    title: "Pinned Older",
    pinnedAt: "2026-12-01T08:00:00.000Z",
    createdAt: "2026-12-01T07:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
  });
  const pinnedNewer = makeThread({
    id: "pin-2",
    projectId: "p1",
    title: "Pinned Newer",
    pinnedAt: "2026-12-01T08:00:00.000Z",
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
  });
  const activeRunning = makeThread({
    id: "act-1",
    projectId: "p1",
    title: "Running Task",
    status: "running",
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T11:00:00.000Z",
  });
  const activeNewer = makeThread({
    id: "act-2",
    projectId: "p1",
    title: "Latest Chat",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T13:00:00.000Z",
  });
  const snoozedLater = makeThread({
    id: "snz-2",
    projectId: "p1",
    title: "Snoozed Later",
    pinnedAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T14:00:00.000Z",
  });
  const snoozedSoon = makeThread({
    id: "snz-1",
    projectId: "p1",
    title: "Snoozed Soon",
    settledOverride: "settled",
    settledAt: "2026-12-01T09:00:00.000Z",
  });
  const settledPinned = makeThread({
    id: "set-1",
    projectId: "p1",
    title: "Settled Pinned",
    pinnedAt: "2026-12-01T07:00:00.000Z",
    settledOverride: "settled",
    settledAt: "2026-12-01T15:00:00.000Z",
  });
  const archived = makeThread({
    id: "arc-1",
    projectId: "p1",
    title: "Old Archive",
    archivedAt: "2026-12-01T16:00:00.000Z",
    pinnedAt: "2026-12-01T07:00:00.000Z",
  });

  const snoozedKeys = new Set([
    threadIdentityKey("env-a", "snz-1"),
    threadIdentityKey("env-a", "snz-2"),
  ]);
  const snoozeEntries = {
    [threadIdentityKey("env-a", "snz-1")]: { snoozedUntil: "2026-12-02T09:00:00.000Z" },
    [threadIdentityKey("env-a", "snz-2")]: { snoozedUntil: "2026-12-03T09:00:00.000Z" },
  };

  const result = partitionSidebarThreadSections({
    environments: [
      makeEnv("env-a", "Local", [proj], [
        pinnedOlder,
        pinnedNewer,
        activeRunning,
        activeNewer,
        snoozedLater,
        snoozedSoon,
        settledPinned,
        archived,
      ]),
    ],
    snoozedKeys,
    snoozeEntries,
  });

  expect(result.pinned.map((e) => e.thread.id)).toEqual(["pin-2", "pin-1"]);
  expect(result.active.map((e) => e.thread.id)).toEqual(["act-2", "act-1"]);
  expect(result.snoozed.map((e) => e.thread.id)).toEqual(["snz-1", "snz-2"]);
  expect(result.settled.map((e) => e.thread.id)).toEqual(["set-1"]);
  expect(result.archived.map((e) => e.thread.id)).toEqual(["arc-1"]);
  expect(result.filtered.map((e) => e.thread.id)).toEqual(["pin-2", "pin-1", "act-2", "act-1"]);

  // Collapsed shelves stay out of visible order until expanded.
  expect(
    getVisibleUnifiedEntries(result, {
      threadFilter: "all",
      snoozedExpanded: false,
      settledExpanded: false,
    }).map((e) => e.thread.id),
  ).toEqual(["pin-2", "pin-1", "act-2", "act-1"]);
  expect(
    getVisibleUnifiedEntries(result, {
      threadFilter: "all",
      snoozedExpanded: true,
      settledExpanded: true,
    }).map((e) => e.thread.id),
  ).toEqual(["pin-2", "pin-1", "act-2", "act-1", "snz-1", "snz-2", "set-1"]);

  // Archived filter surfaces archived threads cleanly.
  const archivedFilter = partitionSidebarThreadSections({
    environments: [makeEnv("env-a", "Local", [proj], [activeNewer, archived])],
    threadFilter: "archived",
  });
  expect(archivedFilter.filtered.map((e) => e.thread.id)).toEqual(["arc-1"]);
});

test("suppresses subagent children unless searching or active while keeping forks top-level", () => {
  const proj = makeProject({ id: "p1", title: "Core" });
  const parent = makeThread({
    id: "parent",
    projectId: "p1",
    title: "Parent task",
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  });
  const subagent = makeThread({
    id: "sub-1",
    projectId: "p1",
    title: "Deep Audit Subagent",
    status: "running",
    lineage: {
      parentThreadId: "parent",
      relationshipToParent: "subagent",
      rootThreadId: "parent",
    },
    createdAt: "2026-12-01T12:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
  });
  const fork = makeThread({
    id: "fork-1",
    projectId: "p1",
    title: "Fork exploration",
    lineage: {
      parentThreadId: "parent",
      relationshipToParent: "fork",
      rootThreadId: "parent",
    },
    createdAt: "2026-12-01T11:00:00.000Z",
    updatedAt: "2026-12-01T11:00:00.000Z",
  });

  expect(isSubagentChildThread(subagent)).toBe(true);
  expect(isSubagentChildThread(fork)).toBe(false);
  expect(isSubagentChildThread(parent)).toBe(false);

  const defaultView = partitionSidebarThreadSections({
    environments: [makeEnv("env-a", "Local", [proj], [parent, subagent, fork])],
  });
  expect(defaultView.active.map((e) => e.thread.id)).toEqual(["fork-1", "parent"]);
  expect(defaultView.active.find((e) => e.thread.id === "parent")?.runningSubagentCount).toBe(1);

  const activeSubagentView = partitionSidebarThreadSections({
    environments: [makeEnv("env-a", "Local", [proj], [parent, subagent, fork])],
    activeThreadKey: threadIdentityKey("env-a", "sub-1"),
  });
  expect(activeSubagentView.active.map((e) => e.thread.id)).toEqual(["sub-1", "fork-1", "parent"]);

  const searchView = partitionSidebarThreadSections({
    environments: [makeEnv("env-a", "Local", [proj], [parent, subagent, fork])],
    searchQuery: "audit",
  });
  expect(searchView.active.map((e) => e.thread.id)).toEqual(["sub-1"]);
});

test("scopedProjectKey restricts results to the selected project", () => {
  const projA = makeProject({ id: "p-a", title: "Alpha" });
  const projB = makeProject({ id: "p-b", title: "Beta" });
  const tA = makeThread({ id: "t-a", projectId: "p-a", title: "Alpha thread" });
  const tB = makeThread({ id: "t-b", projectId: "p-b", title: "Beta thread" });
  const tOtherEnv = makeThread({ id: "t-c", projectId: "p-a", title: "Remote Alpha" });

  const scoped = partitionSidebarThreadSections({
    environments: [
      makeEnv("env-1", "Local", [projA, projB], [tA, tB]),
      makeEnv("env-2", "Remote", [projA], [tOtherEnv]),
    ],
    scopedProjectKey: projectIdentityKey("env-1", "p-a"),
  });

  expect(scoped.active.map((e) => `${e.environmentId}:${e.thread.id}`)).toEqual(["env-1:t-a"]);
});

test("settled shelf pagination slices visibleSettled and tracks remainingSettledCount", () => {
  const proj = makeProject({ id: "p1", title: "Core" });
  const total = SETTLED_SHELF_PAGE_SIZE + 7;
  const threads: ThreadShell[] = [];
  for (let i = 0; i < total; i += 1) {
    const day = String(Math.floor(i / 24) + 1).padStart(2, "0");
    const hour = String(i % 24).padStart(2, "0");
    threads.push(
      makeThread({
        id: `s-${String(i).padStart(2, "0")}`,
        projectId: "p1",
        title: `Settled ${i}`,
        settledOverride: "settled",
        settledAt: `2026-12-${day}T${hour}:00:00.000Z`,
      }),
    );
  }

  const page1 = partitionSidebarThreadSections({
    environments: [makeEnv("env-1", "Local", [proj], threads)],
  });
  expect(page1.settled.length).toBe(total);
  expect(page1.visibleSettled.length).toBe(SETTLED_SHELF_PAGE_SIZE);
  expect(page1.remainingSettledCount).toBe(7);
  expect(page1.visibleSettled[0]?.thread.id).toBe(`s-${total - 1}`);

  const page2 = partitionSidebarThreadSections({
    environments: [makeEnv("env-1", "Local", [proj], threads)],
    settledVisibleCount: SETTLED_SHELF_PAGE_SIZE * 2,
  });
  expect(page2.visibleSettled.length).toBe(total);
  expect(page2.remainingSettledCount).toBe(0);
});

test("search filters across thread title, branch, and project title", () => {
  const projWeb = makeProject({ id: "web", title: "Frontend Web" });
  const projApi = makeProject({ id: "api", title: "Payments API" });
  const tTitle = makeThread({
    id: "t1",
    projectId: "web",
    title: "Refactor navbar",
    updatedAt: "2026-12-01T10:00:00.000Z",
  });
  const tBranch = makeThread({
    id: "t2",
    projectId: "web",
    title: "Bugfix",
    workspace: {
      mode: "worktree",
      backend: "git-worktree",
      rootPath: "/wt/oauth",
      branch: "feat/oauth-refresh",
    },
    updatedAt: "2026-12-01T11:00:00.000Z",
  });
  const tProj = makeThread({
    id: "t3",
    projectId: "api",
    title: "Invoice retry",
    updatedAt: "2026-12-01T12:00:00.000Z",
  });

  const envs = [makeEnv("env-1", "Local", [projWeb, projApi], [tTitle, tBranch, tProj])];

  expect(
    partitionSidebarThreadSections({ environments: envs, searchQuery: "navbar" }).active.map(
      (e) => e.thread.id,
    ),
  ).toEqual(["t1"]);
  expect(
    partitionSidebarThreadSections({ environments: envs, searchQuery: "oauth-refresh" }).active.map(
      (e) => e.thread.id,
    ),
  ).toEqual(["t2"]);
  expect(
    partitionSidebarThreadSections({ environments: envs, searchQuery: "payments" }).active.map(
      (e) => e.thread.id,
    ),
  ).toEqual(["t3"]);
});

test("CustomSnoozeDialog DatePicker/TimeField helpers normalize values and validate against now", () => {
  expect(extractDatePickerDate("2026-12-25")).toBe("2026-12-25");
  expect(extractDatePickerDate("2026-12-25T14:30")).toBe("2026-12-25");
  expect(extractDatePickerDate(["2026-12-25", "2026-12-26"])).toBe("");
  expect(extractDatePickerDate(null)).toBe("");

  expect(normalizeTimeFieldValue("09:45")).toBe("09:45");
  expect(normalizeTimeFieldValue("09:45:12")).toBe("09:45");
  expect(normalizeTimeFieldValue("invalid")).toBe("");

  expect(formatSnoozeDateTriggerLabel("")).toBe("Pick a date");
  expect(formatSnoozeDateTriggerLabel("2026-12-25", "en-US")).toContain("2026");

  const now = new Date(2026, 11, 24, 12, 0, 0);
  const futureDate = extractDatePickerDate("2026-12-25T08:00");
  const futureTime = normalizeTimeFieldValue("09:30:00");
  const ok = validateCustomSnooze({ mode: "date", date: futureDate, time: futureTime }, now);
  expect(ok.ok).toBe(true);
  if (ok.ok) {
    const parsed = new Date(ok.snoozedUntil);
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(11);
    expect(parsed.getDate()).toBe(25);
    expect(parsed.getHours()).toBe(9);
    expect(parsed.getMinutes()).toBe(30);
  }

  const past = validateCustomSnooze(
    {
      mode: "date",
      date: extractDatePickerDate("2026-12-24"),
      time: normalizeTimeFieldValue("11:00"),
    },
    now,
  );
  expect(past.ok).toBe(false);
  if (!past.ok) {
    expect(past.field).toBe("time");
  }
});

test("streaming updatedAt mutations do not reorder unified active, pinned, settled, or archived threads", () => {
  const proj = makeProject({ id: "p1", title: "Core" });
  const activeOld = makeThread({
    id: "a-old",
    projectId: "p1",
    title: "Older Running",
    status: "running",
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
  });
  const activeNew = makeThread({
    id: "a-new",
    projectId: "p1",
    title: "Newer Running",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  });
  const settledOld = makeThread({
    id: "s-old",
    projectId: "p1",
    title: "Settled Old",
    settledOverride: "settled",
    settledAt: "2026-12-01T08:00:00.000Z",
    createdAt: "2026-12-01T07:00:00.000Z",
    updatedAt: "2026-12-01T23:00:00.000Z",
  });
  const settledFallback = makeThread({
    id: "s-fallback",
    projectId: "p1",
    title: "Settled No Timestamp",
    settledOverride: "settled",
    createdAt: "2026-12-01T11:00:00.000Z",
    updatedAt: "2026-12-01T11:00:00.000Z",
  });

  const before = partitionSidebarThreadSections({
    environments: [makeEnv("env-1", "Local", [proj], [activeOld, activeNew, settledOld, settledFallback])],
  });
  expect(before.active.map((e) => e.thread.id)).toEqual(["a-new", "a-old"]);
  expect(before.settled.map((e) => e.thread.id)).toEqual(["s-fallback", "s-old"]);

  const afterStreamTick = partitionSidebarThreadSections({
    environments: [
      makeEnv("env-1", "Local", [proj], [
        { ...activeOld, updatedAt: "2026-12-02T00:00:00.000Z" },
        { ...activeNew, updatedAt: "2026-12-01T10:00:05.000Z" },
        { ...settledOld, updatedAt: "2026-12-02T05:00:00.000Z" },
        settledFallback,
      ]),
    ],
  });
  expect(afterStreamTick.active.map((e) => e.thread.id)).toEqual(["a-new", "a-old"]);
  expect(afterStreamTick.settled.map((e) => e.thread.id)).toEqual(["s-fallback", "s-old"]);

  // Explicit unsettledAt anchors an active thread above newer createdAt threads without relying on updatedAt.
  const unsettledOld = { ...activeOld, unsettledAt: "2026-12-01T12:00:00.000Z" };
  const afterUnsettle = partitionSidebarThreadSections({
    environments: [makeEnv("env-1", "Local", [proj], [unsettledOld, activeNew])],
  });
  expect(afterUnsettle.active.map((e) => e.thread.id)).toEqual(["a-old", "a-new"]);
});

test("concurrent streaming updatedAt ticks across projects do not swap Recent project order", () => {
  const projA = makeProject({
    id: "p-a",
    title: "Alpha",
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
  });
  const projB = makeProject({
    id: "p-b",
    title: "Beta",
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
  });
  const entries = [
    makeSidebarProjectEntry("env-1", "Local", "connected", projA),
    makeSidebarProjectEntry("env-1", "Local", "connected", projB),
  ];

  const threadA = makeThread({
    id: "t-a",
    projectId: "p-a",
    title: "Alpha Running",
    status: "running",
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  });
  const threadB = makeThread({
    id: "t-b",
    projectId: "p-b",
    title: "Beta Running",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  });

  const orderFor = (threads: ThreadShell[]) => {
    const threadsByEnv = new Map([["env-1", threads]]);
    const groupOrder = buildSidebarProjectGroups({
      entries,
      threadsByEnv,
      preferences: {
        ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
        projectSortOrder: "updated_at",
      },
      activeEnvironmentId: "env-1",
    }).map((g) => g.representative.project.id);
    const entryOrder = sortSidebarProjectEntries(entries, threadsByEnv, "updated_at", []).map(
      (e) => e.project.id,
    );
    return { groupOrder, entryOrder };
  };

  expect(orderFor([threadA, threadB])).toEqual({
    groupOrder: ["p-b", "p-a"],
    entryOrder: ["p-b", "p-a"],
  });

  // Alpha streams ahead of Beta while both are running -> Beta stays first.
  expect(
    orderFor([
      { ...threadA, updatedAt: "2026-12-01T12:00:00.000Z" },
      { ...threadB, updatedAt: "2026-12-01T10:05:00.000Z" },
    ]),
  ).toEqual({
    groupOrder: ["p-b", "p-a"],
    entryOrder: ["p-b", "p-a"],
  });

  // Beta then Alpha stream back and forth, including waiting_approval / pendingRequestCount -> still Beta, Alpha.
  expect(
    orderFor([
      { ...threadA, status: "waiting_approval", updatedAt: "2026-12-01T14:00:00.000Z" },
      { ...threadB, status: "idle", pendingRequestCount: 1, updatedAt: "2026-12-01T11:00:00.000Z" },
    ]),
  ).toEqual({
    groupOrder: ["p-b", "p-a"],
    entryOrder: ["p-b", "p-a"],
  });

  // Once Alpha finishes (idle with no pending requests), its newer updatedAt promotes it as expected.
  expect(
    orderFor([
      { ...threadA, status: "idle", pendingRequestCount: 0, updatedAt: "2026-12-01T15:00:00.000Z" },
      { ...threadB, status: "running", updatedAt: "2026-12-01T16:00:00.000Z" },
    ]),
  ).toEqual({
    groupOrder: ["p-a", "p-b"],
    entryOrder: ["p-a", "p-b"],
  });
});
