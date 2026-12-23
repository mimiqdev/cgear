import type { InputRef, JSX } from "nsh";
import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Button, Input, Select } from "nsh/base";

import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProjectShell,
  ThreadShell,
  WorkspaceScanFoldersResult,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import { CommandRejectedError, RpcHttpError } from "../runtime";
import {
  buildSameTitleProjectMap,
  findSameTitleProjects,
  shouldReusePendingAttempt,
} from "./AddProjectDialog";
import { UiIcon } from "./icons";
import {
  decodeModelValue,
  describeError,
  encodeModelValue,
  findModelInfoForSelection,
  modelLabelForSelection,
  modelSelectItems,
} from "./logic";
import {
  SelectTrigger,
  UiBadge,
  UiButton,
  UiErrorBanner,
} from "./primitives";

export const PROJECT_TITLE_MAX_LENGTH = 120;
const DEFAULT_OVERRIDE_VALUE = "__default__";

export interface ProjectProfileValidation {
  readonly ok: boolean;
  readonly trimmed: string;
  readonly error: string | null;
}

export interface ProjectProfileModelTarget {
  readonly kind: "clear" | "set";
  readonly selection: ModelSelection | null;
}

export interface PendingProjectCommand {
  readonly kind: "title" | "model" | "delete";
  readonly envId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly commandId: string;
  readonly title?: string;
  readonly modelTarget?: ProjectProfileModelTarget;
}

export interface ProjectProfilePanelProps {
  registry: ClientRegistry;
  open: boolean;
  openGeneration: number;
  environmentId: EnvironmentId | null;
  environmentName: string;
  scopedProjectId: ProjectId | null;
  onSelectProjectScope: (projectId: ProjectId | null) => void;
  onOpenAddProject?: () => void;
  onCloseDialog: () => void;
  onFlashSavedPill: (envId: EnvironmentId) => void;
  onOpenPairing?: () => void;
  onDirtyEscapeGuardChange?: (active: boolean) => void;
  registerEscapeRevert?: (fn: (() => boolean) | null) => void;
}

export function projectScopeKey(envId: EnvironmentId, projectId: ProjectId): string {
  return `${envId}\u0000${projectId}`;
}

export function projectSyncSignature(envId: EnvironmentId, project: ProjectShell): string {
  return `${envId}\u0000${project.id}\u0000${project.title}\u0000${project.workspaceRoot}\u0000${project.updatedAt}`;
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0 && code <= 0x1f) || code === 0x7f) return true;
  }
  return false;
}

export function validateProjectTitle(raw: string): ProjectProfileValidation {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, trimmed, error: "Project title cannot be empty." };
  }
  if (hasControlCharacters(trimmed)) {
    return {
      ok: false,
      trimmed,
      error: "Project title cannot contain control characters.",
    };
  }
  if (trimmed.length > PROJECT_TITLE_MAX_LENGTH) {
    return {
      ok: false,
      trimmed,
      error: `Project title must be ${PROJECT_TITLE_MAX_LENGTH} characters or fewer.`,
    };
  }
  return { ok: true, trimmed, error: null };
}

export function isProjectModelListed(
  store: EnvironmentStore | null,
  selection: ModelSelection | null,
): boolean {
  if (selection === null) return true;
  const providers = store?.providers() ?? [];
  if (providers.length === 0) return true;
  return findModelInfoForSelection(store, selection) !== null;
}

export function filterProjectList(
  projects: readonly ProjectShell[],
  query: string,
): ProjectShell[] {
  const q = query.trim().toLowerCase();
  const list = [...projects];
  const filtered =
    q === ""
      ? list
      : list.filter((project) => {
          const haystack =
            `${project.title} ${project.workspaceRoot} ${project.id}`.toLowerCase();
          return q
            .split(/\s+/)
            .filter((part) => part !== "")
            .every((part) => haystack.includes(part));
        });
  filtered.sort((a, b) => {
    const aArchived = a.archivedAt !== null ? 1 : 0;
    const bArchived = b.archivedAt !== null ? 1 : 0;
    if (aArchived !== bArchived) return aArchived - bArchived;
    const titleCmp = a.title.localeCompare(b.title);
    if (titleCmp !== 0) return titleCmp;
    const pathCmp = a.workspaceRoot.localeCompare(b.workspaceRoot);
    if (pathCmp !== 0) return pathCmp;
    return a.id.localeCompare(b.id);
  });
  return filtered;
}

/**
 * Reuses the same `commandId` only when the previous attempt outcome is
 * ambiguous (transport drop, timeout, 429, or 5xx). Explicit rejections and
 * client 4xx responses are cached by `command_receipts`, so retries must mint
 * a fresh `commandId`.
 */
export function resolveRetryCommandId(
  previous: PendingProjectCommand | null,
  matches: boolean,
  lastError: unknown,
): string {
  if (
    previous !== null &&
    matches &&
    lastError !== null &&
    shouldReusePendingAttempt(lastError)
  ) {
    return previous.commandId;
  }
  return crypto.randomUUID();
}

export function shouldUpdateActiveSelectionAfterDelete(
  currentActiveEnvId: EnvironmentId | null,
  currentActiveProjectId: ProjectId | null,
  deletedEnvId: EnvironmentId,
  deletedProjectId: ProjectId,
): boolean {
  return (
    currentActiveEnvId === deletedEnvId && currentActiveProjectId === deletedProjectId
  );
}

