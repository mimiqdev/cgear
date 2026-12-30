import type { EnvironmentId, ProjectId, ThreadId, TopicId } from "../contracts";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/navigationHistory.ts (back/forward navigation abstraction)
// - apps/web/src/reopenClosedView.ts (skip deleted targets while waiting on pending catalogs)
// - apps/web/src/lib/workspaceFocus.ts (area/control focus memory and recovery)
// - apps/web/src/components/RightPanelSheet.tsx (repeat Escape suppression)

export const MAX_NAVIGATION_HISTORY = 50;
export const MAX_NAVIGATION_FOCUS_MEMORY = 64;

export type NavigationDirection = "back" | "forward";

export type NavigationArea =
  | "composer"
  | "timeline"
  | "sidebar"
  | "inspector"
  | "header"
  | "empty";

export type WorkspacePage = "home" | "chat" | "needs-you" | "all-topics" | "pull-requests" | "issues";

export type TopicViewMode = "chat" | "overview";

export interface NeedsYouTopicFilter {
  environmentId: EnvironmentId;
  topicId: TopicId;
  title?: string;
}

/** Where the user is: main page, selection, Topic view, and page-local filters. */
export interface WorkspaceLocation {
  page: WorkspacePage;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
  topicView: TopicViewMode;
  /** Only set while `page` is "needs-you". */
  needsYouTopic: NeedsYouTopicFilter | null;
}

/**
 * A requested move. Omitted fields keep their current value, except that
 * changing the environment or thread resets the Topic view to Chat and leaving
 * Needs You drops its Topic filter.
 */
export interface WorkspaceLocationChange {
  page?: WorkspacePage;
  environmentId?: EnvironmentId;
  projectId?: ProjectId | null;
  threadId?: ThreadId | null;
  topicView?: TopicViewMode;
  needsYouTopic?: NeedsYouTopicFilter | null;
}

export interface WorkspaceViewState {
  page: WorkspacePage;
  topicView: TopicViewMode;
  needsYouTopic: NeedsYouTopicFilter | null;
}

/** The view a fresh selection opens in. */
export const DEFAULT_WORKSPACE_VIEW: WorkspaceViewState = {
  page: "chat",
  topicView: "chat",
  needsYouTopic: null,
};

export interface NavigationFocusHint {
  area: NavigationArea;
  testId?: string | null;
}

export interface NavigationHistoryState {
  readonly entries: readonly WorkspaceLocation[];
  readonly index: number;
}

export type WorkspaceLocationStatus =
  | "valid"
  | "missing-environment"
  | "missing-project"
  | "missing-thread"
  | "pending";

export interface EnvironmentNavigationSnapshot {
  readonly shellReady: boolean;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId }>;
  readonly threads: ReadonlyArray<{ readonly id: ThreadId; readonly projectId: ProjectId | null }>;
}

export interface NavigationResolution {
  readonly status: WorkspaceLocationStatus;
  readonly target: WorkspaceLocation;
}

export interface NavigationStep {
  readonly index: number;
  readonly entry: WorkspaceLocation;
  readonly skipped: number;
  readonly skippedTargets: readonly WorkspaceLocation[];
}

export interface NavigationEvent {
  readonly seq: number;
  readonly direction: NavigationDirection;
  readonly from: WorkspaceLocation | null;
  readonly to: WorkspaceLocation;
  readonly skipped: number;
  readonly skippedTargets: readonly WorkspaceLocation[];
}

export interface NavigationShortcutEvent {
  readonly key?: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
}

export interface NavigationShortcutContext {
  readonly dialogOpen: boolean;
  readonly overlayOpen: boolean;
  readonly citationEditorOpen?: boolean;
  readonly isEditable: boolean;
}

