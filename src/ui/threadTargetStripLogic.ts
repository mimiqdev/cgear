import type {
  AuthScope,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
} from "../contracts";
import type { ConnectionState, SavedEnvironment } from "../runtime";

export interface TargetServerEntry {
  readonly environmentId: EnvironmentId;
  readonly saved: Pick<SavedEnvironment, "environmentId" | "displayName" | "host" | "port">;
  readonly store: {
    readonly connectionState: () => ConnectionState;
    readonly sessionScopes: () => readonly AuthScope[];
  };
}

export interface TargetServerOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface ThreadTargetMutabilityInput {
  readonly thread: Pick<
    ThreadShell,
    | "id"
    | "itemCount"
    | "activeRunId"
    | "latestRunId"
    | "activeProviderThreadId"
    | "sideChat"
    | "linkOrigin"
  > | null;
  readonly detail: {
    readonly thread: { readonly id: string };
    readonly runs: readonly unknown[];
    readonly items: readonly unknown[];
  } | null;
  readonly activeThreadId: ThreadId | null;
  readonly isTopicLead: boolean;
  readonly isTopicWorker: boolean;
  readonly hasChildThreads: boolean;
  readonly isSideChat?: boolean;
  readonly readOnly?: boolean;
  readonly busy?: boolean;
}

export function hasChildThreadsFor(
  threads: readonly Pick<ThreadShell, "id" | "lineage">[],
  threadId: ThreadId,
): boolean {
  return threads.some(
    (thread) => thread.id !== threadId && thread.lineage.parentThreadId === threadId,
  );
}

export interface ContextStripVisibilityInput {
  readonly hasActiveThread: boolean;
  readonly effectiveProjectId: ProjectId | null;
  readonly isTopicLead: boolean;
  readonly isTopicWorker: boolean;
  readonly isSideChat: boolean;
  readonly totalServerCount: number;
  readonly availableServerCount: number;
  readonly isTargetMutable: boolean;
  readonly canRetargetServer: boolean;
  readonly canRetargetProject: boolean;
  readonly hasServerLabel: boolean;
}

export interface ContextStripVisibility {
  readonly showServerPicker: boolean;
  readonly showServerIndicator: boolean;
  readonly showProjectPicker: boolean;
  readonly showProjectIndicator: boolean;
  readonly showGitControls: boolean;
  readonly showStrip: boolean;
}

export function isSessionOperable(scopes: readonly AuthScope[]): boolean {
  return scopes.length === 0 || scopes.includes("orchestration:operate");
}

export function formatTargetServerLabel(
  saved: Pick<SavedEnvironment, "displayName" | "host" | "port">,
  allSaved?: readonly Pick<SavedEnvironment, "displayName" | "host" | "port">[],
): string {
  const display = saved.displayName.trim();
  const base = display !== "" ? display : `${saved.host}:${saved.port}`;
  if (
    allSaved !== undefined &&
    display !== "" &&
    allSaved.filter((other) => other.displayName.trim() === display).length > 1
  ) {
    return `${base} (${saved.host}:${saved.port})`;
  }
  return base;
}

/**
 * Mirrors upstream T3 `isThreadEnvironmentLocked` (`ChatView.tsx:1600-1615`):
 * a thread's server/project target can only be changed while it is a local,
 * non-Topic, non-Side-Chat empty thread whose detail has finished loading with
 * zero turns/items and zero runs.
 */
export function isThreadTargetMutable(input: ThreadTargetMutabilityInput): boolean {
  const { thread, detail, activeThreadId } = input;
  if (thread === null || activeThreadId === null || thread.id !== activeThreadId) {
    return false;
  }
  if (input.isTopicLead || input.isTopicWorker) return false;
  if (input.hasChildThreads) return false;
  if (input.isSideChat === true || thread.sideChat === true) return false;
  if (input.readOnly === true || thread.linkOrigin?.fenced === true) return false;
  if (input.busy === true) return false;
  if (thread.activeRunId != null || thread.latestRunId != null) return false;
  if (thread.activeProviderThreadId != null) return false;
  if ((thread.itemCount ?? 0) > 0) return false;
  if (detail === null || detail.thread.id !== activeThreadId) return false;
  if (detail.runs.length > 0 || detail.items.length > 0) return false;
  return true;
}

export function resolveAvailableTargetServers(
  entries: readonly TargetServerEntry[],
): TargetServerOption[] {
  const allSaved = entries.map((entry) => entry.saved);
  const options: TargetServerOption[] = [];
  for (const entry of entries) {
    if (entry.store.connectionState() !== "connected") continue;
    if (!isSessionOperable(entry.store.sessionScopes())) continue;
    options.push({
      environmentId: entry.environmentId,
      label: formatTargetServerLabel(entry.saved, allSaved),
    });
  }
  return options;
}

export function resolveAvailableTargetProjects(
  store: { readonly projects: () => readonly ProjectShell[] } | null | undefined,
): ProjectShell[] {
  if (store == null) return [];
  return [...store.projects()];
}

export function resolveContextStripVisibility(
  input: ContextStripVisibilityInput,
): ContextStripVisibility {
  const isSpecialThread = input.isTopicLead || input.isTopicWorker || input.isSideChat;
  const hasMultipleServers = input.totalServerCount > 1;
  const showServerPicker =
    input.hasActiveThread &&
    !isSpecialThread &&
    input.isTargetMutable &&
    input.canRetargetServer &&
    hasMultipleServers &&
    input.availableServerCount > 1;
  const showServerIndicator =
    input.hasActiveThread &&
    !showServerPicker &&
    hasMultipleServers &&
    input.hasServerLabel;
  const showProjectPicker =
    input.hasActiveThread &&
    !isSpecialThread &&
    input.isTargetMutable &&
    input.canRetargetProject;
  const showProjectIndicator =
    input.hasActiveThread &&
    !isSpecialThread &&
    !showProjectPicker &&
    input.effectiveProjectId === null;
  const showGitControls =
    input.hasActiveThread && input.effectiveProjectId !== null;
  const showStrip =
    showServerPicker ||
    showServerIndicator ||
    showProjectPicker ||
    showProjectIndicator ||
    showGitControls;

  return {
    showServerPicker,
    showServerIndicator,
    showProjectPicker,
    showProjectIndicator,
    showGitControls,
    showStrip,
  };
}

export function resolveRetargetModelSelection(input: {
  readonly sameServer: boolean;
  readonly currentModelSelection: ModelSelection | null | undefined;
  readonly preferredTargetModel: ModelSelection | null;
  readonly fallbackTargetModel: ModelSelection;
}): ModelSelection {
  if (input.sameServer && input.currentModelSelection != null) {
    return input.currentModelSelection;
  }
  return input.preferredTargetModel ?? input.fallbackTargetModel;
}