export function isSameProfileScope(
  currentOpen: boolean,
  currentSessionGen: number,
  currentEnvId: EnvironmentId | null,
  currentProjectId: ProjectId | null,
  captured: {
    sessionGen: number;
    envId: EnvironmentId;
    projectId: ProjectId;
  },
): boolean {
  return (
    currentOpen &&
    currentSessionGen === captured.sessionGen &&
    currentEnvId === captured.envId &&
    currentProjectId === captured.projectId
  );
}

export function formatProjectTimestamp(iso: string | null | undefined): string {
  if (iso === undefined || iso === null || iso === "") return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export async function copyProjectText(
  text: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const nav = (
    globalThis as {
      navigator?: { clipboard?: { writeText?: (value: string) => unknown } };
    }
  ).navigator;
  const clipboard = nav?.clipboard;
  const writeText = clipboard?.writeText;
  if (clipboard === undefined || typeof writeText !== "function") {
    return {
      ok: false,
      error: "Clipboard access is unavailable in this environment. Select and copy the text manually.",
    };
  }
  try {
    await Promise.resolve(writeText.call(clipboard, text));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

function sameModelSelection(
  a: ModelSelection | null,
  b: ModelSelection | null,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.instanceId === b.instanceId && a.model === b.model;
}

function ProjectFolders(props: {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  project: ProjectShell;
  open: boolean;
}) {
  const result = signal<WorkspaceScanFoldersResult | null>(null);
  const error = signal<string | null>(null);
  const busy = signal(false);
  let request: AbortController | null = null;
  const scope = computed(() => JSON.stringify([
    props.open, props.environmentId, props.project.id, props.project.workspaceRoot,
  ]));
  effect(() => {
    scope();
    request?.abort();
    result.set(null);
    error.set(null);
    busy.set(false);
  });
  cleanup(() => request?.abort());

  async function scan() {
    const env = props.environmentId;
    if (!props.open || !env || busy()) return;
    const key = scope();
    const controller = new AbortController();
    request = controller;
    const current = () => !controller.signal.aborted && scope() === key;
    busy.set(true);
    error.set(null);
    try {
      const data = await props.registry.scanProjectFolders(env, props.project.id, controller.signal);
      if (current()) result.set(data);
    } catch (err) {
      if (current()) error.set(describeError(err));
    } finally {
      if (current()) busy.set(false);
    }
  }

  return (
    <ProfileGroup
      label="Repositories"
      description="Scan this checkout for repositories and folders listed in a .code-workspace file. Scanning does not change agent access."
      action={<UiButton label={busy() ? "Scanning…" : error() ? "Retry" : result() ? "Refresh" : "Scan"}
        variant="secondary" size="xs" disabled={busy()} onPress={() => void scan()}
        testID="settings-project-scan" />}
    >
      <If when={error()}>{(message) => (
        <View role="alert" class="p-3"><Text class="text-xs text-red-700 dark:text-red-300">{message()}</Text></View>
      )}</If>
      <If when={result()}>{(data) => (
        <View class="gap-2 p-3" testID="settings-project-folders">
          <Text class="text-xs text-muted-foreground">
            {`${data().isGitRepository ? "Git repository" : "Folder"} · ${data().folders.length} nested folders${data().folders.length === 128 ? " (scan limit)" : ""}`}
          </Text>
          <Each of={data().folders} key={(folder) => folder.path}>{(folder) => (
            <View class="gap-1">
              <Text class="text-xs font-medium">{folder().name}</Text>
              <Text class="text-xs text-muted-foreground select-text">
                {`${folder().isGitRepository ? (folder().hasCommits ? "Git repository" : "Git repository · No commits") : "Folder"} · ${folder().source} · ${folder().path}`}
              </Text>
            </View>
          )}</Each>
        </View>
      )}</If>
    </ProfileGroup>
  );
}

function ProfileGroup(props: {
  label?: string;
  description?: string;
  action?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <View class="gap-2">
      <If when={props.label}>
        {(label) => (
          <View class="flex-row items-center justify-between gap-2 px-1">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {label()}
              </Text>
              <If when={props.description}>
                {(description) => (
                  <Text class="text-xs text-muted-foreground">{description()}</Text>
                )}
              </If>
            </View>
            {props.action}
          </View>
        )}
      </If>
      <View class="overflow-hidden rounded-xl border border-border/70 bg-card">
        {props.children}
      </View>
    </View>
  );
}

function ProfileRow(props: {
  title: string;
  description?: string;
  control?: JSX.Element;
  children?: JSX.Element;
  testID?: string;
}) {
  return (
    <View
      testID={props.testID}
      class="gap-2.5 border-b border-border/50 px-3.5 py-3 last:border-b-0"
    >
      <View class="flex-row items-center justify-between gap-4">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-sm font-medium text-foreground">{props.title}</Text>
          <If when={props.description}>
            {(description) => (
              <Text class="text-xs text-muted-foreground">{description()}</Text>
            )}
          </If>
        </View>
        <If when={props.control !== undefined}>
          <View class="shrink-0 flex-row items-center gap-2">{props.control}</View>
        </If>
      </View>
      {props.children}
    </View>
  );
}

function MetadataReadonlyRow(props: {
  label: string;
  value: string;
  mono?: boolean;
  testID?: string;
}) {
  return (
    <View class="flex-row items-center justify-between gap-4 border-b border-border/50 px-3.5 py-2 last:border-b-0">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text
        testID={props.testID}
        class="truncate text-xs font-medium text-foreground select-text"
        classList={{ "font-mono": props.mono === true }}
      >
        {props.value}
      </Text>
    </View>
  );
}

function NoServerPanelNotice(props: { onOpenPairing?: () => void }) {
  return (
    <View class="gap-2.5 rounded-xl border border-border/70 bg-card p-4">
      <Text class="text-sm font-medium text-foreground">No active server selected</Text>
      <Text class="text-xs text-muted-foreground">
        Pair or select a cgear-server environment to inspect and edit project profiles.
      </Text>
      <If when={props.onOpenPairing !== undefined}>
        <View class="flex-row">
          <UiButton
            size="sm"
            variant="primary"
            label="Pair a server"
            onPress={() => props.onOpenPairing?.()}
            testID="settings-empty-pair"
          />
        </View>
      </If>
    </View>
  );
}

export function ProjectProfilePanel(props: ProjectProfilePanelProps) {
  const listSearchQuery = signal("");
  const titleDraft = signal("");
  const titleTouched = signal(false);
  const titleFocused = signal(false);
  const titleSubmitError = signal<string | null>(null);
  const deleteConfirmKey = signal<string | null>(null);

  const errorMessage = signal<string | null>(null);
  const successMessage = signal<string | null>(null);
  const failedCommand = signal<PendingProjectCommand | null>(null);
  const failedErrorObj = signal<unknown>(null);

  // Scoped busy maps keyed by `${envId}\0${projectId}` so slow operations in one
  // environment never lock editing in another environment.
  const busyTitleKeys = signal<Record<string, boolean>>({});
  const busyModelKeys = signal<Record<string, boolean>>({});
  const busyDeleteKeys = signal<Record<string, boolean>>({});

  let sessionGen = 0;
  let lastSessionKey = "";
  let lastSyncedScopeKey = "";
  let lastSyncedTitle = "";
  let lastSyncedSig = "";
  let titleInputRef: InputRef | null = null;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;

  const setKeyBusy = (
    target: typeof busyTitleKeys,
    key: string,
    busy: boolean,
  ) => {
    target.update((current) => {
      if (busy) {
        if (current[key]) return current;
        return { ...current, [key]: true };
      }
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const clearFeedback = () => {
    errorMessage.set(null);
    successMessage.set(null);
    titleSubmitError.set(null);
    failedCommand.set(null);
    failedErrorObj.set(null);
  };

  const clearFocusTimer = () => {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  };

  const scheduleTitleFocus = () => {
    clearFocusTimer();
    focusTimer = setTimeout(() => {
      focusTimer = null;
      titleInputRef?.focus();
    }, 0);
  };

  cleanup(() => {
    sessionGen += 1;
    clearFocusTimer();
  });

  const envStore = computed<EnvironmentStore | null>(() => {
    const envId = props.environmentId;
    if (envId === null) return null;
    return props.registry.getStore(envId);
  });

  const projects = computed<ProjectShell[]>(() => envStore()?.projects() ?? []);
  const threads = computed<ThreadShell[]>(() => envStore()?.threads() ?? []);

  const scopedProject = computed<ProjectShell | null>(() => {
    const id = props.scopedProjectId;
    if (id === null) return null;
    return projects().find((project) => project.id === id) ?? null;
  });

  const filteredProjects = computed(() => filterProjectList(projects(), listSearchQuery()));
  const sameTitleMap = computed(() => buildSameTitleProjectMap(projects()));

  const threadCountForProject = (projectId: ProjectId): number =>
    threads().filter((thread) => thread.projectId === projectId).length;

  // Reset per-session / per-environment state when dialog closes, reopens, or switches env.
  effect(() => {
    const open = props.open;
    const openGen = props.openGeneration;
    const envId = props.environmentId ?? "__none__";
    const sessionKey = open ? `${openGen}\u0000${envId}` : "closed";
    if (sessionKey === lastSessionKey) return;
    lastSessionKey = sessionKey;
    sessionGen += 1;
    lastSyncedScopeKey = "";
    lastSyncedTitle = "";
    lastSyncedSig = "";
    clearFocusTimer();
    listSearchQuery.set("");
    titleDraft.set("");
    titleTouched.set(false);
    deleteConfirmKey.set(null);
    clearFeedback();
  });

  // Sync draft fields when switching scoped project or when authoritative project updates.
  effect(() => {
    const open = props.open;
    const envId = props.environmentId;
    const project = scopedProject();
    if (!open || envId === null || project === null) {
      if (lastSyncedScopeKey !== "") {
        lastSyncedScopeKey = "";
        lastSyncedTitle = "";
        lastSyncedSig = "";
        titleDraft.set("");
        titleTouched.set(false);
        titleSubmitError.set(null);
        deleteConfirmKey.set(null);
      }
      return;
    }

    const scopeKey = projectScopeKey(envId, project.id);
    const sig = projectSyncSignature(envId, project);

    if (scopeKey !== lastSyncedScopeKey) {
      lastSyncedScopeKey = scopeKey;
      lastSyncedTitle = project.title;
      lastSyncedSig = sig;
      titleDraft.set(project.title);
      titleTouched.set(false);
      deleteConfirmKey.set(null);
      clearFeedback();
      return;
    }

    if (sig !== lastSyncedSig) {
      const prevTitle = lastSyncedTitle;
      const draft = titleDraft();
      const wasDirty = draft !== prevTitle;
      lastSyncedSig = sig;
      lastSyncedTitle = project.title;
      // Preserve unsaved user typing unless server echoed the same trimmed title.
      if (!wasDirty || draft.trim() === project.title) {
        titleDraft.set(project.title);
        titleTouched.set(false);
        titleSubmitError.set(null);
      }
    }
  });

  const currentScopeKey = computed<string | null>(() => {
    const envId = props.environmentId;
    const project = scopedProject();
    if (envId === null || project === null) return null;
    return projectScopeKey(envId, project.id);
  });

  const isTitleSaving = computed(() => {
    const key = currentScopeKey();
    return key !== null && busyTitleKeys()[key] === true;
  });

  const isModelSaving = computed(() => {
    const key = currentScopeKey();
    return key !== null && busyModelKeys()[key] === true;
  });

  const isDeleting = computed(() => {
    const key = currentScopeKey();
    return key !== null && busyDeleteKeys()[key] === true;
  });

  const titleValidation = computed(() => validateProjectTitle(titleDraft()));
  const titleDirty = computed(() => {
    const project = scopedProject();
    if (project === null) return false;
    return titleDraft() !== project.title;
  });

  const revertTitleDraft = () => {
    const project = scopedProject();
    if (project === null) return;
    titleDraft.set(project.title);
    titleTouched.set(false);
    titleSubmitError.set(null);
    if (failedCommand()?.kind === "title") {
      failedCommand.set(null);
      failedErrorObj.set(null);
      errorMessage.set(null);
    }
  };

  effect(() => {
    const active = props.open && titleFocused() && titleDirty();
    props.onDirtyEscapeGuardChange?.(active);
  });

  cleanup(() => {
    props.onDirtyEscapeGuardChange?.(false);
    props.registerEscapeRevert?.(null);
  });

  props.registerEscapeRevert?.(() => {
    if (!titleDirty()) return false;
    revertTitleDraft();
    return true;
  });
  const titleNeedsSave = computed(() => {
    const project = scopedProject();
    if (project === null) return false;
    return titleDraft().trim() !== project.title;
  });
  const visibleTitleError = computed<string | null>(() => {
    const explicit = titleSubmitError();
    if (explicit !== null) return explicit;
    if (titleTouched() && !titleValidation().ok) return titleValidation().error;
    return null;
  });

  const duplicateTitleSiblings = computed<ProjectShell[]>(() => {
    const project = scopedProject();
    if (project === null) return [];
    const candidate = titleValidation().trimmed;
    if (candidate === "") return [];
    return findSameTitleProjects(projects(), candidate, project.id);
  });

  const defaultModelItems = computed(() => [
    { value: DEFAULT_OVERRIDE_VALUE, title: "None (server default)" },
    ...modelSelectItems(envStore(), scopedProject()?.defaultModelSelection ?? null),
  ]);

  const defaultModelValue = computed(() => {
    const selection = scopedProject()?.defaultModelSelection ?? null;
    if (selection === null) return DEFAULT_OVERRIDE_VALUE;
    return encodeModelValue(selection.instanceId, selection.model);
  });

  const defaultModelLabel = computed(() => {
    const selection = scopedProject()?.defaultModelSelection ?? null;
    if (selection === null) return "None (server default)";
    return modelLabelForSelection(envStore(), selection);
  });

  const modelUnlisted = computed(
    () => !isProjectModelListed(envStore(), scopedProject()?.defaultModelSelection ?? null),
  );

  const canRetryError = computed(() => {
    const cmd = failedCommand();
    const envId = props.environmentId;
    const project = scopedProject();
    return (
      cmd !== null &&
      envId !== null &&
      project !== null &&
      cmd.envId === envId &&
      cmd.projectId === project.id
    );
  });

  const isStillCurrent = (captured: {
    sessionGen: number;
    envId: EnvironmentId;
    projectId: ProjectId;
  }): boolean =>
    isSameProfileScope(
      props.open,
      sessionGen,
      props.environmentId,
      props.scopedProjectId,
      captured,
    );

  const handleTitleInput = (value: string) => {
    titleDraft.set(value);
    titleTouched.set(true);
    titleSubmitError.set(null);
    const pending = failedCommand();
    if (pending?.kind === "title") {
      failedCommand.set(null);
      failedErrorObj.set(null);
      errorMessage.set(null);
    }
  };

  const saveProjectTitle = async (project: ProjectShell, forceRetry = false) => {
    const envId = props.environmentId;
    if (envId === null) return;
    const key = projectScopeKey(envId, project.id);
    if (busyTitleKeys()[key]) return;

    const validation = validateProjectTitle(titleDraft());
    if (!validation.ok) {
      titleTouched.set(true);
      titleSubmitError.set(validation.error);
      scheduleTitleFocus();
      return;
    }
    if (!forceRetry && validation.trimmed === project.title) {
      titleTouched.set(false);
      titleSubmitError.set(null);
      return;
    }

    const previous = failedCommand();
    const matchesPrev =
      previous !== null &&
      previous.kind === "title" &&
      previous.envId === envId &&
      previous.projectId === project.id &&
      previous.title === validation.trimmed;
    const commandId = resolveRetryCommandId(
      previous,
      matchesPrev,
      failedErrorObj(),
    );

    const captured = { sessionGen, envId, projectId: project.id };
    setKeyBusy(busyTitleKeys, key, true);
    titleSubmitError.set(null);
    errorMessage.set(null);
    successMessage.set(null);

    try {
      const receipt = await props.registry.dispatchCommand(envId, {
        type: "projectUpdate",
        commandId,
        projectId: project.id,
        title: validation.trimmed,
      });
      if (receipt.status !== "accepted") {
        throw new CommandRejectedError(null, receipt);
      }
      if (!isStillCurrent(captured)) return;
      failedCommand.set(null);
      failedErrorObj.set(null);
      titleTouched.set(false);
      successMessage.set(`Renamed project to “${validation.trimmed}”.`);
      props.onFlashSavedPill(envId);
    } catch (error) {
      if (!isStillCurrent(captured)) return;
      failedCommand.set({
        kind: "title",
        envId,
        projectId: project.id,
        commandId,
        title: validation.trimmed,
      });
      failedErrorObj.set(error);
      errorMessage.set(`Could not rename project: ${describeError(error)}`);
    } finally {
      setKeyBusy(busyTitleKeys, key, false);
    }
  };

  const applyDefaultModelTarget = async (
    project: ProjectShell,
    target: ProjectProfileModelTarget,
  ) => {
    const envId = props.environmentId;
    if (envId === null) return;
    const key = projectScopeKey(envId, project.id);
    if (busyModelKeys()[key]) return;

    const previous = failedCommand();
    const matchesPrev =
      previous !== null &&
      previous.kind === "model" &&
      previous.envId === envId &&
      previous.projectId === project.id &&
      previous.modelTarget?.kind === target.kind &&
      sameModelSelection(
        previous.modelTarget?.selection ?? null,
        target.selection,
      );
    const commandId = resolveRetryCommandId(
      previous,
      matchesPrev,
      failedErrorObj(),
    );

    const captured = { sessionGen, envId, projectId: project.id };
    setKeyBusy(busyModelKeys, key, true);
    errorMessage.set(null);
    successMessage.set(null);

    try {
      const receipt =
        target.kind === "clear"
          ? await props.registry.dispatchCommand(envId, {
              type: "projectUpdate",
              commandId,
              projectId: project.id,
              clearDefaultModel: true,
            })
          : await props.registry.dispatchCommand(envId, {
              type: "projectUpdate",
              commandId,
              projectId: project.id,
              defaultModelSelection: target.selection!,
            });
      if (receipt.status !== "accepted") {
        throw new CommandRejectedError(null, receipt);
      }
      if (!isStillCurrent(captured)) return;
      failedCommand.set(null);
      failedErrorObj.set(null);
      successMessage.set(
        target.kind === "clear"
          ? `Reset default model for “${project.title}” to server default.`
          : `Updated default model for “${project.title}”.`,
      );
      props.onFlashSavedPill(envId);
    } catch (error) {
      if (!isStillCurrent(captured)) return;
      failedCommand.set({
        kind: "model",
        envId,
        projectId: project.id,
        commandId,
        modelTarget: target,
      });
      failedErrorObj.set(error);
      errorMessage.set(
        target.kind === "clear"
          ? `Could not reset default model: ${describeError(error)}`
          : `Could not update default model: ${describeError(error)}`,
      );
    } finally {
      setKeyBusy(busyModelKeys, key, false);
    }
  };

  const handleDefaultModelChange = (project: ProjectShell, value: string | null) => {
    if (value === null) return;
    if (value === DEFAULT_OVERRIDE_VALUE) {
      if (project.defaultModelSelection === null) return;
      void applyDefaultModelTarget(project, { kind: "clear", selection: null });
      return;
    }
    const decoded = decodeModelValue(value);
    if (decoded === null) return;
    if (
      project.defaultModelSelection !== null &&
      project.defaultModelSelection.instanceId === decoded.instanceId &&
      project.defaultModelSelection.model === decoded.model
    ) {
      return;
    }
    void applyDefaultModelTarget(project, {
      kind: "set",
      selection: { instanceId: decoded.instanceId, model: decoded.model },
    });
  };

  const copyField = async (label: string, value: string) => {
    errorMessage.set(null);
    successMessage.set(null);
    const result = await copyProjectText(value);
    if (!props.open) return;
    if (result.ok) {
      successMessage.set(`Copied ${label}.`);
    } else {
      errorMessage.set(`Could not copy ${label}: ${result.error}`);
    }
  };

  const deleteProject = async (project: ProjectShell) => {
    const envId = props.environmentId;
    if (envId === null) return;
    const key = projectScopeKey(envId, project.id);
    if (busyDeleteKeys()[key]) return;

    const previous = failedCommand();
    const matchesPrev =
      previous !== null &&
      previous.kind === "delete" &&
      previous.envId === envId &&
      previous.projectId === project.id;
    const commandId = resolveRetryCommandId(
      previous,
      matchesPrev,
      failedErrorObj(),
    );

    const captured = { sessionGen, envId, projectId: project.id };
    setKeyBusy(busyDeleteKeys, key, true);
    errorMessage.set(null);
    successMessage.set(null);

    try {
      const receipt = await props.registry.dispatchCommand(envId, {
        type: "projectDelete",
        commandId,
        projectId: project.id,
      });
      if (receipt.status !== "accepted") {
        throw new CommandRejectedError(null, receipt);
      }

      // Only update active workspace selection if this exact env+project is still active.
      if (
        shouldUpdateActiveSelectionAfterDelete(
          props.registry.activeEnvironmentId(),
          props.registry.activeProjectId(),
          envId,
          project.id,
        )
      ) {
        const latestProjects = props.registry.getStore(envId)?.projects() ?? [];
        const remaining = latestProjects.filter((item) => item.id !== project.id);
        props.registry.selectEnvironmentProjectThread(
          envId,
          remaining[0]?.id ?? null,
          null,
        );
      }

      if (!isStillCurrent(captured)) return;
      failedCommand.set(null);
      failedErrorObj.set(null);
      deleteConfirmKey.set(null);
      props.onSelectProjectScope(null);
      successMessage.set(`Deleted project “${project.title}”.`);
    } catch (error) {
      if (!isStillCurrent(captured)) return;
      failedCommand.set({
        kind: "delete",
        envId,
        projectId: project.id,
        commandId,
      });
      failedErrorObj.set(error);
      errorMessage.set(`Could not delete project: ${describeError(error)}`);
    } finally {
      setKeyBusy(busyDeleteKeys, key, false);
    }
  };

  const retryFailedCommand = () => {
    const cmd = failedCommand();
    const project = scopedProject();
    if (cmd === null || project === null || props.environmentId !== cmd.envId) return;
    if (cmd.projectId !== project.id) return;
    if (cmd.kind === "title") {
      void saveProjectTitle(project, true);
    } else if (cmd.kind === "model" && cmd.modelTarget !== undefined) {
      void applyDefaultModelTarget(project, cmd.modelTarget);
    } else if (cmd.kind === "delete") {
      void deleteProject(project);
    }
  };

  const isTransientError = computed(() => {
    const err = failedErrorObj();
    if (err === null) return false;
    if (err instanceof CommandRejectedError) return false;
    if (err instanceof RpcHttpError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
      return false;
    }
    return true;
  });

  const openProjectDetail = (projectId: ProjectId) => {
    props.onSelectProjectScope(projectId);
    scheduleTitleFocus();
  };

  return (
    <View class="gap-5">
      <If
        when={props.environmentId !== null}
        else={<NoServerPanelNotice onOpenPairing={props.onOpenPairing} />}
      >
        <View class="gap-5">
          <If when={errorMessage()}>
            {(msg) => (
              <View role="alert" testID="settings-project-error">
                <UiErrorBanner
                  message={
                    isTransientError() && canRetryError()
                      ? `${msg()} Your input is preserved — retry when ready.`
                      : msg()
                  }
                  actionLabel={canRetryError() ? "Retry" : undefined}
                  onAction={canRetryError() ? retryFailedCommand : undefined}
                />
              </View>
            )}
          </If>
          <If when={successMessage()}>
            {(msg) => (
              <View role="status" testID="settings-project-success">
                <UiErrorBanner message={msg()} tone="success" />
              </View>
            )}
          </If>

          <If
            when={props.scopedProjectId !== null && scopedProject() === null}
            else={
              <If
                when={scopedProject()}
                else={
                  <View class="gap-4">
                    <View class="mx-auto w-full max-w-lg items-center gap-2.5 py-1">
                      <View class="size-9 items-center justify-center rounded-xl border border-border/70 bg-muted/40">
                        <UiIcon
                          name="folderOpen"
                          class="size-4 shrink-0 tint-muted-foreground"
                        />
                      </View>
                      <View class="max-w-md items-center gap-1">
                        <Text class="text-sm font-semibold text-foreground">
                          Choose a project
                        </Text>
                        <Text class="text-center text-xs text-muted-foreground">
                          Choose a project on {props.environmentName} to edit its title, default model, metadata, and actions.
                        </Text>
                      </View>
                      <UiButton
                        size="sm"
                        variant="secondary"
                        disabled={props.onOpenAddProject === undefined}
                        onPress={() => {
                          props.onCloseDialog();
                          props.onOpenAddProject?.();
                        }}
                        testID="settings-projects-add"
                      >
                        <UiIcon name="plus" class="size-3.5 shrink-0 tint-foreground" />
                        <Text class="text-xs font-medium text-foreground">Add project</Text>
                      </UiButton>
                    </View>

                    <If when={projects().length > 0}>
                      <View class="gap-3">
                        <View class="h-8 flex-row items-center gap-2 rounded-md border border-input bg-background px-2.5">
                          <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
                          <Input
                            value={listSearchQuery()}
                            onChange={({ value }) => listSearchQuery.set(value)}
                            placeholder="Filter projects by name, path, or ID…"
                            accessibilityLabel="Filter projects"
                            autoCapitalize="none"
                            autoCorrect={false}
                            submitBehavior="submit"
                            testID="settings-project-search"
                            class="flex-1 min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                          />
                          <If when={listSearchQuery() !== ""}>
                            <Button
                              accessibilityLabel="Clear project filter"
                              onPress={() => listSearchQuery.set("")}
                              class="rounded p-0.5 hover:bg-accent"
                            >
                              <UiIcon name="x" class="size-3 shrink-0 tint-muted-foreground" />
                            </Button>
                          </If>
                        </View>

                        <If
                          when={filteredProjects().length > 0}
                          else={
                            <ProfileGroup label="Your projects">
                              <View class="px-3.5 py-4 items-center gap-1">
                                <Text class="text-xs text-muted-foreground">
                                  No projects match “{listSearchQuery().trim()}”.
                                </Text>
                              </View>
                            </ProfileGroup>
                          }
                        >
                          <ProfileGroup label="Your projects">
                            <Each of={filteredProjects()} key={(project) => project.id}>
                              {(project) => {
                                const count = computed(() =>
                                  threadCountForProject(project().id),
                                );
                                const pathHint = computed(
                                  () => sameTitleMap().get(project().id) ?? null,
                                );
                                return (
                                  <Button
                                    onPress={() => openProjectDetail(project().id)}
                                    accessibilityLabel={
                                      pathHint() !== null
                                        ? `${project().title} (${pathHint()})`
                                        : project().title
                                    }
                                    testID={`settings-project-item-${project().id}`}
                                    class="w-full flex-row items-center gap-3 border-b border-border/50 px-3.5 py-2.5 text-left last:border-b-0 transition hover:bg-accent/50"
                                  >
                                    <UiIcon
                                      name="folder"
                                      class="size-4 shrink-0 tint-muted-foreground"
                                    />
                                    <View class="flex-1 min-w-0 gap-0.5">
                                      <View class="flex-row items-center gap-1.5 min-w-0">
                                        <Text class="truncate text-sm font-medium text-foreground">
                                          {project().title}
                                        </Text>
                                        <If when={pathHint()}>
                                          {(hint) => (
                                            <Text class="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                              {hint()}
                                            </Text>
                                          )}
                                        </If>
                                        <If when={project().archivedAt !== null}>
                                          <UiBadge label="Archived" tone="warning" />
                                        </If>
                                      </View>
                                      <Text class="truncate font-mono text-xs text-muted-foreground">
                                        {project().workspaceRoot}
                                      </Text>
                                    </View>
                                    <UiBadge
                                      label={`${count()} ${count() === 1 ? "thread" : "threads"}`}
                                      tone="neutral"
                                    />
                                    <UiIcon
                                      name="chevronRight"
                                      class="size-3.5 shrink-0 tint-muted-foreground"
                                    />
                                  </Button>
                                );
                              }}
                            </Each>
                          </ProfileGroup>
                        </If>
                      </View>
                    </If>

                    <If when={projects().length === 0}>
                      <ProfileGroup label="Your projects">
                        <View class="px-3.5 py-4 items-center gap-2">
                          <Text class="text-xs text-muted-foreground">
                            No projects registered on this environment yet.
                          </Text>
                        </View>
                      </ProfileGroup>
                    </If>
                  </View>
                }
              >
                {(project) => {
                  const confirmKey = computed(() =>
                    props.environmentId !== null
                      ? projectScopeKey(props.environmentId, project().id)
                      : null,
                  );
                  const isConfirmingDelete = computed(
                    () => confirmKey() !== null && deleteConfirmKey() === confirmKey(),
                  );
                  return (
                    <View class="gap-5">
                      <ProfileGroup
                        label="Project Profile"
                        description={`Editing “${project().title}” on ${props.environmentName}.`}
                      >
                        <ProfileRow
                          title="Title"
                          description="Display name shown in the sidebar and command palette. Press Enter to save or Escape to revert."
                          control={
                            <View class="flex-row items-center gap-2">
                              <View style={{ width: 220 }}>
                                <Input
                                  ref={(el) => {
                                    titleInputRef = el;
                                  }}
                                  value={titleDraft()}
                                  onChange={({ value }) => handleTitleInput(value)}
                                  onFocus={() => titleFocused.set(true)}
                                  onBlur={() => titleFocused.set(false)}
                                  onSubmit={() => void saveProjectTitle(project())}
                                  onKeyDown={(event) => {
                                    if (event.isComposing) return;
                                    if (event.key === "Escape" && titleDirty()) {
                                      revertTitleDraft();
                                    }
                                  }}
                                  placeholder="Project title"
                                  accessibilityLabel="Project title"
                                  autoCapitalize="none"
                                  autoCorrect={false}
                                  submitBehavior="submit"
                                  testID="settings-project-title"
                                  class="w-full h-7 rounded-md border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:ring-2"
                                  classList={{
                                    "border-red-500 focus:border-red-500 focus:ring-red-500/30":
                                      visibleTitleError() !== null,
                                    "border-input focus:border-ring focus:ring-ring":
                                      visibleTitleError() === null,
                                  }}
                                />
                              </View>
                              <If when={titleDirty()}>
                                <UiButton
                                  variant="ghost"
                                  size="xs"
                                  label="Revert"
                                  disabled={isTitleSaving()}
                                  onPress={revertTitleDraft}
                                  testID="settings-project-title-revert"
                                />
                              </If>
                              <UiButton
                                variant="primary"
                                size="xs"
                                label={isTitleSaving() ? "Saving…" : "Save"}
                                busy={isTitleSaving()}
                                disabled={
                                  isTitleSaving() ||
                                  !titleValidation().ok ||
                                  !titleNeedsSave()
                                }
                                onPress={() => void saveProjectTitle(project())}
                                testID="settings-project-save-title"
                              />
                            </View>
                          }
                        >
                          <If when={visibleTitleError()}>
                            {(err) => (
                              <View role="alert" testID="settings-project-title-error">
                                <Text class="text-xs text-red-700 dark:text-red-300">
                                  {err()}
                                </Text>
                              </View>
                            )}
                          </If>
                          <If when={visibleTitleError() === null && duplicateTitleSiblings().length > 0}>
                            <View testID="settings-project-same-name-hint">
                              <Text class="text-xs text-amber-800 dark:text-amber-300">
                                {`${duplicateTitleSiblings().length} other ${duplicateTitleSiblings().length === 1 ? "project" : "projects"} on this environment already use this title. Projects remain distinct by ID and workspace path.`}
                              </Text>
                            </View>
                          </If>
                          <If when={titleDirty() && visibleTitleError() === null}>
                            <Text class="text-[11px] text-muted-foreground">
                              {`${titleValidation().trimmed.length}/${PROJECT_TITLE_MAX_LENGTH} characters · Unsaved change`}
                            </Text>
                          </If>
                        </ProfileRow>

                        <ProfileRow
                          title="Workspace path"
                          description="Folder on the selected server. This path is read-only."
                          control={
                            <View class="flex-row items-center gap-2">
                              <View
                                class="h-7 justify-center rounded-md border border-input bg-muted/40 px-2.5"
                                style={{ width: 220 }}
                              >
                                <Text
                                  class="truncate font-mono text-xs text-muted-foreground select-text"
                                  testID="settings-project-path"
                                >
                                  {project().workspaceRoot}
                                </Text>
                              </View>
                              <UiButton
                                variant="secondary"
                                size="xs"
                                label="Copy"
                                onPress={() =>
                                  void copyField("workspace path", project().workspaceRoot)
                                }
                                testID="settings-project-copy-path"
                              />
                            </View>
                          }
                        />

                        <ProfileRow
                          title="Project ID"
                          description="Stable identifier used across commands and links on this environment."
                          control={
                            <View class="flex-row items-center gap-2">
                              <View
                                class="h-7 justify-center rounded-md border border-input bg-muted/40 px-2.5"
                                style={{ width: 220 }}
                              >
                                <Text
                                  class="truncate font-mono text-xs text-muted-foreground select-text"
                                  testID="settings-project-id"
                                >
                                  {project().id}
                                </Text>
                              </View>
                              <UiButton
                                variant="secondary"
                                size="xs"
                                label="Copy"
                                onPress={() => void copyField("project ID", project().id)}
                                testID="settings-project-copy-id"
                              />
                            </View>
                          }
                        />

                        <ProfileRow
                          title="Default model"
                          description="Used when creating new threads in this project."
                          control={
                            <View class="flex-row items-center gap-2">
                              <If when={project().defaultModelSelection !== null}>
                                <UiButton
                                  variant="ghost"
                                  size="xs"
                                  label="Reset"
                                  disabled={isModelSaving()}
                                  onPress={() =>
                                    void applyDefaultModelTarget(project(), {
                                      kind: "clear",
                                      selection: null,
                                    })
                                  }
                                  testID="settings-project-default-model-reset"
                                />
                              </If>
                              <Select
                                items={defaultModelItems()}
                                value={defaultModelValue()}
                                disabled={isModelSaving()}
                                onChange={({ value }) =>
                                  handleDefaultModelChange(project(), value)
                                }
                                accessibilityLabel="Project default model"
                                testID="settings-project-default-model"
                                trigger={
                                  <SelectTrigger
                                    label={defaultModelLabel()}
                                    minWidth={200}
                                    maxWidth={260}
                                  />
                                }
                                popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
                                itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
                              />
                            </View>
                          }
                        >
                          <If when={modelUnlisted()}>
                            <View testID="settings-project-model-unlisted-note">
                              <Text class="text-xs text-amber-800 dark:text-amber-300">
                                Saved default model is not currently listed by this environment&apos;s providers. It will be preserved until you change or reset it.
                              </Text>
                            </View>
                          </If>
                        </ProfileRow>
                      </ProfileGroup>

                      <ProjectFolders registry={props.registry} project={project()}
                        environmentId={props.environmentId} open={props.open} />
                      <ProfileGroup label="Metadata">
                        <MetadataReadonlyRow
                          label="Status"
                          value={project().archivedAt !== null ? "Archived" : "Active"}
                          testID="settings-project-meta-status"
                        />
                        <MetadataReadonlyRow
                          label="Threads"
                          value={`${threadCountForProject(project().id)}`}
                          mono
                          testID="settings-project-meta-threads"
                        />
                        <MetadataReadonlyRow
                          label="Created"
                          value={formatProjectTimestamp(project().createdAt)}
                          testID="settings-project-meta-created"
                        />
                        <MetadataReadonlyRow
                          label="Updated"
                          value={formatProjectTimestamp(project().updatedAt)}
                          testID="settings-project-meta-updated"
                        />
                        <If when={project().archivedAt !== null}>
                          <MetadataReadonlyRow
                            label="Archived"
                            value={formatProjectTimestamp(project().archivedAt)}
                            testID="settings-project-meta-archived"
                          />
                        </If>
                      </ProfileGroup>

                      <ProfileGroup
                        label="Danger Zone"
                        description="Destructive actions for this project record. Files on disk are never deleted."
                      >
                        <ProfileRow
                          title="Delete project"
                          description={`Removes “${project().title}” and its ${threadCountForProject(project().id)} ${threadCountForProject(project().id) === 1 ? "thread" : "threads"} from ${props.environmentName}.`}
                          control={
                            <If
                              when={isConfirmingDelete()}
                              else={
                                <UiButton
                                  variant="danger"
                                  size="xs"
                                  label="Delete project"
                                  disabled={isDeleting()}
                                  onPress={() => {
                                    if (confirmKey() !== null) {
                                      deleteConfirmKey.set(confirmKey());
                                    }
                                  }}
                                  testID="settings-project-delete"
                                />
                              }
                            >
                              <View class="flex-row items-center gap-2">
                                <UiButton
                                  variant="ghost"
                                  size="xs"
                                  label="Cancel"
                                  disabled={isDeleting()}
                                  onPress={() => deleteConfirmKey.set(null)}
                                  testID="settings-project-delete-cancel"
                                />
                                <UiButton
                                  variant="danger"
                                  size="xs"
                                  label={isDeleting() ? "Deleting…" : "Confirm delete?"}
                                  busy={isDeleting()}
                                  disabled={isDeleting()}
                                  onPress={() => void deleteProject(project())}
                                  testID="settings-project-delete-confirm"
                                />
                              </View>
                            </If>
                          }
                        />
                      </ProfileGroup>
                    </View>
                  );
                }}
              </If>
            }
          >
            <View
              testID="settings-project-unavailable"
              class="gap-3 rounded-xl border border-border/70 bg-card p-5"
            >
              <Text class="text-sm font-semibold text-foreground">
                This project is no longer available
              </Text>
              <Text class="text-xs text-muted-foreground">
                The selected project could not be found on {props.environmentName}. It may have been deleted or belongs to a different environment.
              </Text>
              <View class="flex-row">
                <UiButton
                  size="sm"
                  variant="secondary"
                  label="Show all projects"
                  onPress={() => props.onSelectProjectScope(null)}
                  testID="settings-project-back-all"
                />
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
