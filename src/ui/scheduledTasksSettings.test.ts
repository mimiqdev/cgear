import { expect, test } from "nsh/test";
import { signal } from "nsh";

import type { ProjectShell, ScheduledTaskRecord } from "../contracts";
import {
  createScheduledTasksSettings,
  type ScheduledTasksRegistry,
} from "./scheduledTasksSettings";

function project(id: string, title: string): ProjectShell {
  return {
    id,
    title,
    workspaceRoot: `/repo/${id}`,
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  };
}

function task(overrides: Partial<ScheduledTaskRecord> = {}): ScheduledTaskRecord {
  return {
    id: "task-1",
    projectId: "p1",
    threadId: null,
    name: "Daily triage",
    cronExpression: "0 9 * * *",
    runAt: null,
    prompt: "Summarize failing checks",
    enabled: true,
    lastRunAt: null,
    nextRunAt: null,
    lastError: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

interface Call {
  method: string;
  args: unknown[];
}

function setup(options: { tasks?: ScheduledTaskRecord[]; activeProjectId?: string | null } = {}) {
  const calls: Call[] = [];
  const stored = [...(options.tasks ?? [])];
  const projects = signal<ProjectShell[]>([project("p1", "Alpha"), project("p2", "Beta")]);
  const pendingLists: Array<(items: ScheduledTaskRecord[]) => void> = [];
  const registry: ScheduledTasksRegistry = {
    activeProjectId: signal<string | null>(options.activeProjectId ?? null),
    listScheduledTasks: (...args) => {
      calls.push({ method: "list", args });
      return new Promise((resolve) => pendingLists.push(resolve));
    },
    createScheduledTask: async (...args) => {
      calls.push({ method: "create", args });
      const body = args[1];
      return task({ id: "task-new", name: body.name ?? "Untitled", prompt: body.prompt });
    },
    updateScheduledTask: async (...args) => {
      calls.push({ method: "update", args });
      const current = stored.find((item) => item.id === args[1]) ?? task({ id: args[1] });
      return { ...current, ...args[2] } as ScheduledTaskRecord;
    },
    deleteScheduledTask: async (...args) => {
      calls.push({ method: "delete", args });
      return { ok: true };
    },
    runScheduledTaskNow: async (...args) => {
      calls.push({ method: "run", args });
      return { task: task({ id: args[1] }), threadId: "thread-abcdef123", runId: "run-1" };
    },
  };
  const environmentId = signal<string | null>("env-1");
  const settings = createScheduledTasksSettings({ registry, environmentId, projects });
  settings.tasks.set(stored);
  return { settings, calls, projects, environmentId, pendingLists };
}

test("create sends a one-shot schedule as runAt and resets the draft except kind and project", async () => {
  const { settings, calls } = setup();
  settings.draft.projectId.set("p2");
  settings.draft.scheduleKind.set("one-shot");
  settings.draft.scheduleValue.set("  2026-12-24T09:00:00Z ");
  settings.draft.prompt.set("  Ship the release notes  ");
  settings.draft.threadStrategy.set("new_thread");

  await settings.create();

  expect(calls).toEqual([
    {
      method: "create",
      args: [
        "env-1",
        {
          projectId: "p2",
          prompt: "Ship the release notes",
          cronExpression: null,
          runAt: "2026-12-24T09:00:00Z",
          enabled: true,
          threadStrategy: "new_thread",
        },
      ],
    },
  ]);
  expect(settings.tasks().map((item) => item.id)).toEqual(["task-new"]);
  expect(settings.success()).toBe('Created "Untitled".');
  expect(settings.draft.prompt()).toBe("");
  expect(settings.draft.scheduleValue()).toBe("");
  expect(settings.draft.threadStrategy()).toBe("reuse");
  expect(settings.draft.scheduleKind()).toBe("one-shot");
  expect(settings.draft.projectId()).toBe("p2");
});

test("create refuses a missing prompt or schedule without calling the server", async () => {
  const { settings, calls } = setup();
  settings.draft.scheduleValue.set("0 9 * * *");
  await settings.create();
  expect(settings.error()).toBe("Prompt is required for a scheduled task.");

  settings.draft.prompt.set("Do it");
  settings.draft.scheduleKind.set("one-shot");
  settings.draft.scheduleValue.set("   ");
  await settings.create();
  expect(settings.error()).toBe(
    "One-shot ISO timestamp is required (e.g. 2026-12-24T09:00:00Z).",
  );
  expect(calls).toEqual([]);
});

test("editing a one-shot task prefills its timestamp and saves explicit default overrides", async () => {
  const oneShot = task({
    id: "task-once",
    cronExpression: null,
    runAt: "2026-12-31T08:00:00Z",
    runtimeMode: "full-access",
  });
  const { settings, calls } = setup({ tasks: [oneShot] });

  settings.toggleEdit(oneShot);
  expect(settings.editingId()).toBe("task-once");
  expect(settings.edit.scheduleKind()).toBe("one-shot");
  expect(settings.edit.scheduleValue()).toBe("2026-12-31T08:00:00Z");
  expect(settings.edit.runtimeMode()).toBe("full-access");

  settings.edit.runtimeMode.set(null);
  settings.edit.scheduleKind.set("cron");
  settings.edit.scheduleValue.set("*/5 * * * *");
  await settings.saveEdit(oneShot);

  expect(calls[0]?.args[2]).toEqual({
    name: "Daily triage",
    prompt: "Summarize failing checks",
    cronExpression: "*/5 * * * *",
    runAt: null,
    threadStrategy: "reuse",
    runtimeMode: null,
    workspaceMode: null,
  });
  expect(settings.editingId()).toBe(null);
  expect(settings.tasks()[0]?.cronExpression).toBe("*/5 * * * *");

  settings.toggleEdit(oneShot);
  settings.toggleEdit(oneShot);
  expect(settings.editingId()).toBe(null);
});

test("deleting the task being edited closes its editor", async () => {
  const first = task({ id: "a" });
  const second = task({ id: "b", name: "Weekly" });
  const { settings } = setup({ tasks: [first, second] });
  settings.toggleEdit(second);

  await settings.remove(first);
  expect(settings.editingId()).toBe("b");

  await settings.remove(second);
  expect(settings.tasks()).toEqual([]);
  expect(settings.editingId()).toBe(null);
  expect(settings.success()).toBe('Deleted "Weekly".');
});

test("a superseded load does not overwrite the list", async () => {
  const { settings, pendingLists } = setup({ tasks: [task({ id: "kept" })] });
  let current = true;
  const stale = settings.load("env-1", () => current);
  current = false;
  pendingLists[0]?.([task({ id: "stale" })]);
  await stale;
  expect(settings.tasks().map((item) => item.id)).toEqual(["kept"]);

  const fresh = settings.load("env-1", () => true);
  pendingLists[1]?.([task({ id: "fresh" })]);
  await fresh;
  expect(settings.tasks().map((item) => item.id)).toEqual(["fresh"]);
  expect(settings.loading()).toBe(false);
});

test("the new-task project falls back to the active project, then the first project", () => {
  const { settings, projects } = setup({ activeProjectId: "p2" });
  expect(settings.draft.projectId()).toBe("p2");

  settings.draft.projectId.set("missing");
  expect(settings.draft.projectId()).toBe("p2");

  projects.set([project("p3", "Gamma")]);
  expect(settings.draft.projectId()).toBe("p3");
});
