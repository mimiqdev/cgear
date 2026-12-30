import type { InputRef } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input as RefInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  Select,
  Spinner,
  Tabs,
  TabsList,
  toast,
} from "nsh-shadcn";

import type {
  CommandId,
  EnvironmentId,
  FsBrowseResult,
  ProjectId,
  ProjectScript,
  ProjectShell,
} from "../contracts";
import {
  CommandRejectedError,
  RpcHttpError,
  type ClientRegistry,
  type ConnectionState,
  type SavedEnvironment,
} from "../runtime";
import {
  copyProjectScriptsToTarget,
  inferCloneRepoName,
  listCrossServerProjects,
  resolveSourceProjectClonePrefill,
  validateCloneBranchName,
  validateCloneDestinationPath,
  validateGitCloneUrl,
  type CrossServerProjectCandidate,
} from "./addProjectClone";
import { HoverTabsTrigger, UiIcon, UiIconButton } from "./icons";
import { UiButton } from "./primitives";
import { connectionMeta, describeError, formatHostPort } from "./logic";

export {
  inferCloneRepoName,
  validateCloneBranchName,
  validateCloneDestinationName,
  validateCloneDestinationPath,
  validateGitCloneUrl,
} from "./addProjectClone";

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30";

export type AddProjectEntryMode = "path" | "existing" | "clone" | "scratch";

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
  readonly environmentEndpoint: string;
  readonly sameEnvironmentNameCount: number;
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
    environmentEndpoint: string;
    connectionState: ConnectionState;
    project: ProjectShell;
  }> = [];
  const titleCounts = new Map<string, number>();
  const envNameCounts = new Map<string, number>();

  for (const entry of entries) {
    const envNameKey = entry.saved.displayName.trim().toLowerCase();
    envNameCounts.set(envNameKey, (envNameCounts.get(envNameKey) ?? 0) + 1);
    const connectionState = entry.store.connectionState();
    const environmentEndpoint = formatHostPort(entry.saved);
    for (const project of entry.store.projects()) {
      if (project.archivedAt !== null) continue;
      flat.push({
        environmentId: entry.environmentId,
        environmentName: entry.saved.displayName,
        environmentEndpoint,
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
      item.environmentName.toLowerCase().includes(q) ||
      item.environmentEndpoint.toLowerCase().includes(q)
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
      sameEnvironmentNameCount: envNameCounts.get(item.environmentName.trim().toLowerCase()) ?? 1,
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
  const cloneUrl = signal("");
  const cloneName = signal("");
  const cloneBranch = signal("");
  const cloneDestination = signal("");
  const cloneBusy = signal(false);
  const cloneError = signal<string | null>(null);
  const selectedSourceKey = signal<string | null>(null);
  const selectedSourceUrl = signal<string | null>(null);
  const sourceLoadingKey = signal<string | null>(null);
  const sourceNotice = signal<string | null>(null);
  const sourceScripts = signal<readonly ProjectScript[]>([]);
  const copyScriptsEnabled = signal(true);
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
  let sourceFetchGeneration = 0;
  let lastPropEnvId: EnvironmentId | null = null;
  let pendingAttempt: PendingCreateAttempt | null = null;
  let pathInputRef: InputRef | null = null;
  let cloneUrlRef: InputRef | null = null;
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
        title: `${entry.saved.displayName} (${formatHostPort(entry.saved)}) · ${state}`,
      };
    }),
  );
  const targetEnvLabel = computed(() => {
    const current = targetEntry();
    if (current === null) return "No server";
    return `${current.saved.displayName} (${formatHostPort(current.saved)}) · ${connectionMeta(targetConnectionState()).label}`;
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
  const connectedServerCount = computed(
    () => entries().filter((entry) => entry.store.connectionState() === "connected").length,
  );
  const crossServerProjects = computed(() => {
    if (connectedServerCount() < 2) return [];
    return listCrossServerProjects(entries(), effectiveEnvId());
  });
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
    sourceFetchGeneration += 1;
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  });

  const inferredCloneName = computed(() => inferCloneRepoName(cloneUrl()));
  const anyBusy = computed(() => busy() || scratchBusy() || cloneBusy());

  const focusActiveTabInput = (nextMode: AddProjectEntryMode = mode()) => {
    if (nextMode === "existing") scheduleFocus(() => existingSearchRef);
    else if (nextMode === "clone") scheduleFocus(() => cloneUrlRef);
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

  const resetSourceSelection = () => {
    sourceFetchGeneration += 1;
    selectedSourceKey.set(null);
    selectedSourceUrl.set(null);
    sourceLoadingKey.set(null);
    sourceNotice.set(null);
    sourceScripts.set([]);
    copyScriptsEnabled.set(true);
  };

  const switchTargetEnvironment = (nextEnvId: EnvironmentId) => {
    if (nextEnvId === effectiveEnvId() && selectedEnvId() === nextEnvId) return;
    sessionGeneration += 1;
    pendingAttempt = null;
    selectedEnvId.set(nextEnvId);
    error.set(null);
    cloneError.set(null);
    scratchError.set(null);
    resetSourceSelection();
    resetBrowseState();
  };

  const selectSourceProject = async (candidate: CrossServerProjectCandidate) => {
    if (cloneBusy()) return;
    const mine = ++sourceFetchGeneration;
    selectedSourceKey.set(candidate.key);
    selectedSourceUrl.set(null);
    sourceLoadingKey.set(candidate.key);
    cloneUrl.set("");
    cloneName.set("");
    cloneBranch.set("");
    sourceNotice.set(null);
    cloneError.set(null);
    sourceScripts.set([]);
    copyScriptsEnabled.set(true);
    try {
      const [remote, scriptsResult] = await Promise.all([
        props.registry.getProjectGitRemote(candidate.environmentId, candidate.project.id),
        props.registry
          .getProjectScriptSettings(candidate.environmentId, candidate.project.id)
          .catch(() => ({ revision: "", scripts: [] as ProjectScript[] })),
      ]);
      if (mine !== sourceFetchGeneration || !isOpen()) return;
      const prefill = resolveSourceProjectClonePrefill(
        candidate.project.title,
        candidate.sourceServerLabel,
        remote,
        scriptsResult.scripts,
      );
      if (!prefill.ok) {
        sourceNotice.set(prefill.message);
        sourceScripts.set([]);
        return;
      }
      cloneUrl.set(prefill.url);
      cloneName.set(prefill.name);
      cloneBranch.set(prefill.branch);
      selectedSourceUrl.set(prefill.url);
      sourceScripts.set(prefill.scripts);
      copyScriptsEnabled.set(true);
      sourceNotice.set(null);
    } catch (err) {
      if (mine !== sourceFetchGeneration || !isOpen()) return;
      sourceNotice.set(
        `Could not read Git info from ${candidate.sourceServerLabel}: ${describeError(err)}`,
      );
    } finally {
      if (mine === sourceFetchGeneration) sourceLoadingKey.set(null);
    }
  };

  effect(() => {
    const incoming = props.environmentId;
    if (incoming === lastPropEnvId) return;
    const wasClosed = lastPropEnvId === null;
    lastPropEnvId = incoming;
    sessionGeneration += 1;
    pendingAttempt = null;
    resetBrowseState();
    resetSourceSelection();
    error.set(null);
    cloneError.set(null);
    scratchError.set(null);
    busy.set(false);
    cloneBusy.set(false);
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
      cloneUrl.set("");
      cloneName.set("");
      cloneBranch.set("");
      cloneDestination.set("");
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
    if (anyBusy()) return;
    mode.set(nextMode);
    focusActiveTabInput(nextMode);
  };

  const requestClose = () => {
    if (anyBusy()) return;
    props.onClose();
    const restore = props.onRestoreFocus;
    if (restore !== undefined) {
      queueMicrotask(() => restore());
    }
  };

  const submitClone = async () => {
    const envId = effectiveEnvId();
    if (anyBusy() || sourceLoadingKey() !== null || envId === null) return;
    const urlCheck = validateGitCloneUrl(cloneUrl());
    if (!urlCheck.ok) {
      cloneError.set(urlCheck.error);
      scheduleFocus(() => cloneUrlRef);
      return;
    }
    const branchErr = validateCloneBranchName(cloneBranch());
    if (branchErr !== null) {
      cloneError.set(branchErr);
      return;
    }
    const destErr = validateCloneDestinationPath(cloneDestination());
    if (destErr !== null) {
      cloneError.set(destErr);
      return;
    }

    const scriptsToCopy = copyScriptsEnabled() ? [...sourceScripts()] : [];
    const mySession = sessionGeneration;
    cloneBusy.set(true);
    cloneError.set(null);
    try {
      const nameValue = cloneName().trim();
      const branchValue = cloneBranch().trim();
      const destValue = cloneDestination().trim();
      const result = await props.registry.cloneProject(envId, {
        url: urlCheck.url,
        ...(nameValue !== "" ? { name: nameValue } : {}),
        ...(branchValue !== "" ? { branch: branchValue } : {}),
        ...(destValue !== "" ? { destinationDir: destValue } : {}),
      });
      if (mySession !== sessionGeneration || !isOpen()) return;
      if (scriptsToCopy.length > 0) {
        const copyResult = await copyProjectScriptsToTarget(
          props.registry,
          envId,
          result.project.id,
          scriptsToCopy,
        );
        if (mySession !== sessionGeneration || !isOpen()) return;
        if (copyResult.error !== null) {
          toast.error(
            `Cloned “${result.project.title}”, but could not copy project scripts: ${copyResult.error}`,
          );
        } else {
          toast.success(
            `Cloned project “${result.project.title}” and copied ${copyResult.copiedCount} script${copyResult.copiedCount === 1 ? "" : "s"}.`,
          );
        }
      } else {
        toast.success(`Cloned project “${result.project.title}”.`);
      }
      openProject(envId, result.project.id);
    } catch (err) {
      if (mySession !== sessionGeneration || !isOpen()) return;
      cloneError.set(describeError(err));
    } finally {
      if (mySession === sessionGeneration) cloneBusy.set(false);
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
      toast.success(`Opened scratch project “${response.project.title}”.`);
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
      toast.success(`Added project “${attempt.title}”.`);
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
      onOpenChange={({ open }) => {
        if (!open) requestClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        class="sm:max-w-xl p-6 gap-0 overflow-hidden bg-popover"
      >
        <View testID="add-project-dialog" class="relative flex-col gap-4" style={{ height: 540 }}>
          <View class="shrink-0">
            <DialogHeader class="pr-8">
              <DialogTitle text="Add or open project" />
              <DialogDescription text="Open an existing project, connect a folder path, clone a Git URL, or start a scratch workspace." />
            </DialogHeader>
            <UiIconButton
              icon="x"
              size="sm"
              disabled={anyBusy()}
              accessibilityLabel="Close add project dialog"
              onPress={requestClose}
              testID="add-project-close"
              class="absolute -top-2 -right-2 text-muted-foreground hover:text-foreground"
            />
          </View>

          <View class="shrink-0 flex-row items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2">
            <View class="flex-row items-center gap-2 min-w-0">
              <View
                class="size-2 shrink-0 rounded-full"
                classList={connectionDotClass(targetConnectionState())}
              />
              <Text class="shrink-0 text-xs font-medium text-muted-foreground">Server</Text>
            </View>
            <If when={entries().length > 1}>
              <View testID="add-project-env-select" class="min-w-0">
                <Select
                  items={envSelectItems()}
                  value={effectiveEnvId() ?? ""}
                  size="sm"
                  disabled={busy() || scratchBusy()}
                  onValueChange={({ value }) => {
                    if (value !== null && value !== "") {
                      switchTargetEnvironment(value);
                    }
                  }}
                  accessibilityLabel="Target server"
                  placeholder={targetEnvLabel()}
                />
              </View>
            </If>
            <If when={entries().length <= 1}>
              <View testID="add-project-env-badge" class="min-w-0 flex-row items-center gap-2">
                <Text class="truncate text-sm font-medium text-foreground">
                  {targetEntry()?.saved.displayName ?? "No server"}
                </Text>
                <If when={targetEntry() !== null}>
                  <Badge
                    variant="outline"
                    label={formatHostPort(targetEntry()!.saved)}
                    class="font-mono"
                  />
                </If>
              </View>
            </If>
          </View>

          <If when={targetEntry() !== null && targetConnectionState() !== "connected" && mode() !== "existing"}>
            <Alert
              testID="add-project-env-offline-note"
              class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 border-amber-500/30 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-100"
            >
              <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription
                description={`${targetEntry()!.saved.displayName} is ${connectionMeta(targetConnectionState()).label.toLowerCase()}. Requests may fail until it reconnects.`}
                class="text-xs text-amber-800 dark:text-amber-200"
              />
            </Alert>
          </If>

          <Tabs
            orientation="horizontal"
            value={mode()}
            onValueChange={({ value }) => {
              if (
                value === "path" ||
                value === "existing" ||
                value === "clone" ||
                value === "scratch"
              ) {
                selectMode(value);
              }
            }}
            class="shrink-0"
          >
            <TabsList class="w-full" accessibilityLabel="Project entry mode">
              <HoverTabsTrigger
                value="path"
                testID="add-project-tab-path"
                class="flex-1"
              >
                <UiIcon name="folder" class="size-3.5 shrink-0 text-current" />
                <Text>Folder path</Text>
              </HoverTabsTrigger>
              <HoverTabsTrigger
                value="existing"
                testID="add-project-tab-existing"
                class="flex-1"
              >
                <UiIcon name="search" class="size-3.5 shrink-0 text-current" />
                <Text>{`Existing (${existingItems().length})`}</Text>
              </HoverTabsTrigger>
              <HoverTabsTrigger
                value="clone"
                testID="add-project-tab-clone"
                class="flex-1"
              >
                <UiIcon name="gitBranch" class="size-3.5 shrink-0 text-current" />
                <Text>Clone URL</Text>
              </HoverTabsTrigger>
              <HoverTabsTrigger
                value="scratch"
                testID="add-project-tab-scratch"
                class="flex-1"
              >
                <UiIcon name="sparkles" class="size-3.5 shrink-0 text-current" />
                <Text>Scratch</Text>
              </HoverTabsTrigger>
            </TabsList>
          </Tabs>

          <If when={mode() === "path"}>
            <View class="flex-1 min-h-0 flex-col gap-4">
              <FieldGroup class="gap-4 shrink-0">
                <Field>
                  <FieldLabel label="Workspace path" />
                  <View class="flex-row items-center gap-2">
                    <RefInput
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
                      class={`${SHADCN_INPUT_CLASS} flex-1 font-mono`}
                    />
                    <UiButton
                      variant="secondary"
                      label={browserOpen() ? "Hide" : "Browse…"}
                      disabled={busy() || scratchBusy() || effectiveEnvId() === null}
                      onPress={toggleBrowser}
                      testID="add-project-browse"
                    />
                  </View>
                </Field>
              </FieldGroup>

              <If when={browserOpen()}>
                <View class="flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background/60">
                  <View class="shrink-0 border-b border-border px-3 py-2 flex-row items-center justify-between gap-2">
                    <Text class="flex-1 min-w-0 truncate font-mono text-xs text-muted-foreground">
                      {browseResult()?.path ?? (browseLoading() ? "Loading…" : "Select a directory")}
                    </Text>
                    <UiButton
                      size="sm"
                      variant="secondary"
                      label="Use current folder"
                      disabled={browseLoading() || browseResult() === null}
                      onPress={useCurrentFolder}
                      testID="add-project-use-dir"
                    />
                  </View>
                  <If when={browseError() !== null}>
                    <View class="shrink-0 p-3 gap-2">
                      <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2">
                        <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                        <AlertDescription description={browseError()} class="text-xs" />
                      </Alert>
                      <View class="flex-row justify-end">
                        <UiButton
                          size="sm"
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
                  <Scroll class="flex-1 min-h-0" contentClass="p-1.5 gap-0.5">
                    <If when={browseLoading() && browseResult() === null}>
                      <Text class="px-2.5 py-2 text-xs text-muted-foreground">Loading folders…</Text>
                    </If>
                    <If when={browseResult()?.parentPath}>
                      {(parentPath) => (
                        <BaseButton
                          accessibilityLabel="Open parent directory"
                          onPress={() => void loadDirectory(parentPath())}
                          class="h-8 w-full flex-row items-center gap-2 rounded-md px-2.5 transition hover:bg-accent active:opacity-80"
                        >
                          <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                          <Text class="flex-1 min-w-0 truncate font-mono text-sm text-foreground">
                            ..
                          </Text>
                        </BaseButton>
                      )}
                    </If>
                    <Each of={browseDirs()} key={(entry) => entry.path}>
                      {(entry) => (
                        <BaseButton
                          accessibilityLabel={`Open folder ${entry().name}`}
                          onPress={() => void loadDirectory(entry().path)}
                          class="h-8 w-full flex-row items-center gap-2 rounded-md px-2.5 transition hover:bg-accent active:opacity-80"
                        >
                          <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                          <Text class="flex-1 min-w-0 truncate text-sm text-foreground">
                            {entry().name}
                          </Text>
                          <If when={entry().isGitRepo}>
                            <Badge variant="secondary" label="git" class="font-mono" />
                          </If>
                        </BaseButton>
                      )}
                    </Each>
                    <If
                      when={
                        !browseLoading() &&
                        browseResult() !== null &&
                        browseDirs().length === 0
                      }
                    >
                      <Text class="px-2.5 py-2 text-xs text-muted-foreground">
                        No subdirectories in this folder.
                      </Text>
                    </If>
                  </Scroll>
                </View>
              </If>

              <Field class="shrink-0">
                <FieldLabel label="Title (optional)" />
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
                />
              </Field>

              <If when={duplicatePathProject()}>
                {(dup) => (
                  <Alert
                    testID="add-project-dup-path-warning"
                    class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 border-amber-500/30 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-100"
                  >
                    <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription class="w-full">
                      <View class="w-full flex-row items-center justify-between gap-2">
                        <Text class="flex-1 min-w-0 text-xs text-amber-800 dark:text-amber-200">
                          {`This folder is already added as “${dup().title}”. Opening it avoids duplicates.`}
                        </Text>
                        <UiButton
                          size="sm"
                          variant="secondary"
                          label="Open existing"
                          onPress={() => {
                            const envId = effectiveEnvId();
                            if (envId !== null) openProject(envId, dup().id);
                          }}
                          testID="add-project-existing-open-dup"
                        />
                      </View>
                    </AlertDescription>
                  </Alert>
                )}
              </If>

              <If when={duplicatePathProject() === null && sameTitlePeers().length > 0}>
                <Alert
                  testID="add-project-same-name-hint"
                  class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 border-sky-500/30 bg-sky-500/10 py-2.5 text-sky-900 dark:text-sky-100"
                >
                  <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription
                    description={`Another project named “${effectiveTitle()}” already exists on this server. A separate project will be created and distinguished by its path.`}
                    class="text-xs text-sky-800 dark:text-sky-200"
                  />
                </Alert>
              </If>

              <If when={error() !== null}>
                <View testID="add-project-error" class="shrink-0 gap-2">
                  <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2.5">
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription description={error()} class="text-xs" />
                  </Alert>
                  <If when={workspaceRoot().trim() !== ""}>
                    <View class="flex-row justify-end">
                      <UiButton
                        size="sm"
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

              <DialogFooter class="shrink-0 sm:justify-between">
                <UiButton
                  variant="secondary"
                  label={scratchBusy() ? "Creating…" : "Create scratch project"}
                  disabled={busy() || scratchBusy() || effectiveEnvId() === null}
                  leading={scratchBusy() ? <Spinner class="size-4" /> : undefined}
                  onPress={() => void createScratch()}
                  testID="add-project-scratch"
                />
                <View class="flex-row items-center gap-2">
                  <UiButton
                    variant="secondary"
                    label="Cancel"
                    disabled={busy() || scratchBusy()}
                    onPress={requestClose}
                    testID="add-project-cancel"
                  />
                  <UiButton
                    variant="primary"
                    label={busy() ? "Adding…" : "Add project"}
                    disabled={
                      busy() ||
                      scratchBusy() ||
                      effectiveEnvId() === null ||
                      workspaceRoot().trim() === ""
                    }
                    leading={busy() ? <Spinner class="size-4" /> : undefined}
                    onPress={() => void submit()}
                    testID="add-project-submit"
                  />
                </View>
              </DialogFooter>
            </View>
          </If>

          <If when={mode() === "existing"}>
            <View class="flex-1 min-h-0 flex-col gap-3">
              <View class="relative shrink-0 flex-row items-center">
                <View class="pointer-events-none absolute left-3 z-10">
                  <UiIcon name="search" class="size-4 shrink-0 tint-muted-foreground" />
                </View>
                <RefInput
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
                  class={`${SHADCN_INPUT_CLASS} pl-9 pr-9`}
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
                    class="absolute right-1.5"
                  />
                </If>
              </View>

              <Scroll
                class="flex-1 min-h-0 rounded-lg border border-border bg-background/40"
                contentClass="p-1.5 gap-1"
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
                      <BaseButton
                        accessibilityLabel={`Open project ${item().project.title} on ${item().environmentName} at ${item().project.workspaceRoot}`}
                        onPress={() => openProject(item().environmentId, item().project.id)}
                        testID={`add-project-existing-item-${item().environmentId}-${item().project.id}`}
                        class="w-full flex-col items-start gap-0.5 rounded-md px-3 py-2.5 transition hover:bg-accent active:opacity-80"
                        classList={{
                          "bg-accent text-accent-foreground": isHighlighted(),
                          "bg-transparent": !isHighlighted(),
                        }}
                      >
                        <View class="w-full flex-row items-center gap-2 min-w-0">
                          <UiIcon name="folder" class="size-4 shrink-0 tint-muted-foreground" />
                          <Text class="flex-1 min-w-0 truncate text-sm font-medium text-foreground">
                            {item().project.title}
                          </Text>
                          <If when={item().sameTitleCount > 1 && item().pathHint !== null}>
                            <Badge
                              variant="secondary"
                              label={item().pathHint!}
                              class="font-mono"
                            />
                          </If>
                          <View class="shrink-0 flex-row items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2 py-0.5">
                            <View
                              class="size-1.5 shrink-0 rounded-full"
                              classList={connectionDotClass(item().connectionState)}
                            />
                            <Text class="text-[11px] font-medium text-muted-foreground">
                              {item().sameEnvironmentNameCount > 1
                                ? `${item().environmentName} (${item().environmentEndpoint})`
                                : item().environmentName}
                            </Text>
                          </View>
                          <If when={isActive()}>
                            <UiIcon name="check" class="size-4 shrink-0 tint-foreground" />
                          </If>
                        </View>
                        <Text class="w-full truncate pl-6 font-mono text-xs text-muted-foreground">
                          {item().project.workspaceRoot}
                        </Text>
                      </BaseButton>
                    );
                  }}
                </Each>
                <If when={existingItems().length === 0}>
                  <Empty class="py-8">
                    <EmptyHeader>
                      <EmptyTitle
                        title={
                          existingQuery().trim() === ""
                            ? "No projects yet"
                            : "No matching projects"
                        }
                      />
                      <EmptyDescription
                        description={
                          existingQuery().trim() === ""
                            ? "Add a folder path or create a scratch workspace to get started."
                            : "Try a different search query or add a new folder."
                        }
                      />
                    </EmptyHeader>
                    <EmptyContent class="flex-row items-center gap-2">
                      <UiButton
                        size="sm"
                        variant="secondary"
                        label="Add folder path"
                        onPress={() => selectMode("path")}
                      />
                      <UiButton
                        size="sm"
                        variant="secondary"
                        label="Create scratch"
                        onPress={() => selectMode("scratch")}
                      />
                    </EmptyContent>
                  </Empty>
                </If>
              </Scroll>

              <DialogFooter class="shrink-0">
                <UiButton
                  variant="secondary"
                  label="Cancel"
                  onPress={requestClose}
                  testID="add-project-cancel"
                />
              </DialogFooter>
            </View>
          </If>

          <If when={mode() === "clone"}>
            <View class="flex-1 min-h-0 flex-col gap-3">
              <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-1">
                <If when={crossServerProjects().length > 0}>
                  <View
                    testID="add-project-clone-source-section"
                    class="shrink-0 flex-col gap-1.5 rounded-lg border border-border bg-muted/25 p-2.5"
                  >
                    <View class="flex-row items-center justify-between gap-2 px-0.5">
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <UiIcon name="copy" class="size-3.5 shrink-0 tint-muted-foreground" />
                        <Text class="text-xs font-medium text-foreground">
                          Copy from another server
                        </Text>
                      </View>
                      <Text class="text-[11px] text-muted-foreground">
                        Auto-fills Git URL & branch
                      </Text>
                    </View>
                    <Scroll
                      class="max-h-28"
                      contentClass="gap-1"
                      testID="add-project-clone-source-list"
                    >
                      <Each of={crossServerProjects()} key={(item) => item.key}>
                        {(item) => {
                          const isSelected = computed(() => selectedSourceKey() === item().key);
                          const isLoading = computed(() => sourceLoadingKey() === item().key);
                          return (
                            <BaseButton
                              disabled={cloneBusy()}
                              accessibilityLabel={`Copy ${item().project.title} from ${item().sourceServerLabel}`}
                              onPress={() => void selectSourceProject(item())}
                              testID={`add-project-clone-source-${item().environmentId}-${item().project.id}`}
                              class="w-full flex-row items-center gap-2 rounded-md px-2 py-1.5 transition hover:bg-accent active:opacity-80"
                              classList={{
                                "bg-accent": isSelected(),
                                "bg-transparent": !isSelected(),
                              }}
                            >
                              <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                                {item().project.title}
                              </Text>
                              <If when={item().alreadyOnTargetByTitle}>
                                <Badge variant="outline" label="On target" class="text-[10px]" />
                              </If>
                              <Badge
                                variant="secondary"
                                label={item().sourceServerLabel}
                                class="max-w-44 truncate text-[10px] font-mono"
                              />
                              <If when={isLoading()}>
                                <Spinner class="size-3.5 shrink-0" />
                              </If>
                              <If when={!isLoading() && isSelected() && sourceNotice() === null}>
                                <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                              </If>
                            </BaseButton>
                          );
                        }}
                      </Each>
                    </Scroll>
                  </View>
                </If>

                <If when={sourceNotice() !== null}>
                  <View testID="add-project-clone-source-notice" class="shrink-0">
                    <Alert class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 py-2 text-amber-900 dark:text-amber-100">
                      <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                      <AlertDescription
                        description={sourceNotice()}
                        class="text-xs text-amber-800 dark:text-amber-200"
                      />
                    </Alert>
                  </View>
                </If>

                <FieldGroup class="gap-3 shrink-0">
                  <Field>
                    <FieldLabel label="Git repository URL" />
                    <RefInput
                      ref={(el) => {
                        cloneUrlRef = el;
                      }}
                      autoFocus={isOpen() && mode() === "clone"}
                      testID="add-project-clone-url"
                      accessibilityLabel="Git repository URL"
                      value={cloneUrl()}
                      onChange={({ value }) => {
                        cloneUrl.set(value);
                        cloneError.set(null);
                        if (selectedSourceUrl() !== null && value.trim() !== selectedSourceUrl()) {
                          resetSourceSelection();
                        } else if (sourceNotice() !== null) {
                          sourceNotice.set(null);
                        }
                      }}
                      onSubmit={() => void submitClone()}
                      placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git"
                      submitBehavior="submit"
                      autoCapitalize="none"
                      autoCorrect={false}
                      class={`${SHADCN_INPUT_CLASS} font-mono`}
                    />
                  </Field>
                  <View class="flex-row gap-3">
                    <Field class="flex-1 min-w-0">
                      <FieldLabel label="Project name (optional)" />
                      <Input
                        testID="add-project-clone-name"
                        accessibilityLabel="Cloned project name"
                        value={cloneName()}
                        onChange={({ value }) => {
                          cloneName.set(value);
                          cloneError.set(null);
                        }}
                        onSubmit={() => void submitClone()}
                        placeholder={inferredCloneName() || "Auto-inferred from URL"}
                      />
                    </Field>
                    <Field class="flex-1 min-w-0">
                      <FieldLabel label="Branch (optional)" />
                      <Input
                        testID="add-project-clone-branch"
                        accessibilityLabel="Git branch to clone"
                        value={cloneBranch()}
                        onChange={({ value }) => {
                          cloneBranch.set(value);
                          cloneError.set(null);
                        }}
                        onSubmit={() => void submitClone()}
                        placeholder="Default branch"
                      />
                    </Field>
                  </View>
                  <Field>
                    <FieldLabel label="Destination directory (optional)" />
                    <Input
                      testID="add-project-clone-destination"
                      accessibilityLabel="Clone destination directory"
                      value={cloneDestination()}
                      onChange={({ value }) => {
                        cloneDestination.set(value);
                        cloneError.set(null);
                      }}
                      onSubmit={() => void submitClone()}
                      placeholder="Defaults to server projects directory"
                      class="font-mono"
                    />
                    <FieldDescription label="Supports https://, http://, ssh://, file://, and git@host:owner/repo.git." />
                  </Field>
                </FieldGroup>

                <If when={sourceScripts().length > 0}>
                  <View
                    testID="add-project-clone-copy-scripts-row"
                    class="shrink-0 flex-row items-center gap-2 rounded-md border border-border bg-muted/20 px-2.5 py-2"
                  >
                    <Checkbox
                      checked={copyScriptsEnabled()}
                      disabled={cloneBusy()}
                      onCheckedChange={({ checked }) => copyScriptsEnabled.set(checked)}
                      accessibilityLabel={`Also copy project scripts (${sourceScripts().length})`}
                      testID="add-project-clone-copy-scripts"
                    />
                    <Text class="text-xs text-foreground">
                      {`Also copy project scripts (${sourceScripts().length})`}
                    </Text>
                  </View>
                </If>

                <If when={cloneError() !== null}>
                  <View testID="add-project-clone-error" class="shrink-0">
                    <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2.5">
                      <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                      <AlertDescription description={cloneError()} class="text-xs" />
                    </Alert>
                  </View>
                </If>
              </Scroll>

              <DialogFooter class="shrink-0">
                <UiButton
                  variant="secondary"
                  label="Cancel"
                  disabled={cloneBusy()}
                  onPress={requestClose}
                  testID="add-project-cancel"
                />
                <UiButton
                  variant="primary"
                  label={cloneBusy() ? "Cloning…" : "Clone & add project"}
                  disabled={
                    cloneBusy() ||
                    sourceLoadingKey() !== null ||
                    effectiveEnvId() === null ||
                    cloneUrl().trim() === ""
                  }
                  leading={cloneBusy() ? <Spinner class="size-4" /> : undefined}
                  onPress={() => void submitClone()}
                  testID="add-project-clone-submit"
                />
              </DialogFooter>
            </View>
          </If>

          <If when={mode() === "scratch"}>
            <View class="flex-1 min-h-0 flex-col gap-4">
              <Field class="shrink-0">
                <FieldLabel label="Scratch workspace name (optional)" />
                <RefInput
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
                  class={SHADCN_INPUT_CLASS}
                />
                <FieldDescription label={`Server folder: scratch/${scratchSlugPreview()}`} />
              </Field>

              <If when={existingScratchProject()}>
                {(existing) => (
                  <Alert
                    testID="add-project-scratch-reuse-hint"
                    class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 border-sky-500/30 bg-sky-500/10 py-2.5 text-sky-900 dark:text-sky-100"
                  >
                    <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription
                      description={`Reuses existing scratch project “${existing().title}” at ${existing().workspaceRoot}.`}
                      class="text-xs text-sky-800 dark:text-sky-200"
                    />
                  </Alert>
                )}
              </If>

              <If when={existingScratchProject() === null}>
                <Alert class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 bg-muted/40 py-2.5">
                  <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription
                    description="Creates a managed temporary folder on the selected server. Threads started in it keep their conversation and files together."
                    class="text-xs"
                  />
                </Alert>
              </If>

              <If when={scratchError() !== null}>
                <View testID="add-project-error" class="shrink-0 gap-2">
                  <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2.5">
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription description={scratchError()} class="text-xs" />
                  </Alert>
                  <View class="flex-row justify-end">
                    <UiButton
                      size="sm"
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

              <DialogFooter class="shrink-0">
                <UiButton
                  variant="secondary"
                  label="Cancel"
                  disabled={scratchBusy()}
                  onPress={requestClose}
                  testID="add-project-cancel"
                />
                <UiButton
                  variant="primary"
                  label={
                    scratchBusy()
                      ? "Opening…"
                      : existingScratchProject() !== null
                        ? "Open scratch project"
                        : "Create scratch project"
                  }
                  disabled={scratchBusy() || effectiveEnvId() === null}
                  leading={scratchBusy() ? <Spinner class="size-4" /> : undefined}
                  onPress={() => void createScratch(scratchName())}
                  testID="add-project-scratch-submit"
                />
              </DialogFooter>
            </View>
          </If>
        </View>
      </DialogContent>
    </Dialog>
  );
}
