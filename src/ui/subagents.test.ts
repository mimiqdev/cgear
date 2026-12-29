import { expect, test } from "nsh/test";

import type {
  DelegatedTaskRecord,
  ProjectShell,
  ThreadDetail,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime";
import { summarizeSubagents } from "./subagents";

const PROJECT: ProjectShell = {
  id: "p1",
  title: "Project",
  workspaceRoot: "/repos/p1",
  defaultModelSelection: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  archivedAt: null,
};

function makeThread(
  id: ThreadId,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id,
    projectId: "p1",
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  childThreadId: ThreadId,
  overrides: Partial<DelegatedTaskRecord> = {},
): DelegatedTaskRecord {
  return {
    taskId,
    parentThreadId: "parent",
    parentRunId: "run-parent",
    childThreadId,
    childRunId: `run-${childThreadId}`,
    title: `Task ${childThreadId}`,
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workState: "working",
    status: "running",
    hasPendingQuestion: false,
    hasPendingApproval: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

function makeDetail(
  thread: ThreadShell,
  delegatedTasks: DelegatedTaskRecord[] = [],
): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks,
    checkpoints: [],
    seq: 1,
  };
}

test("summarizeSubagents keeps running entries in stable createdAt order regardless of updatedAt ticks", () => {
  const parent = makeThread("parent", { status: "running" });
  const subOld = makeThread("sub-old", {
    status: "running",
    lineage: { parentThreadId: "parent", relationshipToParent: "subagent", rootThreadId: "parent" },
    createdAt: "2026-12-01T10:01:00.000Z",
    updatedAt: "2026-12-01T10:01:00.000Z",
  });
  const subNew = makeThread("sub-new", {
    status: "running",
    lineage: { parentThreadId: "parent", relationshipToParent: "subagent", rootThreadId: "parent" },
    createdAt: "2026-12-01T10:02:00.000Z",
    updatedAt: "2026-12-01T10:02:00.000Z",
  });
  const subDoneOld = makeThread("sub-done-old", {
    status: "idle",
    lineage: { parentThreadId: "parent", relationshipToParent: "subagent", rootThreadId: "parent" },
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:05:00.000Z",
  });
  const subDoneNew = makeThread("sub-done-new", {
    status: "idle",
    lineage: { parentThreadId: "parent", relationshipToParent: "subagent", rootThreadId: "parent" },
    createdAt: "2026-12-01T09:10:00.000Z",
    updatedAt: "2026-12-01T09:12:00.000Z",
  });

  const store = new EnvironmentStore("env-1");
  store.applyShellMessage({
    type: "snapshot",
    seq: 1,
    projects: [PROJECT],
    threads: [parent, subOld, subNew, subDoneOld, subDoneNew],
  });
  store.applyThreadMessage("parent", {
    type: "snapshot",
    seq: 1,
    detail: makeDetail(parent, [
      makeTask("t-old", "sub-old", {
        createdAt: "2026-12-01T10:01:00.000Z",
        updatedAt: "2026-12-01T10:01:00.000Z",
      }),
      makeTask("t-new", "sub-new", {
        createdAt: "2026-12-01T10:02:00.000Z",
        updatedAt: "2026-12-01T10:02:00.000Z",
      }),
      makeTask("t-done-old", "sub-done-old", {
        workState: "completed",
        status: "completed",
        createdAt: "2026-12-01T09:00:00.000Z",
        updatedAt: "2026-12-01T09:05:00.000Z",
        completedAt: "2026-12-01T09:05:00.000Z",
      }),
      makeTask("t-done-new", "sub-done-new", {
        workState: "completed",
        status: "completed",
        createdAt: "2026-12-01T09:10:00.000Z",
        updatedAt: "2026-12-01T09:12:00.000Z",
        completedAt: "2026-12-01T09:12:00.000Z",
      }),
    ]),
  });

  const before = summarizeSubagents(store, "parent");
  expect(before.entries.map((entry) => entry.id)).toEqual([
    "sub-new",
    "sub-old",
    "sub-done-new",
    "sub-done-old",
  ]);

  // Simulate streaming updatedAt mutations on both older running and older finished entries.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 2,
    thread: { ...subOld, updatedAt: "2026-12-01T15:00:00.000Z" },
  });
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 3,
    thread: { ...subDoneOld, updatedAt: "2026-12-01T16:00:00.000Z" },
  });
  store.applyThreadMessage("parent", {
    type: "snapshot",
    seq: 2,
    detail: makeDetail(parent, [
      makeTask("t-old", "sub-old", {
        createdAt: "2026-12-01T10:01:00.000Z",
        updatedAt: "2026-12-01T15:00:00.000Z",
      }),
      makeTask("t-new", "sub-new", {
        createdAt: "2026-12-01T10:02:00.000Z",
        updatedAt: "2026-12-01T10:02:05.000Z",
      }),
      makeTask("t-done-old", "sub-done-old", {
        workState: "completed",
        status: "completed",
        createdAt: "2026-12-01T09:00:00.000Z",
        updatedAt: "2026-12-01T16:00:00.000Z",
        completedAt: "2026-12-01T09:05:00.000Z",
      }),
      makeTask("t-done-new", "sub-done-new", {
        workState: "completed",
        status: "completed",
        createdAt: "2026-12-01T09:10:00.000Z",
        updatedAt: "2026-12-01T09:12:00.000Z",
        completedAt: "2026-12-01T09:12:00.000Z",
      }),
    ]),
  });

  const after = summarizeSubagents(store, "parent");
  expect(after.entries.map((entry) => entry.id)).toEqual([
    "sub-new",
    "sub-old",
    "sub-done-new",
    "sub-done-old",
  ]);
});
