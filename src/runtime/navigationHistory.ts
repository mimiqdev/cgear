import type { EnvironmentId, ProjectId, ThreadId } from "../contracts";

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

export interface NavigationTarget {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
}

export interface NavigationFocusHint {
  area: NavigationArea;
  testId?: string | null;
}

export interface NavigationHistoryState {
  readonly entries: readonly NavigationTarget[];
  readonly index: number;
}

export type NavigationTargetStatus =
  | "valid"
  | "missing-environment"
  | "missing-project"
  | "missing-thread"
  | "pending";

export interface EnvironmentNavigationSnapshot {
  readonly shellReady: boolean;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId }>;
  readonly threads: ReadonlyArray<{ readonly id: ThreadId; readonly projectId: ProjectId }>;
}

export interface NavigationResolution {
  readonly status: NavigationTargetStatus;
  readonly target: NavigationTarget;
}

export interface NavigationStep {
  readonly index: number;
  readonly entry: NavigationTarget;
  readonly skipped: number;
  readonly skippedTargets: readonly NavigationTarget[];
}

export interface NavigationEvent {
  readonly seq: number;
  readonly direction: NavigationDirection;
  readonly from: NavigationTarget | null;
  readonly to: NavigationTarget;
  readonly skipped: number;
  readonly skippedTargets: readonly NavigationTarget[];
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

export function sameNavigationTarget(a: NavigationTarget, b: NavigationTarget): boolean {
  return (
    a.environmentId === b.environmentId &&
    a.projectId === b.projectId &&
    a.threadId === b.threadId
  );
}

export function navigationTargetKey(target: NavigationTarget): string {
  return JSON.stringify([target.environmentId, target.projectId, target.threadId]);
}

export function isNavigationTargetNavigable(status: NavigationTargetStatus): boolean {
  return status === "valid" || status === "pending";
}

export function createNavigationHistoryState(
  initial?: NavigationTarget | null,
): NavigationHistoryState {
  if (initial === undefined || initial === null) {
    return { entries: [], index: -1 };
  }
  return { entries: [{ ...initial }], index: 0 };
}

export function resolveNavigationTarget(
  entry: NavigationTarget,
  snapshot: EnvironmentNavigationSnapshot | null,
): NavigationResolution {
  if (snapshot === null) {
    return { status: "missing-environment", target: entry };
  }
  if (!snapshot.shellReady) {
    return { status: "pending", target: entry };
  }
  if (entry.threadId !== null) {
    const thread = snapshot.threads.find((candidate) => candidate.id === entry.threadId);
    if (thread === undefined) {
      return { status: "missing-thread", target: entry };
    }
    if (entry.projectId !== thread.projectId) {
      // Keep navigating to a live thread even if it moved to a different project.
      return {
        status: "valid",
        target: {
          environmentId: entry.environmentId,
          projectId: thread.projectId,
          threadId: entry.threadId,
        },
      };
    }
    return { status: "valid", target: entry };
  }
  if (
    entry.projectId !== null &&
    !snapshot.projects.some((candidate) => candidate.id === entry.projectId)
  ) {
    return { status: "missing-project", target: entry };
  }
  return { status: "valid", target: entry };
}

export function pushNavigationEntry(
  state: NavigationHistoryState,
  entry: NavigationTarget,
  maxEntries: number = MAX_NAVIGATION_HISTORY,
): NavigationHistoryState {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_NAVIGATION_HISTORY;
  const current =
    state.index >= 0 && state.index < state.entries.length ? state.entries[state.index] : undefined;
  if (current !== undefined && sameNavigationTarget(current, entry)) {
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
  resolveTarget: (entry: NavigationTarget) => NavigationResolution,
  currentTarget?: NavigationTarget | null,
): NavigationStep | null {
  const { entries, index } = state;
  if (entries.length === 0 || index < 0 || index >= entries.length) return null;

  const delta = direction === "back" ? -1 : 1;
  const skippedTargets: NavigationTarget[] = [];
  let cursor = index + delta;

  while (cursor >= 0 && cursor < entries.length) {
    const candidate = entries[cursor]!;
    const resolved = resolveTarget(candidate);
    if (!isNavigationTargetNavigable(resolved.status)) {
      skippedTargets.push(candidate);
      cursor += delta;
      continue;
    }
    // After skipping deleted entries, avoid a no-op step onto the target already displayed.
    if (
      skippedTargets.length > 0 &&
      currentTarget !== undefined &&
      currentTarget !== null &&
      sameNavigationTarget(currentTarget, resolved.target)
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
  const filtered: NavigationTarget[] = [];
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
  resolveTarget: (entry: NavigationTarget) => NavigationResolution,
): { state: NavigationHistoryState; removedCount: number } {
  if (state.entries.length === 0) {
    return { state, removedCount: 0 };
  }
  let removedBeforeOrAt = 0;
  const filtered: NavigationTarget[] = [];
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i]!;
    const resolved = resolveTarget(entry);
    if (!isNavigationTargetNavigable(resolved.status)) {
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

  const remember = (target: NavigationTarget, hint: NavigationFocusHint): void => {
    const key = navigationTargetKey(target);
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

  const get = (target: NavigationTarget): NavigationFocusHint | null => {
    const key = navigationTargetKey(target);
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

function isValidTargetRecord(raw: unknown): raw is NavigationTarget {
  if (typeof raw !== "object" || raw === null) return false;
  const candidate = raw as {
    environmentId?: unknown;
    projectId?: unknown;
    threadId?: unknown;
  };
  if (typeof candidate.environmentId !== "string" || candidate.environmentId === "") return false;
  if (
    candidate.projectId !== null &&
    (typeof candidate.projectId !== "string" || candidate.projectId === "")
  ) {
    return false;
  }
  if (
    candidate.threadId !== null &&
    (typeof candidate.threadId !== "string" || candidate.threadId === "")
  ) {
    return false;
  }
  return true;
}

export function serializeNavigationHistory(state: NavigationHistoryState): string {
  return JSON.stringify({
    entries: state.entries.map((entry) => ({
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      threadId: entry.threadId,
    })),
    index: state.index,
  });
}

export function parseNavigationHistory(
  raw: string | null | undefined,
  maxEntries: number = MAX_NAVIGATION_HISTORY,
): NavigationHistoryState {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { entries: [], index: -1 };
  }
  try {
    const parsed = JSON.parse(raw) as { entries?: unknown; index?: unknown };
    if (!Array.isArray(parsed.entries)) return { entries: [], index: -1 };
    const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_NAVIGATION_HISTORY;
    const valid: NavigationTarget[] = [];
    let rawIndex = typeof parsed.index === "number" && Number.isInteger(parsed.index)
      ? parsed.index
      : -1;
    let droppedBeforeOrAt = 0;

    for (let i = 0; i < parsed.entries.length; i += 1) {
      const item = parsed.entries[i];
      if (!isValidTargetRecord(item)) {
        if (i <= rawIndex) droppedBeforeOrAt += 1;
        continue;
      }
      valid.push({
        environmentId: item.environmentId,
        projectId: item.projectId,
        threadId: item.threadId,
      });
    }

    if (valid.length === 0) return { entries: [], index: -1 };
    let adjustedIndex = rawIndex >= 0 ? rawIndex - droppedBeforeOrAt : valid.length - 1;
    adjustedIndex = Math.max(0, Math.min(valid.length - 1, adjustedIndex));

    if (valid.length > limit) {
      const trimCount = valid.length - limit;
      const trimmed = valid.slice(trimCount);
      return {
        entries: trimmed,
        index: Math.max(0, Math.min(trimmed.length - 1, adjustedIndex - trimCount)),
      };
    }
    return { entries: valid, index: adjustedIndex };
  } catch {
    return { entries: [], index: -1 };
  }
}

export function formatSkippedNavigationMessage(skipped: number): string | null {
  if (!Number.isInteger(skipped) || skipped <= 0) return null;
  return skipped === 1
    ? "Skipped 1 deleted destination."
    : `Skipped ${skipped} deleted destinations.`;
}
