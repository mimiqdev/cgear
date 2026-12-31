import type {
  DelegatedTaskId,
  DelegatedTaskRecord,
  DelegatedTaskWorkState,
  DelegatedWakePolicy,
  EnvironmentId,
  ModelSelection,
  ProviderInstanceDescriptor,
  ProviderModelInfo,
  RunId,
  RunRecord,
  RunStatus,
  ThreadId,
  ThreadShell,
} from "../contracts";
import type { EnvironmentStore } from "../runtime";
import {
  compareDescTimestamps,
  findModelInfoForSelection,
  isQuestionRequest,
  parseSortableTimestamp,
  runtimeModeLabel,
  thinkingLabel,
  type Tone,
} from "./logic";
import {
  PRIMARY_EFFORT_OPTION_IDS,
  resolveModelOptionsState,
} from "./modelPickerOptions";
import { delegatedPresetLabel } from "./workerPresetsLogic";

export type SubagentDisplayStatus =
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "idle";

export type SubagentAttentionKind = "approval" | "question" | null;

export type SubagentStopTarget =
  | {
      readonly kind: "delegatedTask";
      readonly parentThreadId: ThreadId;
      readonly taskId: DelegatedTaskId;
      readonly childThreadId: ThreadId;
      readonly runId: RunId | null;
    }
  | {
      readonly kind: "run";
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
    };

export interface SubagentModelMeta {
  readonly instanceId: string;
  readonly providerDriver: string | null;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  readonly providerLabel: string | null;
}

