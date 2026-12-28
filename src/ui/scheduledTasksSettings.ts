// Scheduled Tasks state and actions for the Settings dialog's Scheduler section.
//
// SettingsDialog creates one controller for its lifetime so the task list (shown as
// the nav badge) and the new/edit drafts survive switching between Settings sections;
// ScheduledTasksSettingsPanel renders it.

import { effect, signal, type Accessor, type Signal } from "nsh";
import { toast } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectShell,
  RuntimeMode,
  ScheduledTaskRecord,
  ScheduledThreadStrategy,
  WorkspaceMode,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";

export type ScheduleKind = "cron" | "one-shot";

export type ScheduledTasksRegistry = Pick<
  ClientRegistry,
  | "activeProjectId"
  | "listScheduledTasks"
  | "createScheduledTask"
  | "updateScheduledTask"
  | "deleteScheduledTask"
  | "runScheduledTaskNow"
>;

export interface ScheduledTaskForm {
  name: Signal<string>;
  scheduleKind: Signal<ScheduleKind>;
  scheduleValue: Signal<string>;
  prompt: Signal<string>;
  threadStrategy: Signal<ScheduledThreadStrategy>;
  runtimeMode: Signal<RuntimeMode | null>;
  workspaceMode: Signal<WorkspaceMode | null>;
}

export interface ScheduledTasksSettings {
  /** Projects a new task can run in. */
  projects: Accessor<readonly ProjectShell[]>;
  tasks: Signal<ScheduledTaskRecord[]>;
  loading: Signal<boolean>;
  error: Signal<string | null>;
  success: Signal<string | null>;
  /** Task being toggled or deleted. */
  busyId: Signal<string | null>;
  runningId: Signal<string | null>;
  creating: Signal<boolean>;
  /** New-task draft; `projectId` is the project the task runs in. */
  draft: ScheduledTaskForm & { projectId: Signal<string | null> };
  /** Inline edit draft for the task `editingId` names. */
  edit: ScheduledTaskForm & { saving: Signal<boolean> };
  editingId: Signal<string | null>;
  /** Loads the list; `isCurrent` turns false when a newer load supersedes this one. */
  load: (envId: EnvironmentId, isCurrent: () => boolean) => Promise<void>;
  clearFeedback: () => void;
  toggleEnabled: (task: ScheduledTaskRecord, enabled: boolean) => Promise<void>;
  runNow: (task: ScheduledTaskRecord) => Promise<void>;
  remove: (task: ScheduledTaskRecord) => Promise<void>;
  /** Opens the inline editor prefilled from `task`, or closes it when already open. */
  toggleEdit: (task: ScheduledTaskRecord) => void;
  saveEdit: (task: ScheduledTaskRecord) => Promise<void>;
  create: () => Promise<void>;
}

export interface CreateScheduledTasksSettingsOptions {
  registry: ScheduledTasksRegistry;
  environmentId: Accessor<EnvironmentId | null>;
  projects: Accessor<readonly ProjectShell[]>;
}

function createForm(): ScheduledTaskForm {
  return {
    name: signal(""),
    scheduleKind: signal<ScheduleKind>("cron"),
    scheduleValue: signal(""),
    prompt: signal(""),
    threadStrategy: signal<ScheduledThreadStrategy>("reuse"),
    runtimeMode: signal<RuntimeMode | null>(null),
    workspaceMode: signal<WorkspaceMode | null>(null),
  };
}

/** The message to show when the form cannot be submitted, or null when it can. */
function formError(form: ScheduledTaskForm): string | null {
  if (form.prompt().trim() === "") return "Prompt is required for a scheduled task.";
  if (form.scheduleValue().trim() === "") {
    return form.scheduleKind() === "cron"
      ? "Cron expression is required (e.g. 0 9 * * *)."
      : "One-shot ISO timestamp is required (e.g. 2026-12-24T09:00:00Z).";
  }
  return null;
}

