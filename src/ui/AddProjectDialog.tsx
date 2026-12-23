import type { InputRef } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input, Select, Tab, Tabs } from "nsh/base";

import type {
  CommandId,
  EnvironmentId,
  FsBrowseResult,
  ProjectId,
  ProjectShell,
} from "../contracts";
import {
  CommandRejectedError,
  RpcHttpError,
  type ClientRegistry,
  type ConnectionState,
  type SavedEnvironment,
} from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { connectionMeta, describeError, formatHostPort } from "./logic";
import { SelectTrigger, UiButton, UiErrorBanner } from "./primitives";

export type AddProjectEntryMode = "path" | "existing" | "scratch";

export interface AddProjectDialogProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  initialMode?: AddProjectEntryMode;
  onClose: () => void;
  onProjectSelected?: (environmentId: EnvironmentId, projectId: ProjectId) => void;
  onRestoreFocus?: () => void;
}

export interface ExistingProjectEntry {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly connectionState: ConnectionState;
  readonly project: ProjectShell;
  readonly pathHint: string | null;
  readonly sameTitleCount: number;
}

interface PendingCreateAttempt {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

interface EnvironmentSnapshotLike {
  readonly environmentId: EnvironmentId;
  readonly saved: Pick<SavedEnvironment, "displayName" | "host" | "port" | "useTls">;
  readonly store: {
    readonly projects: () => readonly ProjectShell[];
    readonly connectionState: () => ConnectionState;
  };
}

function connectionDotClass(state: ConnectionState): Record<string, boolean> {
  return {
    "bg-emerald-500": state === "connected",
    "bg-sky-500": state === "connecting" || state === "reconnecting",
    "bg-red-500": state === "auth_error",
    "bg-muted-foreground/40":
      state !== "connected" &&
      state !== "connecting" &&
      state !== "reconnecting" &&
      state !== "auth_error",
  };
}

export function basenameFromPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (cleaned === "") return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export function normalizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "") return "";
  if (/^[\\/]+$/.test(trimmed)) return trimmed[0] ?? "/";
  const driveRoot = /^([A-Za-z]:)[\\/]+$/.exec(trimmed);
  if (driveRoot !== null) return `${driveRoot[1]}${trimmed.includes("\\") ? "\\" : "/"}`;
  return trimmed.replace(/[\\/]+$/, "");
}

/**
 * Mirrors `crates/cgear-server/src/workspace_api.rs::scratch_slug`.
 */
export function scratchSlug(name: string): string {
  let out = "";
  let prevDash = false;
  for (const ch of name.trim()) {
    const lower = ch.toLowerCase();
    const isAsciiAlphaNum =
      (lower >= "a" && lower <= "z") || (lower >= "0" && lower <= "9");
    if (isAsciiAlphaNum) {
      out += lower;
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += "-";
      prevDash = true;
    }
  }
  while (out.endsWith("-")) {
    out = out.slice(0, -1);
  }
  return out === "" ? "scratch" : out;
}

function splitPathSegments(rawPath: string): string[] {
  return normalizeWorkspacePath(rawPath).split(/[\\/]+/).filter(Boolean);
}

/**
 * Returns a map from `projectId` to a short distinguishing path suffix for
 * every active project that shares its trimmed case-insensitive title with at
 * least one sibling in `projects`.
 */