export interface FocusableHintElementLike {
  tagName?: string;
  parentElement?: FocusableHintElementLike | null;
  getAttribute?: (name: string) => string | null;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export function sameWorkspaceLocation(a: WorkspaceLocation, b: WorkspaceLocation): boolean {
  return workspaceLocationKey(a) === workspaceLocationKey(b);
}

export function workspaceLocationKey(location: WorkspaceLocation): string {
  return JSON.stringify([
    location.page,
    location.environmentId,
    location.projectId,
    location.threadId,
    location.topicView,
    location.needsYouTopic?.environmentId ?? null,
    location.needsYouTopic?.topicId ?? null,
  ]);
}

/** Applies a change to the page, Topic view, and Needs You filter. */
export function nextWorkspaceView(
  view: WorkspaceViewState,
  change: WorkspaceLocationChange,
  selectionChanged: boolean,
): WorkspaceViewState {
  const page = change.page ?? view.page;
  const topicView = change.topicView ?? (selectionChanged ? "chat" : view.topicView);
  const needsYouTopic =
    page !== "needs-you"
      ? null
      : change.needsYouTopic !== undefined
        ? change.needsYouTopic
        : view.page === "needs-you"
          ? view.needsYouTopic
          : null;
  return { page, topicView, needsYouTopic };
}

/**
 * Applies a change to the current location. Returns null when no environment is
 * known, because history only records locations inside an environment.
 */
export function applyWorkspaceLocationChange(
  current: WorkspaceLocation | null,
  view: WorkspaceViewState,
  change: WorkspaceLocationChange,
): WorkspaceLocation | null {
  const environmentId = change.environmentId ?? current?.environmentId;
  if (environmentId === undefined) return null;
  const environmentChanged = current === null || current.environmentId !== environmentId;
  const projectId =
    change.projectId !== undefined ? change.projectId : environmentChanged ? null : current.projectId;
  const threadId =
    change.threadId !== undefined ? change.threadId : environmentChanged ? null : current.threadId;
  const selectionChanged = environmentChanged || current.threadId !== threadId;
  return {
    ...nextWorkspaceView(view, change, selectionChanged),
    environmentId,
    projectId,
    threadId,
  };
}

export function isWorkspaceLocationNavigable(status: WorkspaceLocationStatus): boolean {
  return status === "valid" || status === "pending";
}

export function createNavigationHistoryState(
  initial?: WorkspaceLocation | null,
): NavigationHistoryState {
  if (initial === undefined || initial === null) {
    return { entries: [], index: -1 };
  }
  return { entries: [{ ...initial }], index: 0 };
}

export function resolveWorkspaceLocation(
  entry: WorkspaceLocation,
  snapshot: EnvironmentNavigationSnapshot | null,
): NavigationResolution {
  if (snapshot === null) {
    return { status: "missing-environment", target: entry };
  }
  if (!snapshot.shellReady) {
    return { status: "pending", target: entry };
  }
  // A main page other than Chat stays reachable when its background selection is gone.
  const pageOutlivesSelection = entry.page !== "chat";
  if (entry.threadId !== null) {
    const thread = snapshot.threads.find((candidate) => candidate.id === entry.threadId);
    if (thread === undefined) {
      if (pageOutlivesSelection) {
        return resolveWorkspaceLocation({ ...entry, threadId: null }, snapshot);
      }
      return { status: "missing-thread", target: entry };
    }
    if (entry.projectId !== thread.projectId) {
      // Keep navigating to a live thread even if it moved to a different project.
      return { status: "valid", target: { ...entry, projectId: thread.projectId } };
    }
    return { status: "valid", target: entry };
  }
  if (
    entry.projectId !== null &&
    !snapshot.projects.some((candidate) => candidate.id === entry.projectId)
  ) {
    if (pageOutlivesSelection) {
      return { status: "valid", target: { ...entry, projectId: null } };
    }
    return { status: "missing-project", target: entry };
  }
  return { status: "valid", target: entry };
}

export function pushNavigationEntry(
  state: NavigationHistoryState,
  entry: WorkspaceLocation,
  maxEntries: number = MAX_NAVIGATION_HISTORY,
): NavigationHistoryState {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_NAVIGATION_HISTORY;
  const current =
    state.index >= 0 && state.index < state.entries.length ? state.entries[state.index] : undefined;
  if (current !== undefined && sameWorkspaceLocation(current, entry)) {
    return state;
  }

  const base = state.index >= 0 ? state.entries.slice(0, state.index + 1) : [];
  base.push({ ...entry });
  const trimmed = base.length > limit ? base.slice(base.length - limit) : base;
  return { entries: trimmed, index: trimmed.length - 1 };
}

export function findNavigationStep(
  state: NavigationHistoryState,
  direction: NavigationDirection,
  resolveTarget: (entry: WorkspaceLocation) => NavigationResolution,
  currentTarget?: WorkspaceLocation | null,
): NavigationStep | null {
  const { entries, index } = state;
  if (entries.length === 0 || index < 0 || index >= entries.length) return null;

  const delta = direction === "back" ? -1 : 1;
  const skippedTargets: WorkspaceLocation[] = [];
  let cursor = index + delta;

  while (cursor >= 0 && cursor < entries.length) {
    const candidate = entries[cursor]!;
    const resolved = resolveTarget(candidate);
    if (!isWorkspaceLocationNavigable(resolved.status)) {
      skippedTargets.push(candidate);
      cursor += delta;
      continue;
    }
    // After skipping deleted entries, avoid a no-op step onto the target already displayed.
    if (
      skippedTargets.length > 0 &&
      currentTarget !== undefined &&
      currentTarget !== null &&
      sameWorkspaceLocation(currentTarget, resolved.target)
    ) {
      skippedTargets.push(candidate);
      cursor += delta;
      continue;
    }
    return {
      index: cursor,
      entry: resolved.target,
      skipped: skippedTargets.length,
      skippedTargets,
    };
  }

  return null;
}

export function pruneNavigationForEnvironment(
  state: NavigationHistoryState,
  environmentId: EnvironmentId,
): NavigationHistoryState {
  if (state.entries.length === 0) return state;
  let removedBeforeOrAt = 0;
  const filtered: WorkspaceLocation[] = [];
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i]!;
    if (entry.environmentId === environmentId) {
      if (i <= state.index) removedBeforeOrAt += 1;
      continue;
    }
    filtered.push(entry);
  }
  if (filtered.length === state.entries.length) return state;
  const nextIndex =
    filtered.length === 0
      ? -1
      : Math.max(0, Math.min(filtered.length - 1, state.index - removedBeforeOrAt));
  return { entries: filtered, index: nextIndex };
}