export interface SubagentListEntry {
  readonly id: ThreadId;
  readonly title: string;
  readonly role?: string;
  readonly model?: string;
  readonly modelLabel?: string;
  readonly effortLabel?: string | null;
  readonly providerLabel?: string | null;
  readonly providerInstanceId?: string;
  readonly providerDriver?: string | null;
  /** Worker preset and runtime mode the delegation ran with, e.g. "Linux tester r3 · Auto". */
  readonly presetLabel?: string;
  readonly summary?: string;
  readonly status: SubagentDisplayStatus;
  readonly progressLabel: string;
  readonly attentionKind: SubagentAttentionKind;
  readonly workState?: DelegatedTaskWorkState;
  readonly taskStatus?: RunStatus;
  readonly threadStatus?: ThreadShell["status"];
  readonly wakePolicy?: DelegatedWakePolicy;
  readonly completionDelivery?: DelegatedTaskRecord["completionDelivery"];
  readonly observedByParentRunId?: RunId;
  readonly notificationDisposedAt?: string | null;
  readonly parentThreadId?: ThreadId;
  readonly depth: number;
  readonly childCount: number;
  readonly branch?: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly activeRunId: RunId | null;
  readonly taskId?: DelegatedTaskId;
  readonly stopTarget: SubagentStopTarget | null;
  readonly hasPendingApproval: boolean;
  readonly hasPendingQuestion: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubagentSummary {
  readonly entries: SubagentListEntry[];
  readonly runningCount: number;
  readonly totalCount: number;
  readonly waitingApprovalCount: number;
  readonly waitingQuestionCount: number;
  readonly resultReadyCount: number;
  readonly failedCount: number;
  readonly cancelledCount: number;
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export function isTerminalWorkState(state: DelegatedTaskWorkState): boolean {
  return (
    state === "result_available" ||
    state === "completed" ||
    state === "failed" ||
    state === "cancelled"
  );
}

export function isSubagentStatusActive(status: SubagentDisplayStatus): boolean {
  return status === "running" || status === "waiting_approval";
}

export function resolveSubagentAttentionKind(
  hasPendingApproval: boolean,
  hasPendingQuestion: boolean,
  threadStatus?: ThreadShell["status"],
): SubagentAttentionKind {
  if (hasPendingApproval || threadStatus === "waiting_approval") {
    return "approval";
  }
  if (hasPendingQuestion) {
    return "question";
  }
  return null;
}

export function resolveSubagentDisplayStatus(
  thread: ThreadShell | undefined,
  task: DelegatedTaskRecord | undefined,
  hasPendingApproval: boolean,
  hasPendingQuestion: boolean,
): SubagentDisplayStatus {
  if (
    hasPendingApproval ||
    hasPendingQuestion ||
    thread?.status === "waiting_approval"
  ) {
    return "waiting_approval";
  }
  if (
    thread?.status === "running" ||
    task?.workState === "working" ||
    task?.workState === "waiting_for_children" ||
    task?.status === "running" ||
    task?.status === "queued"
  ) {
    return "running";
  }
  if (
    thread?.status === "error" ||
    task?.workState === "failed" ||
    task?.status === "failed"
  ) {
    return "failed";
  }
  if (
    thread?.status === "interrupted" ||
    task?.workState === "cancelled" ||
    task?.status === "cancelled" ||
    task?.status === "interrupted"
  ) {
    return "cancelled";
  }
  if (
    task?.workState === "completed" ||
    task?.workState === "result_available" ||
    task?.status === "completed"
  ) {
    return "completed";
  }
  return "idle";
}

export function resolveSubagentProgressLabel(input: {
  readonly status: SubagentDisplayStatus;
  readonly attentionKind: SubagentAttentionKind;
  readonly workState?: DelegatedTaskWorkState;
  readonly taskStatus?: RunStatus;
  readonly threadStatus?: ThreadShell["status"];
  readonly compact?: boolean;
}): string {
  const compact = input.compact === true;
  if (input.attentionKind === "approval") {
    return compact ? "Approval" : "Needs approval";
  }
  if (input.attentionKind === "question") {
    return compact ? "Input" : "Needs input";
  }
  if (input.status === "waiting_approval") {
    return compact ? "Waiting" : "Waiting approval";
  }
  if (input.status === "running") {
    if (input.workState === "waiting_for_children") {
      return compact ? "Waiting" : "Waiting on children";
    }
    if (input.taskStatus === "queued" && input.threadStatus !== "running") {
      return "Queued";
    }
    return "Running";
  }
  if (input.status === "failed") {
    return "Failed";
  }
  if (input.status === "cancelled") {
    if (
      input.taskStatus === "interrupted" ||
      (input.workState !== "cancelled" && input.threadStatus === "interrupted")
    ) {
      return "Interrupted";
    }
    return "Cancelled";
  }
  if (input.status === "completed") {
    if (input.workState === "result_available") {
      return compact ? "Ready" : "Result ready";
    }
    return compact ? "Done" : "Completed";
  }
  return "Idle";
}

export function subagentStatusPillMeta(
  status: SubagentDisplayStatus,
  options?: {
    readonly attentionKind?: SubagentAttentionKind;
    readonly workState?: DelegatedTaskWorkState;
    readonly taskStatus?: RunStatus;
    readonly threadStatus?: ThreadShell["status"];
    readonly compact?: boolean;
  },
): { label: string; tone: Tone } {
  const label = resolveSubagentProgressLabel({
    status,
    attentionKind: options?.attentionKind ?? null,
    workState: options?.workState,
    taskStatus: options?.taskStatus,
    threadStatus: options?.threadStatus,
    compact: options?.compact,
  });
  switch (status) {
    case "running":
      return { label, tone: "info" };
    case "waiting_approval":
      return { label, tone: "warning" };
    case "completed":
      return { label, tone: "success" };
    case "failed":
      return { label, tone: "danger" };
    case "cancelled":
    case "idle":
      return { label, tone: "neutral" };
  }
}

export function wakePolicyLabel(policy: DelegatedWakePolicy | undefined): string | null {
  switch (policy) {
    case "settled_only":
      return "On settle";
    case "silent":
      return "Silent";
    default:
      return null;
  }
}

export function deliveryNoteForTask(task: {
  readonly workState?: DelegatedTaskWorkState;
  readonly completionDelivery?: DelegatedTaskRecord["completionDelivery"];
  readonly observedByParentRunId?: RunId;
  readonly notificationDisposedAt?: string | null;
}): string | null {
  switch (task.completionDelivery?.state) {
    case "pending": return "Unobserved";
    case "claimed": return "Awaiting delivery";
    case "delivered": return "Delivered";
    case "acknowledged": return "Acknowledged";
    case "disposed": return "Dismissed";
  }
  if (task.notificationDisposedAt) {
    return task.observedByParentRunId ? "Observed · dismissed" : "Dismissed";
  }
  if (task.observedByParentRunId && task.workState === "completed") {
    return "Delivered";
  }
  return null;
}

/**
 * Matches `crates/cgear-core/src/orchestrator.rs`:
 * - Prefer `delegatedTaskCancel` when the delegated task is still non-terminal
 *   and the child thread has not moved on to a different active run.
 * - Fall back to `runInterrupt` for bare subagent threads, terminal tasks with
 *   a new live run, or follow-up runs started directly on the child thread.
 */
export function resolveSubagentStopTarget(input: {
  readonly task: DelegatedTaskRecord | undefined;
  readonly childThread: ThreadShell | undefined;
  readonly active: boolean;
}): SubagentStopTarget | null {
  const { task, childThread, active } = input;
  const childActiveRunId = childThread?.activeRunId ?? null;

  if (
    task !== undefined &&
    !isTerminalRunStatus(task.status) &&
    !isTerminalWorkState(task.workState)
  ) {
    const movedToFollowUpRun =
      childActiveRunId !== null &&
      task.childRunId !== null &&
      childActiveRunId !== task.childRunId;
    if (!movedToFollowUpRun) {
      return {
        kind: "delegatedTask",
        parentThreadId: task.parentThreadId,
        taskId: task.taskId,
        childThreadId: task.childThreadId,
        runId: task.childRunId ?? childActiveRunId,
      };
    }
  }

  if (
    active &&
    childThread !== undefined &&
    (childActiveRunId !== null ||
      childThread.status === "running" ||
      childThread.status === "waiting_approval")
  ) {
    return {
      kind: "run",
      threadId: childThread.id,
      runId: childActiveRunId,
    };
  }

  return null;
}

export function resolveSubagentModelMeta(
  store: EnvironmentStore | null,
  selection: ModelSelection | null | undefined,
): SubagentModelMeta | null {
  if (selection === null || selection === undefined) return null;

  const providers = store?.providers() ?? [];
  const provider: ProviderInstanceDescriptor | null =
    providers.find((entry) => entry.instanceId === selection.instanceId) ?? null;
  const modelInfo: ProviderModelInfo | null = findModelInfoForSelection(
    store,
    selection,
  );

  const rawModel = selection.model.trim();
  const modelLabel =
    modelInfo?.label ??
    (rawModel === "" || rawModel === "default" || rawModel === "antigravity-default"
      ? `${provider?.displayName ?? selection.instanceId} default`
      : rawModel);

  const resolved = resolveModelOptionsState({
    environmentId: null,
    selection,
    activeModelInfo: modelInfo,
    activeProvider: provider,
  });

  let effortLabel = resolved.effortSuffix;
  if (effortLabel === null && modelInfo === null) {
    const explicitEffort = selection.options?.find(
      (entry) =>
        PRIMARY_EFFORT_OPTION_IDS.has(entry.id) &&
        typeof entry.value === "string" &&
        entry.value.trim() !== "",
    );
    if (explicitEffort !== undefined && typeof explicitEffort.value === "string") {
      effortLabel = thinkingLabel(explicitEffort.value.trim());
    }
  }

  const providerLabel =
    providers.length > 1 || provider?.displayName !== undefined
      ? (provider?.displayName ?? selection.instanceId)
      : null;

  return {
    instanceId: selection.instanceId,
    providerDriver: provider?.driver ?? null,
    modelLabel,
    effortLabel,
    providerLabel,
  };
}

export function formatSubagentElapsed(
  startedAt: string | null | undefined,
  completedAt: string | null | undefined,
  nowMs: number,
  active: boolean,
): string | null {
  if (!startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const endMs = active
    ? nowMs
    : completedAt
      ? Date.parse(completedAt)
      : Number.NaN;
  if (!Number.isFinite(endMs)) return null;
  const elapsedMs = Math.max(0, endMs - startMs);
  const totalSeconds = Math.floor(elapsedMs / 1000);
  if (totalSeconds < 1) return "<1s";
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0 ? `${hours}h` : `${hours}h ${remMinutes}m`;
}

function resolveRunTiming(
  runs: readonly RunRecord[] | undefined,
  task: DelegatedTaskRecord | undefined,
  thread: ThreadShell | undefined,
): { startedAt: string | null; completedAt: string | null } {
  const targetRunId = thread?.activeRunId ?? task?.childRunId ?? thread?.latestRunId ?? null;
  const matchedRun =
    targetRunId !== null && runs !== undefined
      ? runs.find((run) => run.id === targetRunId)
      : undefined;
  const startedAt =
    matchedRun?.startedAt ??
    matchedRun?.requestedAt ??
    task?.createdAt ??
    null;
  const completedAt = matchedRun?.completedAt ?? task?.completedAt ?? null;
  return { startedAt, completedAt };
}

function isNewerTask(candidate: DelegatedTaskRecord, existing: DelegatedTaskRecord): boolean {
  if (candidate.updatedAt !== existing.updatedAt) {
    return candidate.updatedAt > existing.updatedAt;
  }
  if (candidate.createdAt !== existing.createdAt) {
    return candidate.createdAt > existing.createdAt;
  }
  return candidate.taskId > existing.taskId;
}

function latestTasksByChildId(
  tasks: readonly DelegatedTaskRecord[],
): Map<ThreadId, DelegatedTaskRecord> {
  const map = new Map<ThreadId, DelegatedTaskRecord>();
  for (const task of tasks) {
    const existing = map.get(task.childThreadId);
    if (existing === undefined || isNewerTask(task, existing)) {
      map.set(task.childThreadId, task);
    }
  }
  return map;
}

function compareEntries(a: SubagentListEntry, b: SubagentListEntry): number {
  const aActive = isSubagentStatusActive(a.status);
  const bActive = isSubagentStatusActive(b.status);
  if (aActive !== bActive) return aActive ? -1 : 1;
  if (!aActive && !bActive) {
    const doneCmp = compareDescTimestamps(
      parseSortableTimestamp(a.completedAt) ?? parseSortableTimestamp(a.createdAt),
      parseSortableTimestamp(b.completedAt) ?? parseSortableTimestamp(b.createdAt),
    );
    if (doneCmp !== 0) return doneCmp;
  }
  const createdCmp = compareDescTimestamps(
    parseSortableTimestamp(a.createdAt),
    parseSortableTimestamp(b.createdAt),
  );
  if (createdCmp !== 0) return createdCmp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Collects delegated tasks and subagent lineage descendants for `parentThreadId`.
 * Walks real `lineage.parentThreadId` edges cycle-safely; never fabricates workflow phases.
 */
export function summarizeSubagents(
  store: EnvironmentStore | null,
  parentThreadId: ThreadId | null,
): SubagentSummary {
  if (store === null || parentThreadId === null) {
    return {
      entries: [],
      runningCount: 0,
      totalCount: 0,
      waitingApprovalCount: 0,
      waitingQuestionCount: 0,
      resultReadyCount: 0,
      failedCount: 0,
      cancelledCount: 0,
    };
  }

  const threads = store.threads();
  const threadsById = new Map<ThreadId, ThreadShell>();
  for (const thread of threads) {
    threadsById.set(thread.id, thread);
  }
  const rootParentBranch = threadsById.get(parentThreadId)?.workspace?.branch ?? null;

  const visited = new Set<ThreadId>([parentThreadId]);

  const buildSubtree = (
    ownerId: ThreadId,
    depth: number,
  ): { entries: SubagentListEntry[]; directCount: number } => {
    const ownerDetail = store.getThreadDetail(ownerId);
    const taskByChildId = latestTasksByChildId(ownerDetail?.delegatedTasks ?? []);
    const childIds = new Set<ThreadId>(taskByChildId.keys());
    for (const thread of threads) {
      if (
        thread.lineage.parentThreadId === ownerId &&
        thread.lineage.relationshipToParent === "subagent"
      ) {
        childIds.add(thread.id);
      }
    }

    const levelNodes: Array<{
      entry: SubagentListEntry;
      descendants: SubagentListEntry[];
    }> = [];

    for (const childId of childIds) {
      if (visited.has(childId)) continue;
      visited.add(childId);

      const task = taskByChildId.get(childId);
      const shellThread = threadsById.get(childId);
      const childDetail = store.getThreadDetail(childId);
      const detailThread = childDetail?.thread;
      const thread =
        detailThread !== undefined && shellThread !== undefined
          ? detailThread.updatedAt >= shellThread.updatedAt
            ? detailThread
            : shellThread
          : (detailThread ?? shellThread);
      const pendingRequests = (childDetail?.pendingRequests ?? []).filter(
        (req) => req.status === "pending",
      );
      const hasPendingApproval =
        pendingRequests.some((req) => !isQuestionRequest(req)) ||
        task?.hasPendingApproval === true ||
        thread?.status === "waiting_approval";
      const hasPendingQuestion =
        pendingRequests.some((req) => isQuestionRequest(req)) ||
        task?.hasPendingQuestion === true;
      const attentionKind = resolveSubagentAttentionKind(
        hasPendingApproval,
        hasPendingQuestion,
        thread?.status,
      );
      const status = resolveSubagentDisplayStatus(
        thread,
        task,
        hasPendingApproval,
        hasPendingQuestion,
      );
      const active = isSubagentStatusActive(status);
      const progressLabel = resolveSubagentProgressLabel({
        status,
        attentionKind,
        workState: task?.workState,
        taskStatus: task?.status,
        threadStatus: thread?.status,
      });

      const selection = task?.modelSelection ?? thread?.modelSelection ?? null;
      const modelMeta = resolveSubagentModelMeta(store, selection);
      const timing = resolveRunTiming(childDetail?.runs, task, thread);
      const stopTarget = resolveSubagentStopTarget({
        task,
        childThread: thread,
        active,
      });

      const subtree = buildSubtree(childId, depth + 1);
      const childBranch = thread?.workspace?.branch;
      const branch =
        childBranch !== undefined && childBranch !== rootParentBranch
          ? childBranch
          : undefined;
      const createdAt = task?.createdAt ?? thread?.createdAt ?? timing.startedAt ?? "";
      const updatedAt =
        thread !== undefined && task !== undefined
          ? thread.updatedAt >= task.updatedAt
            ? thread.updatedAt
            : task.updatedAt
          : (thread?.updatedAt ?? task?.updatedAt ?? "");

      const entry: SubagentListEntry = {
        id: childId,
        title: task?.title || thread?.title || "Subagent",
        ...(task?.role !== undefined ? { role: task.role } : {}),
        ...(selection?.model !== undefined ? { model: selection.model } : {}),
        ...(modelMeta !== null ? { modelLabel: modelMeta.modelLabel } : {}),
        ...(modelMeta !== null ? { effortLabel: modelMeta.effortLabel } : {}),
        ...(modelMeta !== null ? { providerLabel: modelMeta.providerLabel } : {}),
        ...(modelMeta !== null ? { providerInstanceId: modelMeta.instanceId } : {}),
        ...(modelMeta !== null ? { providerDriver: modelMeta.providerDriver } : {}),
        ...(task?.preset !== undefined
          ? {
              presetLabel: `${delegatedPresetLabel(task.preset)} · ${runtimeModeLabel(task.runtimeMode)}`,
            }
          : {}),
        ...(task?.summary !== undefined
          ? { summary: task.summary }
          : thread?.latestMessagePreview !== null &&
              thread?.latestMessagePreview !== undefined
            ? { summary: thread.latestMessagePreview }
            : {}),
        status,
        progressLabel,
        attentionKind,
        ...(task?.workState !== undefined ? { workState: task.workState } : {}),
        ...(task?.status !== undefined ? { taskStatus: task.status } : {}),
        ...(thread?.status !== undefined ? { threadStatus: thread.status } : {}),
        ...(task?.wakePolicy !== undefined ? { wakePolicy: task.wakePolicy } : {}),
        ...(task?.completionDelivery ? { completionDelivery: task.completionDelivery } : {}),
        ...(task?.observedByParentRunId !== undefined
          ? { observedByParentRunId: task.observedByParentRunId }
          : {}),
        ...(task?.notificationDisposedAt !== undefined
          ? { notificationDisposedAt: task.notificationDisposedAt }
          : {}),
        parentThreadId: task?.parentThreadId ?? thread?.lineage.parentThreadId ?? ownerId,
        depth,
        childCount: subtree.directCount,
        ...(branch !== undefined ? { branch } : {}),
        startedAt: timing.startedAt,
        completedAt: timing.completedAt,
        activeRunId: thread?.activeRunId ?? task?.childRunId ?? null,
        ...(task !== undefined ? { taskId: task.taskId } : {}),
        stopTarget,
        hasPendingApproval,
        hasPendingQuestion,
        createdAt,
        updatedAt,
      };

      levelNodes.push({ entry, descendants: subtree.entries });
    }

    levelNodes.sort((a, b) => compareEntries(a.entry, b.entry));
    const flattened: SubagentListEntry[] = [];
    for (const node of levelNodes) {
      flattened.push(node.entry, ...node.descendants);
    }
    return { entries: flattened, directCount: levelNodes.length };
  };

  const { entries } = buildSubtree(parentThreadId, 0);

  let runningCount = 0;
  let waitingApprovalCount = 0;
  let waitingQuestionCount = 0;
  let resultReadyCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;

  for (const entry of entries) {
    if (isSubagentStatusActive(entry.status)) runningCount += 1;
    if (entry.attentionKind === "approval") waitingApprovalCount += 1;
    else if (entry.attentionKind === "question") waitingQuestionCount += 1;
    if (entry.workState === "result_available") resultReadyCount += 1;
    if (entry.status === "failed") failedCount += 1;
    if (entry.status === "cancelled") cancelledCount += 1;
  }

  return {
    entries,
    runningCount,
    totalCount: entries.length,
    waitingApprovalCount,
    waitingQuestionCount,
    resultReadyCount,
    failedCount,
    cancelledCount,
  };
}

export function formatSubagentSummaryFooter(summary: SubagentSummary): string {
  const parts: string[] = [];
  const activeWorking =
    summary.runningCount - summary.waitingApprovalCount - summary.waitingQuestionCount;
  if (activeWorking > 0) parts.push(`${activeWorking} running`);
  if (summary.waitingApprovalCount > 0) {
    parts.push(`${summary.waitingApprovalCount} needs approval`);
  }
  if (summary.waitingQuestionCount > 0) {
    parts.push(`${summary.waitingQuestionCount} needs input`);
  }
  if (summary.resultReadyCount > 0) {
    parts.push(`${summary.resultReadyCount} result ready`);
  }
  if (summary.failedCount > 0) parts.push(`${summary.failedCount} failed`);
  if (summary.cancelledCount > 0) parts.push(`${summary.cancelledCount} cancelled`);
  const countLabel =
    summary.totalCount === 1 ? "1 subagent" : `${summary.totalCount} subagents`;
  if (parts.length === 0) return countLabel;
  return `${parts.join(" · ")} · ${countLabel}`;
}

export function findOwnerTaskForChild(
  store: EnvironmentStore | null,
  childThreadId: ThreadId,
  fallbackParentThreadId: ThreadId | null,
): DelegatedTaskRecord | undefined {
  if (store === null || childThreadId === "") return undefined;
  const childShell = store.threads().find((entry) => entry.id === childThreadId);
  const candidateParents: ThreadId[] = [];
  if (childShell?.lineage.parentThreadId) {
    candidateParents.push(childShell.lineage.parentThreadId);
  }
  if (
    fallbackParentThreadId !== null &&
    !candidateParents.includes(fallbackParentThreadId)
  ) {
    candidateParents.push(fallbackParentThreadId);
  }
  for (const parentId of candidateParents) {
    const tasks = store.getThreadDetail(parentId)?.delegatedTasks ?? [];
    const matching = latestTasksByChildId(tasks).get(childThreadId);
    if (matching !== undefined) return matching;
  }
  return undefined;
}

export type OpenParentAction = {
  readonly parentThreadId: ThreadId;
  readonly mode: "callback" | "main" | "already-active";
};

export function resolveOpenParentAction(input: {
  readonly ownerParentId: ThreadId | null;
  readonly activeMainThreadId: ThreadId | null;
  readonly subagentThreadId: ThreadId;
  readonly hasCustomCallback: boolean;
  readonly hasOpenInMainView: boolean;
}): OpenParentAction | null {
  const { ownerParentId } = input;
  if (ownerParentId === null || ownerParentId === "" || ownerParentId === input.subagentThreadId) {
    return null;
  }
  if (input.hasCustomCallback) {
    return { parentThreadId: ownerParentId, mode: "callback" };
  }
  if (!input.hasOpenInMainView) {
    return null;
  }
  if (input.activeMainThreadId === ownerParentId) {
    return { parentThreadId: ownerParentId, mode: "already-active" };
  }
  return { parentThreadId: ownerParentId, mode: "main" };
}

export function buildSubagentContextKey(
  environmentId: EnvironmentId | null,
  scopeId: string | null,
): string {
  return `${environmentId ?? ""}\0${scopeId ?? ""}`;
}

export function buildSubagentStatusAnnouncement(input: {
  readonly title: string;
  readonly modelLabel?: string | null;
  readonly effortLabel?: string | null;
  readonly progressLabel: string;
  readonly elapsed?: string | null;
}): string {
  const segments: string[] = [input.title];
  if (input.modelLabel) {
    segments.push(
      input.effortLabel ? `${input.modelLabel}, ${input.effortLabel}` : input.modelLabel,
    );
  }
  segments.push(input.progressLabel);
  if (input.elapsed) {
    segments.push(input.elapsed);
  }
  return segments.join(", ");
}

// --- Cancel deduplication and switch-safe error isolation ---

export function subagentStopTargetKey(
  environmentId: EnvironmentId,
  target: SubagentStopTarget,
): string {
  if (target.kind === "delegatedTask") {
    return `${environmentId}\0task\0${target.parentThreadId}\0${target.taskId}`;
  }
  return `${environmentId}\0run\0${target.threadId}\0${target.runId ?? ""}`;
}

export function subagentStopChildThreadId(target: SubagentStopTarget): ThreadId {
  return target.kind === "delegatedTask" ? target.childThreadId : target.threadId;
}

export interface SubagentCancelEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly target: SubagentStopTarget;
  readonly childThreadId: ThreadId;
  readonly inFlight: boolean;
  readonly accepted: boolean;
}

/**
 * Tracks in-flight and accepted stop requests across view transitions (list ↔ pane ↔ threads)
 * so duplicate cancel commands cannot fire before the server event settles, and errors stay
 * scoped to the exact environment/context where the stop was issued.
 */
export class SubagentCancelTracker {
  private readonly entries = new Map<string, SubagentCancelEntry>();
  private readonly contextErrors = new Map<string, string>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  getEntry(environmentId: EnvironmentId, target: SubagentStopTarget): SubagentCancelEntry | null {
    return this.entries.get(subagentStopTargetKey(environmentId, target)) ?? null;
  }

  isLocked(
    environmentId: EnvironmentId | null,
    target: SubagentStopTarget | null,
  ): boolean {
    if (environmentId === null || target === null) return false;
    const exact = this.entries.get(subagentStopTargetKey(environmentId, target));
    if (exact !== undefined && (exact.inFlight || exact.accepted)) {
      return true;
    }
    const childId = subagentStopChildThreadId(target);
    for (const entry of this.entries.values()) {
      if (entry.environmentId !== environmentId || entry.childThreadId !== childId) {
        continue;
      }
      if (!entry.inFlight && !entry.accepted) continue;
      if (
        entry.target.kind === "delegatedTask" &&
        target.kind === "delegatedTask" &&
        entry.target.taskId !== target.taskId
      ) {
        continue;
      }
      if (
        entry.target.runId !== null &&
        target.runId !== null &&
        entry.target.runId !== target.runId
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  isChildLocked(environmentId: EnvironmentId | null, childThreadId: ThreadId): boolean {
    if (environmentId === null || childThreadId === "") return false;
    for (const entry of this.entries.values()) {
      if (
        entry.environmentId === environmentId &&
        entry.childThreadId === childThreadId &&
        (entry.inFlight || entry.accepted)
      ) {
        return true;
      }
    }
    return false;
  }

  begin(
    environmentId: EnvironmentId,
    target: SubagentStopTarget,
    contextKey: string,
  ): string | null {
    if (this.isLocked(environmentId, target)) return null;
    const key = subagentStopTargetKey(environmentId, target);
    this.entries.set(key, {
      key,
      environmentId,
      target,
      childThreadId: subagentStopChildThreadId(target),
      inFlight: true,
      accepted: false,
    });
    this.contextErrors.delete(contextKey);
    this.notify();
    return key;
  }

  markAccepted(key: string): void {
    const existing = this.entries.get(key);
    if (existing === undefined) return;
    this.entries.set(key, { ...existing, inFlight: false, accepted: true });
    this.notify();
  }

  markFailed(key: string, contextKey: string, message: string): void {
    this.entries.delete(key);
    this.contextErrors.set(contextKey, message);
    this.notify();
  }

  getContextError(contextKey: string): string | null {
    return this.contextErrors.get(contextKey) ?? null;
  }

  clearContextError(contextKey: string): void {
    if (this.contextErrors.delete(contextKey)) {
      this.notify();
    }
  }

  /**
   * Releases settled `accepted` locks once authoritative store state shows the task
   * or run is terminal or has moved on to a different active run/task.
   */
  prune(environmentId: EnvironmentId, store: EnvironmentStore | null): void {
    if (store === null) return;
    const threads = store.threads();
    const threadsById = new Map<ThreadId, ThreadShell>();
    for (const thread of threads) {
      threadsById.set(thread.id, thread);
    }

    let changed = false;
    for (const [key, entry] of this.entries) {
      if (entry.environmentId !== environmentId || entry.inFlight || !entry.accepted) {
        continue;
      }
      if (entry.target.kind === "delegatedTask") {
        const taskTarget = entry.target;
        const parentDetail = store.getThreadDetail(taskTarget.parentThreadId);
        const task = parentDetail?.delegatedTasks.find(
          (candidate) => candidate.taskId === taskTarget.taskId,
        );
        if (
          task !== undefined &&
          (isTerminalRunStatus(task.status) ||
            isTerminalWorkState(task.workState) ||
            (taskTarget.runId !== null &&
              task.childRunId !== null &&
              task.childRunId !== taskTarget.runId))
        ) {
          this.entries.delete(key);
          changed = true;
        }
      } else {
        const shellThread = threadsById.get(entry.target.threadId);
        const detailThread = store.getThreadDetail(entry.target.threadId)?.thread;
        const thread =
          detailThread !== undefined && shellThread !== undefined
            ? detailThread.updatedAt >= shellThread.updatedAt
              ? detailThread
              : shellThread
            : (detailThread ?? shellThread);
        if (thread === undefined) continue;
        const threadActive =
          thread.status === "running" ||
          thread.status === "waiting_approval" ||
          thread.activeRunId !== null;
        if (
          !threadActive ||
          (entry.target.runId !== null &&
            thread.activeRunId !== null &&
            thread.activeRunId !== entry.target.runId)
        ) {
          this.entries.delete(key);
          changed = true;
        }
      }
    }
    if (changed) this.notify();
  }
}