export function buildSameTitleProjectMap(
  projects: readonly ProjectShell[],
): Map<ProjectId, string> {
  const result = new Map<ProjectId, string>();
  const groups = new Map<string, ProjectShell[]>();
  for (const project of projects) {
    if (project.archivedAt !== null) continue;
    const key = project.title.trim().toLowerCase();
    const list = groups.get(key);
    if (list !== undefined) list.push(project);
    else groups.set(key, [project]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const segmentLists = group.map((project) => splitPathSegments(project.workspaceRoot));
    const maxLen = Math.max(1, ...segmentLists.map((segs) => segs.length));
    for (let i = 0; i < group.length; i += 1) {
      const project = group[i]!;
      const mine = segmentLists[i]!;
      const sep = project.workspaceRoot.includes("\\") ? "\\" : "/";
      let label: string | null = null;
      for (let take = Math.min(2, mine.length); take <= maxLen; take += 1) {
        const candidate = mine.slice(-take).join(sep);
        if (candidate === "") continue;
        const collides = segmentLists.some(
          (other, j) => j !== i && other.slice(-take).join(sep) === candidate,
        );
        if (!collides) {
          label = candidate;
          break;
        }
      }
      if (label === null) {
        const base = normalizeWorkspacePath(project.workspaceRoot) || project.workspaceRoot;
        label = `${base} (#${project.id.slice(0, 6)})`;
      }
      result.set(project.id, label);
    }
  }
  return result;
}

export function findDuplicatePathProject(
  projects: readonly ProjectShell[],
  rawPath: string,
): ProjectShell | null {
  const normalized = normalizeWorkspacePath(rawPath);
  if (normalized === "") return null;
  return (
    projects.find(
      (project) =>
        project.archivedAt === null &&
        normalizeWorkspacePath(project.workspaceRoot) === normalized,
    ) ?? null
  );
}

export function findSameTitleProjects(
  projects: readonly ProjectShell[],
  title: string,
  excludeProjectId?: ProjectId,
): ProjectShell[] {
  const key = title.trim().toLowerCase();
  if (key === "") return [];
  return projects.filter(
    (project) =>
      project.archivedAt === null &&
      project.id !== excludeProjectId &&
      project.title.trim().toLowerCase() === key,
  );
}

export function findExistingScratchProject(
  projects: readonly ProjectShell[],
  rawName: string,
): ProjectShell | null {
  const slug = scratchSlug(rawName === "" ? "Scratch" : rawName);
  return (
    projects.find((project) => {
      if (project.archivedAt !== null) return false;
      const segments = splitPathSegments(project.workspaceRoot);
      const last = segments[segments.length - 1]?.toLowerCase();
      const parent = segments[segments.length - 2]?.toLowerCase();
      return parent === "scratch" && last === slug;
    }) ?? null
  );
}

export function findExistingProjectEntries(
  entries: readonly EnvironmentSnapshotLike[],
  query: string,
  activeEnvironmentId: EnvironmentId | null,
): ExistingProjectEntry[] {
  const flat: Array<{
    environmentId: EnvironmentId;
    environmentName: string;
    connectionState: ConnectionState;
    project: ProjectShell;
  }> = [];
  const titleCounts = new Map<string, number>();

  for (const entry of entries) {
    const connectionState = entry.store.connectionState();
    for (const project of entry.store.projects()) {
      if (project.archivedAt !== null) continue;
      flat.push({
        environmentId: entry.environmentId,
        environmentName: entry.saved.displayName,
        connectionState,
        project,
      });
      const key = project.title.trim().toLowerCase();
      titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
    }
  }

  const sameTitleMapByEnv = new Map<EnvironmentId, Map<ProjectId, string>>();
  for (const entry of entries) {
    sameTitleMapByEnv.set(entry.environmentId, buildSameTitleProjectMap(entry.store.projects()));
  }

  const q = query.trim().toLowerCase();
  const filtered = flat.filter((item) => {
    if (q === "") return true;
    return (
      item.project.title.toLowerCase().includes(q) ||
      item.project.workspaceRoot.toLowerCase().includes(q) ||
      item.environmentName.toLowerCase().includes(q)
    );
  });

  filtered.sort((a, b) => {
    const aActive = a.environmentId === activeEnvironmentId;
    const bActive = b.environmentId === activeEnvironmentId;
    if (aActive !== bActive) return aActive ? -1 : 1;
    const titleCmp = a.project.title.localeCompare(b.project.title);
    if (titleCmp !== 0) return titleCmp;
    const envCmp = a.environmentName.localeCompare(b.environmentName);
    if (envCmp !== 0) return envCmp;
    const pathCmp = a.project.workspaceRoot.localeCompare(b.project.workspaceRoot);
    if (pathCmp !== 0) return pathCmp;
    return a.project.id.localeCompare(b.project.id);
  });

  return filtered.map((item) => {
    const titleKey = item.project.title.trim().toLowerCase();
    const sameTitleCount = titleCounts.get(titleKey) ?? 1;
    const pathHint =
      sameTitleMapByEnv.get(item.environmentId)?.get(item.project.id) ?? null;
    return {
      ...item,
      pathHint,
      sameTitleCount,
    };
  });
}

/**
 * Returns `true` when a failed `projectCreate` dispatch may have committed on
 * the server (transport drop, timeout, or 5xx), so retrying should reuse the
 * same `(commandId, projectId)` for idempotency. Explicit server rejections
 * (`CommandRejectedError`) and client 4xx errors return `false` because
 * `event_sink` caches rejected receipts under `commandId`.
 */
export function shouldReusePendingAttempt(error: unknown): boolean {
  if (error instanceof CommandRejectedError) return false;
  if (error instanceof RpcHttpError) {
    if (error.status === 408 || error.status === 429) return true;
    if (error.status >= 400 && error.status < 500) return false;
  }
  return true;
}

export function AddProjectDialog(props: AddProjectDialogProps) {
  const mode = signal<AddProjectEntryMode>(props.initialMode ?? "path");
  const selectedEnvId = signal<EnvironmentId | null>(props.environmentId);
  const title = signal("");
  const workspaceRoot = signal("");
  const scratchName = signal("");
  const existingQuery = signal("");
  const existingHighlight = signal(0);
  const busy = signal(false);
  const scratchBusy = signal(false);
  const error = signal<string | null>(null);
  const scratchError = signal<string | null>(null);
  const browserOpen = signal(false);
  const browseResult = signal<FsBrowseResult | null>(null);
  const browseLoading = signal(false);
  const browseError = signal<string | null>(null);

  let sessionGeneration = 0;
  let browseGeneration = 0;
  let lastPropEnvId: EnvironmentId | null = null;
  let pendingAttempt: PendingCreateAttempt | null = null;
  let pathInputRef: InputRef | null = null;
  let existingSearchRef: InputRef | null = null;
  let scratchNameRef: InputRef | null = null;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;

  const isOpen = computed(() => props.environmentId !== null);
  const entries = computed(() => props.registry.allEnvironmentEntries());
  const effectiveEnvId = computed<EnvironmentId | null>(() => {
    const list = entries();
    if (list.length === 0) return null;
    const chosen = selectedEnvId();
    if (chosen !== null && list.some((entry) => entry.environmentId === chosen)) {
      return chosen;
    }
    if (
      props.environmentId !== null &&
      list.some((entry) => entry.environmentId === props.environmentId)
    ) {
      return props.environmentId;
    }
    return props.registry.activeEnvironmentId() ?? list[0]?.environmentId ?? null;
  });
  const targetEntry = computed(
    () => entries().find((entry) => entry.environmentId === effectiveEnvId()) ?? null,
  );
  const targetConnectionState = computed<ConnectionState>(
    () => targetEntry()?.store.connectionState() ?? "disconnected",
  );
  const targetProjects = computed(() => targetEntry()?.store.projects() ?? []);
  const envSelectItems = computed(() =>
    entries().map((entry) => {
      const state = connectionMeta(entry.store.connectionState()).label;
      return {
        value: entry.environmentId,
        title: `${entry.saved.displayName} · ${state}`,
      };
    }),
  );
  const targetEnvLabel = computed(() => {
    const current = targetEntry();
    if (current === null) return "No server";
    return `${current.saved.displayName} · ${connectionMeta(targetConnectionState()).label}`;
  });

  const duplicatePathProject = computed(() =>
    findDuplicatePathProject(targetProjects(), workspaceRoot()),
  );
  const effectiveTitle = computed(
    () => title().trim() || basenameFromPath(workspaceRoot()) || "Project",
  );
  const sameTitlePeers = computed(() => {
    if (workspaceRoot().trim() === "" && title().trim() === "") return [];
    const dup = duplicatePathProject();
    return findSameTitleProjects(targetProjects(), effectiveTitle(), dup?.id);
  });
  const scratchSlugPreview = computed(() =>
    scratchSlug(scratchName().trim() === "" ? "Scratch" : scratchName()),
  );
  const existingScratchProject = computed(() =>
    findExistingScratchProject(targetProjects(), scratchName()),
  );
  const existingItems = computed(() =>
    findExistingProjectEntries(entries(), existingQuery(), effectiveEnvId()),
  );
  const clampedExistingHighlight = computed(() => {
    const len = existingItems().length;
    if (len === 0) return -1;
    return Math.max(0, Math.min(len - 1, existingHighlight()));
  });

  const browseDirs = computed(() =>
    (browseResult()?.entries ?? []).filter((entry) => entry.isDir),
  );

  const scheduleFocus = (target: () => InputRef | null) => {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    focusTimer = setTimeout(() => {
      focusTimer = null;
      if (isOpen()) target()?.focus();
    }, 0);
  };

  cleanup(() => {
    sessionGeneration += 1;
    browseGeneration += 1;
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  });

  const focusActiveTabInput = (nextMode: AddProjectEntryMode = mode()) => {
    if (nextMode === "existing") scheduleFocus(() => existingSearchRef);
    else if (nextMode === "scratch") scheduleFocus(() => scratchNameRef);
    else scheduleFocus(() => pathInputRef);
  };

  const resetBrowseState = () => {
    browseGeneration += 1;
    browserOpen.set(false);
    browseResult.set(null);
    browseLoading.set(false);
    browseError.set(null);
  };

  const switchTargetEnvironment = (nextEnvId: EnvironmentId) => {
    if (nextEnvId === effectiveEnvId() && selectedEnvId() === nextEnvId) return;
    sessionGeneration += 1;
    pendingAttempt = null;
    selectedEnvId.set(nextEnvId);
    error.set(null);
    scratchError.set(null);
    resetBrowseState();
  };

  effect(() => {
    const incoming = props.environmentId;
    if (incoming === lastPropEnvId) return;
    const wasClosed = lastPropEnvId === null;
    lastPropEnvId = incoming;
    sessionGeneration += 1;
    pendingAttempt = null;
    resetBrowseState();
    error.set(null);
    scratchError.set(null);
    busy.set(false);
    scratchBusy.set(false);

    if (incoming === null) {
      return;
    }

    selectedEnvId.set(incoming);
    if (wasClosed) {
      const nextMode = props.initialMode ?? "path";
      mode.set(nextMode);
      title.set("");
      workspaceRoot.set("");
      scratchName.set("");
      existingQuery.set("");
      existingHighlight.set(0);
      focusActiveTabInput(nextMode);
    }
  });

  effect(() => {
    const len = existingItems().length;
    if (len === 0) {
      existingHighlight.set(0);
    } else if (existingHighlight() >= len) {
      existingHighlight.set(len - 1);
    }
  });

  const selectMode = (nextMode: AddProjectEntryMode) => {
    if (busy() || scratchBusy()) return;
    mode.set(nextMode);
    focusActiveTabInput(nextMode);
  };

  const requestClose = () => {
    if (busy() || scratchBusy()) return;
    props.onClose();
    const restore = props.onRestoreFocus;
    if (restore !== undefined) {
      queueMicrotask(() => restore());
    }
  };

  const openProject = (envId: EnvironmentId, projectId: ProjectId) => {
    props.onProjectSelected?.(envId, projectId);
    props.registry.selectEnvironmentProjectThread(envId, projectId, null);
    props.onClose();
  };

  const loadDirectory = async (targetPath?: string) => {
    const envId = effectiveEnvId();
    if (envId === null) return;
    const mine = ++browseGeneration;
    browseLoading.set(true);
    browseError.set(null);
    try {
      const result = await props.registry.browseFilesystem(envId, targetPath);
      if (mine !== browseGeneration || !isOpen() || effectiveEnvId() !== envId) return;
      browseResult.set(result);
    } catch (err) {
      if (mine !== browseGeneration || !isOpen() || effectiveEnvId() !== envId) return;
      browseError.set(describeError(err));
    } finally {
      if (mine === browseGeneration) browseLoading.set(false);
    }
  };

  const toggleBrowser = () => {
    const next = !browserOpen();
    browserOpen.set(next);
    if (next) {
      const trimmed = workspaceRoot().trim();
      void loadDirectory(trimmed !== "" ? trimmed : undefined);
    } else {
      browseGeneration += 1;
      browseLoading.set(false);
      browseError.set(null);
    }
  };

  const useCurrentFolder = () => {
    const current = browseResult()?.path;
    if (current === undefined || current === "") return;
    workspaceRoot.set(current);
    pendingAttempt = null;
    error.set(null);
    browserOpen.set(false);
    focusActiveTabInput("path");
  };

  const createScratch = async (name?: string) => {
    const envId = effectiveEnvId();
    if (busy() || scratchBusy() || envId === null) return;
    const mySession = sessionGeneration;
    const trimmedName = name?.trim() ?? "";
    scratchBusy.set(true);
    error.set(null);
    scratchError.set(null);
    try {
      const response = await props.registry.ensureScratchProject(
        envId,
        trimmedName !== "" ? { name: trimmedName } : undefined,
      );
      if (mySession !== sessionGeneration || !isOpen()) return;
      openProject(envId, response.project.id);
    } catch (createError) {
      if (mySession !== sessionGeneration || !isOpen()) return;
      const message = describeError(createError);
      if (mode() === "scratch") scratchError.set(message);
      else error.set(message);
    } finally {
      if (mySession === sessionGeneration) scratchBusy.set(false);
    }
  };

  const submit = async () => {
    const envId = effectiveEnvId();
    if (busy() || scratchBusy() || envId === null) return;
    const pathValue = normalizeWorkspacePath(workspaceRoot());
    if (pathValue === "") {
      error.set("Enter a workspace directory path.");
      scheduleFocus(() => pathInputRef);
      return;
    }
    const titleValue = title().trim() || basenameFromPath(pathValue) || "Project";

    // If an earlier ambiguous attempt already landed in the store via WS sync, open it.
    if (
      pendingAttempt !== null &&
      pendingAttempt.environmentId === envId &&
      pendingAttempt.workspaceRoot === pathValue &&
      pendingAttempt.title === titleValue
    ) {
      const synced = targetProjects().find((p) => p.id === pendingAttempt!.projectId);
      if (synced !== undefined) {
        pendingAttempt = null;
        openProject(envId, synced.id);
        return;
      }
    }

    const attempt: PendingCreateAttempt =
      pendingAttempt !== null &&
      pendingAttempt.environmentId === envId &&
      pendingAttempt.workspaceRoot === pathValue &&
      pendingAttempt.title === titleValue
        ? pendingAttempt
        : {
            environmentId: envId,
            workspaceRoot: pathValue,
            title: titleValue,
            commandId: crypto.randomUUID(),
            projectId: crypto.randomUUID(),
          };
    pendingAttempt = attempt;

    const mySession = sessionGeneration;
    busy.set(true);
    error.set(null);
    try {
      const receipt = await props.registry.dispatchCommand(envId, {
        type: "projectCreate",
        commandId: attempt.commandId,
        projectId: attempt.projectId,
        title: attempt.title,
        workspaceRoot: attempt.workspaceRoot,
      });
      if (receipt.status !== "accepted") {
        throw new CommandRejectedError(null, receipt);
      }
      if (mySession !== sessionGeneration || !isOpen()) return;
      pendingAttempt = null;
      openProject(envId, attempt.projectId);
    } catch (createError) {
      if (mySession !== sessionGeneration || !isOpen()) return;
      if (!shouldReusePendingAttempt(createError)) {
        pendingAttempt = null;
      }
      error.set(describeError(createError));
    } finally {
      if (mySession === sessionGeneration) busy.set(false);
    }
  };

  const moveExistingHighlight = (delta: number) => {
    const len = existingItems().length;
    if (len === 0) return;
    const current = clampedExistingHighlight();
    const next = (current + delta + len) % len;
    existingHighlight.set(next);
  };

  const openHighlightedExisting = () => {
    const items = existingItems();
    const idx = clampedExistingHighlight();
    const item = idx >= 0 ? items[idx] : undefined;
    if (item === undefined) return;
    openProject(item.environmentId, item.project.id);
  };

  return (
    <Dialog
      open={isOpen()}
      onClose={requestClose}
      accessibilityLabel="Add or open project"
      backdropClass="bg-black/40"
      class="w-full max-w-lg overflow-hidden rounded-xl border border-border/80 bg-popover p-4 shadow-xl"
    >
      <View testID="add-project-dialog" class="flex-col gap-3" style={{ height: 520 }}>
        <View class="shrink-0 flex-row items-start justify-between gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-semibold text-foreground">Add or open project</Text>
            <Text class="text-xs text-muted-foreground">
              Open an existing project, connect a folder path, or start a scratch workspace.
            </Text>
          </View>
          <UiIconButton
            icon="x"
            size="sm"
            disabled={busy() || scratchBusy()}
            accessibilityLabel="Close add project dialog"
            onPress={requestClose}
            testID="add-project-close"
          />
        </View>

        <View class="shrink-0 flex-row items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <View
              class="size-1.5 shrink-0 rounded-full"
              classList={connectionDotClass(targetConnectionState())}
            />
            <Text class="shrink-0 text-xs font-medium text-muted-foreground">Server</Text>
          </View>
          <If when={entries().length > 1}>
            <View testID="add-project-env-select" class="min-w-0">
              <Select
                items={envSelectItems()}
                value={effectiveEnvId() ?? ""}
                disabled={busy() || scratchBusy()}
                onChange={({ value }) => {
                  if (value !== null && value !== "") {
                    switchTargetEnvironment(value);
                  }
                }}
                accessibilityLabel="Target environment"
                trigger={
                  <SelectTrigger
                    label={targetEnvLabel()}
                    minWidth={160}
                    maxWidth={280}
                  />
                }
                popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
                itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
              />
            </View>
          </If>
          <If when={entries().length <= 1}>
            <View testID="add-project-env-badge" class="min-w-0 flex-row items-center gap-1.5">
              <Text class="truncate text-xs font-medium text-foreground">
                {targetEntry()?.saved.displayName ?? "No server"}
              </Text>
              <If when={targetEntry() !== null}>
                <Text class="shrink-0 truncate font-mono text-[11px] text-muted-foreground">
                  {formatHostPort(targetEntry()!.saved)}
                </Text>
              </If>
            </View>
          </If>
        </View>

        <If when={targetEntry() !== null && targetConnectionState() !== "connected" && mode() !== "existing"}>
          <View
            testID="add-project-env-offline-note"
            class="shrink-0 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5"
          >
            <Text class="text-xs text-amber-800 dark:text-amber-300">
              {`${targetEntry()!.saved.displayName} is ${connectionMeta(targetConnectionState()).label.toLowerCase()}. Requests may fail until it reconnects.`}
            </Text>
          </View>
        </If>

        <Tabs
          orientation="horizontal"
          class="shrink-0 flex-row items-center gap-1 rounded-lg border border-border/60 bg-muted/40 p-1"
          accessibilityLabel="Project entry mode"
        >
          <Tab
            selected={mode() === "path"}
            onPress={() => selectMode("path")}
            testID="add-project-tab-path"
            class="flex-1 flex-row items-center justify-center gap-1.5 rounded-md px-2 py-1 transition hover:bg-accent/70"
            classList={{ "bg-background shadow-xs": mode() === "path" }}
          >
            <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
            <Text class="text-xs font-medium text-foreground">Folder path</Text>
          </Tab>
          <Tab
            selected={mode() === "existing"}
            onPress={() => selectMode("existing")}
            testID="add-project-tab-existing"
            class="flex-1 flex-row items-center justify-center gap-1.5 rounded-md px-2 py-1 transition hover:bg-accent/70"
            classList={{ "bg-background shadow-xs": mode() === "existing" }}
          >
            <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
            <Text class="text-xs font-medium text-foreground">
              {`Existing (${existingItems().length})`}
            </Text>
          </Tab>
          <Tab
            selected={mode() === "scratch"}
            onPress={() => selectMode("scratch")}
            testID="add-project-tab-scratch"
            class="flex-1 flex-row items-center justify-center gap-1.5 rounded-md px-2 py-1 transition hover:bg-accent/70"
            classList={{ "bg-background shadow-xs": mode() === "scratch" }}
          >
            <UiIcon name="sparkles" class="size-3.5 shrink-0 tint-muted-foreground" />
            <Text class="text-xs font-medium text-foreground">Scratch</Text>
          </Tab>
        </Tabs>

        <If when={mode() === "path"}>
          <View class="flex-1 min-h-0 flex-col gap-3">
            <View class="shrink-0 flex-row items-end gap-2">
              <View class="flex-1 min-w-0 gap-1">
                <Text class="text-xs font-medium text-muted-foreground">Workspace path</Text>
                <Input
                  ref={(el) => {
                    pathInputRef = el;
                  }}
                  autoFocus={isOpen() && mode() === "path"}
                  testID="add-project-path"
                  accessibilityLabel="Workspace path"
                  value={workspaceRoot()}
                  onChange={({ value }) => {
                    workspaceRoot.set(value);
                    pendingAttempt = null;
                  }}
                  onSubmit={() => void submit()}
                  placeholder="/home/me/code/project"
                  submitBehavior="submit"
                  autoCapitalize="none"
                  autoCorrect={false}
                  class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                />
              </View>
              <UiButton
                size="sm"
                variant="secondary"
                label={browserOpen() ? "Hide" : "Browse…"}
                disabled={busy() || scratchBusy() || effectiveEnvId() === null}
                onPress={toggleBrowser}
                testID="add-project-browse"
              />
            </View>

            <If when={browserOpen()}>
              <View class="flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-border/70 bg-background/60">
                <View class="shrink-0 border-b border-border/60 px-2.5 py-1.5 flex-row items-center justify-between gap-2">
                  <Text class="flex-1 min-w-0 truncate font-mono text-xs text-muted-foreground">
                    {browseResult()?.path ?? (browseLoading() ? "Loading…" : "Select a directory")}
                  </Text>
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Use current folder"
                    disabled={browseLoading() || browseResult() === null}
                    onPress={useCurrentFolder}
                    testID="add-project-use-dir"
                  />
                </View>
                <If when={browseError() !== null}>
                  <View class="shrink-0 p-2 gap-1.5">
                    <UiErrorBanner message={browseError()} />
                    <View class="flex-row justify-end">
                      <UiButton
                        size="xs"
                        variant="secondary"
                        label="Retry browse"
                        onPress={() => {
                          const trimmed = workspaceRoot().trim();
                          void loadDirectory(trimmed !== "" ? trimmed : undefined);
                        }}
                        testID="add-project-browse-retry"
                      />
                    </View>
                  </View>
                </If>
                <Scroll class="flex-1 min-h-0" contentClass="p-1 gap-0.5">
                  <If when={browseLoading() && browseResult() === null}>
                    <Text class="px-2 py-2 text-xs text-muted-foreground">Loading folders…</Text>
                  </If>
                  <If when={browseResult()?.parentPath}>
                    {(parentPath) => (
                      <Button
                        accessibilityLabel="Open parent directory"
                        onPress={() => void loadDirectory(parentPath())}
                        class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/70 active:opacity-80"
                      >
                        <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                        <Text class="flex-1 min-w-0 truncate font-mono text-xs text-foreground">
                          ..
                        </Text>
                      </Button>
                    )}
                  </If>
                  <Each of={browseDirs()} key={(entry) => entry.path}>
                    {(entry) => (
                      <Button
                        accessibilityLabel={`Open folder ${entry().name}`}
                        onPress={() => void loadDirectory(entry().path)}
                        class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/70 active:opacity-80"
                      >
                        <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                        <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                          {entry().name}
                        </Text>
                        <If when={entry().isGitRepo}>
                          <View class="shrink-0 rounded-sm bg-muted px-1.5 py-0.5">
                            <Text class="text-[10px] font-mono leading-none text-muted-foreground">
                              git
                            </Text>
                          </View>
                        </If>
                      </Button>
                    )}
                  </Each>
                  <If
                    when={
                      !browseLoading() &&
                      browseResult() !== null &&
                      browseDirs().length === 0
                    }
                  >
                    <Text class="px-2 py-2 text-xs text-muted-foreground">
                      No subdirectories in this folder.
                    </Text>
                  </If>
                </Scroll>
              </View>
            </If>

            <View class="shrink-0 gap-1">
              <Text class="text-xs font-medium text-muted-foreground">Title (optional)</Text>
              <Input
                testID="add-project-title"
                accessibilityLabel="Project title"
                value={title()}
                onChange={({ value }) => {
                  title.set(value);
                  pendingAttempt = null;
                }}
                onSubmit={() => void submit()}
                placeholder={basenameFromPath(workspaceRoot()) || "Auto-filled from folder name"}
                submitBehavior="submit"
                autoCapitalize="none"
                autoCorrect={false}
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
            </View>

            <If when={duplicatePathProject()}>
              {(dup) => (
                <View
                  testID="add-project-dup-path-warning"
                  class="shrink-0 flex-row items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2"
                >
                  <Text class="flex-1 min-w-0 text-xs text-amber-800 dark:text-amber-300">
                    {`This folder is already added as “${dup().title}”. Opening it avoids duplicates.`}
                  </Text>
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Open existing"
                    onPress={() => {
                      const envId = effectiveEnvId();
                      if (envId !== null) openProject(envId, dup().id);
                    }}
                    testID="add-project-existing-open-dup"
                  />
                </View>
              )}
            </If>

            <If when={duplicatePathProject() === null && sameTitlePeers().length > 0}>
              <View
                testID="add-project-same-name-hint"
                class="shrink-0 rounded-lg border border-sky-500/25 bg-sky-500/10 px-2.5 py-1.5"
              >
                <Text class="text-xs text-sky-800 dark:text-sky-300">
                  {`Another project named “${effectiveTitle()}” already exists on this server. A separate project will be created and distinguished by its path.`}
                </Text>
              </View>
            </If>

            <If when={error() !== null}>
              <View testID="add-project-error" class="shrink-0 gap-1.5">
                <UiErrorBanner message={error()} />
                <If when={workspaceRoot().trim() !== ""}>
                  <View class="flex-row justify-end">
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Retry"
                      disabled={busy() || scratchBusy()}
                      onPress={() => void submit()}
                      testID="add-project-retry"
                    />
                  </View>
                </If>
              </View>
            </If>

            <If when={!browserOpen()}>
              <View class="flex-1" />
            </If>

            <View class="shrink-0 flex-row items-center justify-between gap-2 pt-1">
              <UiButton
                size="sm"
                variant="secondary"
                label={scratchBusy() ? "Creating…" : "Create scratch project"}
                busy={scratchBusy()}
                disabled={busy() || scratchBusy() || effectiveEnvId() === null}
                onPress={() => void createScratch()}
                testID="add-project-scratch"
              />
              <View class="flex-row items-center gap-2">
                <UiButton
                  size="sm"
                  variant="ghost"
                  label="Cancel"
                  disabled={busy() || scratchBusy()}
                  onPress={requestClose}
                  testID="add-project-cancel"
                />
                <UiButton
                  size="sm"
                  variant="primary"
                  label={busy() ? "Adding…" : "Add project"}
                  busy={busy()}
                  disabled={
                    busy() ||
                    scratchBusy() ||
                    effectiveEnvId() === null ||
                    workspaceRoot().trim() === ""
                  }
                  onPress={() => void submit()}
                  testID="add-project-submit"
                />
              </View>
            </View>
          </View>
        </If>

        <If when={mode() === "existing"}>
          <View class="flex-1 min-h-0 flex-col gap-2.5">
            <View class="shrink-0 h-8 flex-row items-center gap-2 rounded-md border border-input bg-background px-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring">
              <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Input
                ref={(el) => {
                  existingSearchRef = el;
                }}
                testID="add-project-existing-search"
                accessibilityLabel="Search existing projects"
                value={existingQuery()}
                onChange={({ value }) => {
                  existingQuery.set(value);
                  existingHighlight.set(0);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    moveExistingHighlight(1);
                  } else if (event.key === "ArrowUp") {
                    moveExistingHighlight(-1);
                  }
                }}
                onSubmit={() => openHighlightedExisting()}
                placeholder="Search by project name, path, or server…"
                submitBehavior="submit"
                autoCapitalize="none"
                autoCorrect={false}
                class="flex-1 min-w-0 h-7 bg-transparent text-xs text-foreground placeholder:text-muted-foreground"
              />
              <If when={existingQuery().trim() !== ""}>
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Clear existing project search"
                  onPress={() => {
                    existingQuery.set("");
                    existingHighlight.set(0);
                    existingSearchRef?.focus();
                  }}
                />
              </If>
            </View>

            <Scroll
              class="flex-1 min-h-0 rounded-lg border border-border/60 bg-background/40"
              contentClass="p-1 gap-1"
              testID="add-project-existing-list"
            >
              <Each
                of={existingItems()}
                key={(item) => `${item.environmentId}:${item.project.id}`}
              >
                {(item, index) => {
                  const isActive = computed(
                    () =>
                      props.registry.activeEnvironmentId() === item().environmentId &&
                      props.registry.activeProjectId() === item().project.id,
                  );
                  const isHighlighted = computed(() => clampedExistingHighlight() === index());
                  return (
                    <Button
                      accessibilityLabel={`Open project ${item().project.title} on ${item().environmentName} at ${item().project.workspaceRoot}`}
                      onPress={() => openProject(item().environmentId, item().project.id)}
                      testID={`add-project-existing-item-${item().environmentId}-${item().project.id}`}
                      class="w-full flex-col items-start gap-0.5 rounded-md px-2.5 py-2 transition hover:bg-accent/70 active:opacity-80"
                      classList={{
                        "bg-accent text-accent-foreground": isHighlighted(),
                        "bg-transparent": !isHighlighted(),
                      }}
                    >
                      <View class="w-full flex-row items-center gap-2 min-w-0">
                        <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                        <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                          {item().project.title}
                        </Text>
                        <If when={item().sameTitleCount > 1 && item().pathHint !== null}>
                          <Text class="shrink-0 truncate rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {item().pathHint!}
                          </Text>
                        </If>
                        <View class="shrink-0 flex-row items-center gap-1 rounded-sm bg-muted/70 px-1.5 py-0.5">
                          <View
                            class="size-1.5 shrink-0 rounded-full"
                            classList={connectionDotClass(item().connectionState)}
                          />
                          <Text class="text-[10px] text-muted-foreground">
                            {item().environmentName}
                          </Text>
                        </View>
                        <If when={isActive()}>
                          <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                        </If>
                      </View>
                      <Text class="w-full truncate pl-5 font-mono text-[11px] text-muted-foreground">
                        {item().project.workspaceRoot}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
              <If when={existingItems().length === 0}>
                <View class="items-center gap-2 px-3 py-6">
                  <Text class="text-xs text-muted-foreground">
                    {existingQuery().trim() === ""
                      ? "No projects yet across your paired servers."
                      : "No matching projects."}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Add folder path"
                      onPress={() => selectMode("path")}
                    />
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Create scratch"
                      onPress={() => selectMode("scratch")}
                    />
                  </View>
                </View>
              </If>
            </Scroll>

            <View class="shrink-0 flex-row items-center justify-end gap-2 pt-1">
              <UiButton
                size="sm"
                variant="ghost"
                label="Cancel"
                onPress={requestClose}
                testID="add-project-cancel"
              />
            </View>
          </View>
        </If>

        <If when={mode() === "scratch"}>
          <View class="flex-1 min-h-0 flex-col gap-3">
            <View class="shrink-0 gap-1">
              <Text class="text-xs font-medium text-muted-foreground">
                Scratch workspace name (optional)
              </Text>
              <Input
                ref={(el) => {
                  scratchNameRef = el;
                }}
                testID="add-project-scratch-name"
                accessibilityLabel="Scratch workspace name"
                value={scratchName()}
                onChange={({ value }) => scratchName.set(value)}
                onSubmit={() => void createScratch(scratchName())}
                placeholder="Scratch"
                submitBehavior="submit"
                autoCapitalize="none"
                autoCorrect={false}
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
              <Text class="font-mono text-[11px] text-muted-foreground">
                {`Server folder: scratch/${scratchSlugPreview()}`}
              </Text>
            </View>

            <If when={existingScratchProject()}>
              {(existing) => (
                <View
                  testID="add-project-scratch-reuse-hint"
                  class="shrink-0 rounded-lg border border-sky-500/25 bg-sky-500/10 px-2.5 py-2"
                >
                  <Text class="text-xs text-sky-800 dark:text-sky-300">
                    {`Reuses existing scratch project “${existing().title}” at ${existing().workspaceRoot}.`}
                  </Text>
                </View>
              )}
            </If>

            <If when={existingScratchProject() === null}>
              <View class="shrink-0 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2">
                <Text class="text-xs text-muted-foreground">
                  Creates a managed temporary folder on the selected server. Threads started in it keep their conversation and files together.
                </Text>
              </View>
            </If>

            <If when={scratchError() !== null}>
              <View testID="add-project-error" class="shrink-0 gap-1.5">
                <UiErrorBanner message={scratchError()} />
                <View class="flex-row justify-end">
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Retry"
                    disabled={scratchBusy()}
                    onPress={() => void createScratch(scratchName())}
                    testID="add-project-retry"
                  />
                </View>
              </View>
            </If>

            <View class="flex-1" />

            <View class="shrink-0 flex-row items-center justify-end gap-2 pt-1">
              <UiButton
                size="sm"
                variant="ghost"
                label="Cancel"
                disabled={scratchBusy()}
                onPress={requestClose}
                testID="add-project-cancel"
              />
              <UiButton
                size="sm"
                variant="primary"
                label={
                  scratchBusy()
                    ? "Opening…"
                    : existingScratchProject() !== null
                      ? "Open scratch project"
                      : "Create scratch project"
                }
                busy={scratchBusy()}
                disabled={scratchBusy() || effectiveEnvId() === null}
                onPress={() => void createScratch(scratchName())}
                testID="add-project-scratch-submit"
              />
            </View>
          </View>
        </If>
      </View>
    </Dialog>
  );
}