export function pruneDeletedNavigationEntries(
  state: NavigationHistoryState,
  resolveTarget: (entry: WorkspaceLocation) => NavigationResolution,
): { state: NavigationHistoryState; removedCount: number } {
  if (state.entries.length === 0) {
    return { state, removedCount: 0 };
  }
  let removedBeforeOrAt = 0;
  const filtered: WorkspaceLocation[] = [];
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i]!;
    const resolved = resolveTarget(entry);
    if (!isWorkspaceLocationNavigable(resolved.status)) {
      if (i <= state.index) removedBeforeOrAt += 1;
      continue;
    }
    filtered.push(resolved.target);
  }
  const removedCount = state.entries.length - filtered.length;
  if (removedCount === 0) return { state, removedCount: 0 };
  const nextIndex =
    filtered.length === 0
      ? -1
      : Math.max(0, Math.min(filtered.length - 1, state.index - removedBeforeOrAt));
  return { state: { entries: filtered, index: nextIndex }, removedCount };
}

export function resolveNavigationShortcutAction(
  event: NavigationShortcutEvent,
  context: NavigationShortcutContext,
): NavigationDirection | null {
  if (event.defaultPrevented) return null;
  if (context.dialogOpen || context.overlayOpen || context.citationEditorOpen) return null;
  if (event.shiftKey) return null;

  const key = event.key ?? "";
  const mod = Boolean(event.metaKey || event.ctrlKey);
  if (mod && !event.altKey) {
    if (key === "[") return "back";
    if (key === "]") return "forward";
    return null;
  }
  if (event.altKey && !mod && !context.isEditable) {
    if (key === "ArrowLeft" || key === "Left") return "back";
    if (key === "ArrowRight" || key === "Right") return "forward";
  }
  return null;
}