export function createScheduledTasksSettings(
  options: CreateScheduledTasksSettingsOptions,
): ScheduledTasksSettings {
  const { registry } = options;
  const tasks = signal<ScheduledTaskRecord[]>([]);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const success = signal<string | null>(null);
  const busyId = signal<string | null>(null);
  const runningId = signal<string | null>(null);
  const creating = signal(false);
  const draft = { ...createForm(), projectId: signal<string | null>(null) };
  const edit = { ...createForm(), saving: signal(false) };
  const editingId = signal<string | null>(null);

  const clearFeedback = () => {
    error.set(null);
    success.set(null);
  };

  const succeed = (message: string) => {
    success.set(message);
    toast.success(message);
  };

  const replaceTask = (updated: ScheduledTaskRecord) => {
    tasks.update((list) => list.map((item) => (item.id === updated.id ? updated : item)));
  };

  // Keep the new-task project on a project that exists once projects load or change.
  effect(() => {
    const list = options.projects();
    const current = draft.projectId();
    if (current !== null && list.some((project) => project.id === current)) return;
    const fallback = registry.activeProjectId();
    if (fallback !== null && list.some((project) => project.id === fallback)) {
      draft.projectId.set(fallback);
    } else {
      draft.projectId.set(list[0]?.id ?? null);
    }
  });

  const load = async (envId: EnvironmentId, isCurrent: () => boolean) => {
    loading.set(true);
    error.set(null);
    try {
      const items = await registry.listScheduledTasks(envId);
      if (!isCurrent()) return;
      tasks.set(items);
    } catch (err) {
      if (!isCurrent()) return;
      error.set(describeError(err));
    } finally {
      if (isCurrent()) loading.set(false);
    }
  };

  const toggleEnabled = async (task: ScheduledTaskRecord, enabled: boolean) => {
    const envId = options.environmentId();
    if (envId === null || busyId() !== null) return;
    busyId.set(task.id);
    clearFeedback();
    try {
      const updated = await registry.updateScheduledTask(envId, task.id, { enabled });
      replaceTask(updated);
      succeed(`${updated.name} ${updated.enabled ? "enabled" : "paused"}.`);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      busyId.set(null);
    }
  };

  const runNow = async (task: ScheduledTaskRecord) => {
    const envId = options.environmentId();
    if (envId === null || runningId() !== null) return;
    runningId.set(task.id);
    clearFeedback();
    try {
      const response = await registry.runScheduledTaskNow(envId, task.id);
      replaceTask(response.task);
      succeed(`Started "${task.name}" (thread ${response.threadId.slice(0, 8)}).`);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      runningId.set(null);
    }
  };

  const remove = async (task: ScheduledTaskRecord) => {
    const envId = options.environmentId();
    if (envId === null || busyId() !== null) return;
    busyId.set(task.id);
    clearFeedback();
    try {
      await registry.deleteScheduledTask(envId, task.id);
      tasks.update((list) => list.filter((item) => item.id !== task.id));
      if (editingId() === task.id) editingId.set(null);
      succeed(`Deleted "${task.name}".`);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      busyId.set(null);
    }
  };

  const toggleEdit = (task: ScheduledTaskRecord) => {
    clearFeedback();
    if (editingId() === task.id) {
      editingId.set(null);
      return;
    }
    const isOneShot =
      (task.cronExpression === null || task.cronExpression.trim() === "") &&
      task.runAt !== null &&
      task.runAt.trim() !== "";
    edit.name.set(task.name);
    edit.prompt.set(task.prompt);
    edit.scheduleKind.set(isOneShot ? "one-shot" : "cron");
    edit.scheduleValue.set(isOneShot ? (task.runAt ?? "") : (task.cronExpression ?? ""));
    edit.threadStrategy.set(task.threadStrategy ?? "reuse");
    edit.runtimeMode.set(task.runtimeMode ?? null);
    edit.workspaceMode.set(task.workspaceMode ?? null);
    editingId.set(task.id);
  };

  const saveEdit = async (task: ScheduledTaskRecord) => {
    const envId = options.environmentId();
    if (envId === null || edit.saving()) return;
    const invalid = formError(edit);
    if (invalid !== null) {
      error.set(invalid);
      return;
    }
    const name = edit.name().trim();
    const scheduleValue = edit.scheduleValue().trim();
    edit.saving.set(true);
    clearFeedback();
    try {
      const updated = await registry.updateScheduledTask(envId, task.id, {
        ...(name !== "" ? { name } : {}),
        prompt: edit.prompt().trim(),
        cronExpression: edit.scheduleKind() === "cron" ? scheduleValue : null,
        runAt: edit.scheduleKind() === "one-shot" ? scheduleValue : null,
        threadStrategy: edit.threadStrategy(),
        runtimeMode: edit.runtimeMode(),
        workspaceMode: edit.workspaceMode(),
      });
      replaceTask(updated);
      editingId.set(null);
      succeed(`Updated "${updated.name}".`);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      edit.saving.set(false);
    }
  };

  const create = async () => {
    const envId = options.environmentId();
    if (envId === null || creating()) return;
    const invalid = formError(draft);
    if (invalid !== null) {
      error.set(invalid);
      return;
    }
    const name = draft.name().trim();
    const scheduleValue = draft.scheduleValue().trim();
    const projectId = draft.projectId();
    const runtimeMode = draft.runtimeMode();
    const workspaceMode = draft.workspaceMode();
    creating.set(true);
    clearFeedback();
    try {
      const created = await registry.createScheduledTask(envId, {
        ...(name !== "" ? { name } : {}),
        ...(projectId !== null ? { projectId } : {}),
        prompt: draft.prompt().trim(),
        cronExpression: draft.scheduleKind() === "cron" ? scheduleValue : null,
        runAt: draft.scheduleKind() === "one-shot" ? scheduleValue : null,
        enabled: true,
        threadStrategy: draft.threadStrategy(),
        ...(runtimeMode !== null ? { runtimeMode } : {}),
        ...(workspaceMode !== null ? { workspaceMode } : {}),
      });
      tasks.update((list) => [...list, created]);
      draft.name.set("");
      draft.scheduleValue.set("");
      draft.prompt.set("");
      draft.threadStrategy.set("reuse");
      draft.runtimeMode.set(null);
      draft.workspaceMode.set(null);
      succeed(`Created "${created.name}".`);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      creating.set(false);
    }
  };

  return {
    projects: options.projects,
    tasks,
    loading,
    error,
    success,
    busyId,
    runningId,
    creating,
    draft,
    edit,
    editingId,
    load,
    clearFeedback,
    toggleEnabled,
    runNow,
    remove,
    toggleEdit,
    saveEdit,
    create,
  };
}