export function isEditableElementLike(element: FocusableHintElementLike | null | undefined): boolean {
  if (element === null || element === undefined) return false;
  if (element.isContentEditable === true) return true;
  const tag = (element.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (typeof element.closest === "function") {
    try {
      if (element.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
        return true;
      }
    } catch {
      // Ignore selector errors on non-standard hosts.
    }
  }
  return false;
}

export function detectNavigationFocusHint(
  element: FocusableHintElementLike | null | undefined,
): NavigationFocusHint | null {
  if (element === null || element === undefined) return null;
  let testId: string | null = null;
  let area: NavigationArea | null = null;
  let current: FocusableHintElementLike | null | undefined = element;
  let depth = 0;

  while (current !== null && current !== undefined && depth < 32) {
    const id = typeof current.getAttribute === "function" ? current.getAttribute("data-testid") : null;
    if (id !== null && id !== "") {
      if (testId === null) testId = id;
      if (area === null) {
        if (id.startsWith("composer") || id === "chat-composer") {
          area = "composer";
        } else if (id === "workspace-inspector-panel" || id === "inspector-overlay-drawer" || id.startsWith("inspector-")) {
          area = "inspector";
        } else if (id === "workspace-sidebar-panel" || id === "mobile-sidebar-drawer" || id.startsWith("sidebar-")) {
          area = "sidebar";
        } else if (id === "toggle-inspector" || id.startsWith("chat-header")) {
          area = "header";
        } else if (id.startsWith("timeline")) {
          area = "timeline";
        } else if (id === "empty-pair-server") {
          area = "empty";
        }
      }
    }
    if (area !== null && testId !== null) break;
    current = current.parentElement;
    depth += 1;
  }

  if (area === null) {
    if (isEditableElementLike(element)) {
      return { area: "composer", testId };
    }
    return null;
  }
  return { area, testId };
}

export function createNavigationFocusMemory(maxEntries: number = MAX_NAVIGATION_FOCUS_MEMORY) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_NAVIGATION_FOCUS_MEMORY;
  const memory = new Map<string, NavigationFocusHint>();
  const envByKey = new Map<string, EnvironmentId>();

  const remember = (target: WorkspaceLocation, hint: NavigationFocusHint): void => {
    const key = workspaceLocationKey(target);
    memory.delete(key);
    memory.set(key, { area: hint.area, testId: hint.testId ?? null });
    envByKey.delete(key);
    envByKey.set(key, target.environmentId);
    while (memory.size > limit) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      memory.delete(oldest);
      envByKey.delete(oldest);
    }
  };

  const get = (target: WorkspaceLocation): NavigationFocusHint | null => {
    const key = workspaceLocationKey(target);
    const hint = memory.get(key);
    if (hint === undefined) return null;
    return { area: hint.area, testId: hint.testId ?? null };
  };

  const deleteEnvironment = (environmentId: EnvironmentId): void => {
    for (const [key, envId] of envByKey.entries()) {
      if (envId === environmentId) {
        envByKey.delete(key);
        memory.delete(key);
      }
    }
  };

  const clear = (): void => {
    memory.clear();
    envByKey.clear();
  };

  return { remember, get, deleteEnvironment, clear };
}

export function formatSkippedNavigationMessage(skipped: number): string | null {
  if (!Number.isInteger(skipped) || skipped <= 0) return null;
  return skipped === 1
    ? "Skipped 1 deleted destination."
    : `Skipped ${skipped} deleted destinations.`;
}
