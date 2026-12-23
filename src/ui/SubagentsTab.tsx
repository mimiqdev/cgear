import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  DelegatedTaskId,
  DelegatedTaskRecord,
  RunId,
  ThreadId,
  ThreadShell,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import { ApprovalBar } from "./ApprovalBar";
import { ChatComposer } from "./ChatComposer";
import { Timeline } from "./Timeline";
import { UiIcon, UiIconButton } from "./icons";
import {
  describeError,
  dispatchChecked,
  isQuestionRequest,
  type Tone,
} from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

export interface SubagentsTabProps {
  registry: ClientRegistry;
  selectedSubagentId: ThreadId | null;
  onSelectSubagent: (threadId: ThreadId | null) => void;
  onOpenInMainView?: (threadId: ThreadId) => void;
  onOpenFile?: (path: string) => void;
}

export type SubagentDisplayStatus =
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "idle";

export interface SubagentListEntry {
  readonly id: ThreadId;
  readonly title: string;
  readonly role?: string;
  readonly model?: string;
  readonly summary?: string;
  readonly status: SubagentDisplayStatus;
  readonly activeRunId: RunId | null;
  readonly taskId?: DelegatedTaskId;
  readonly hasPendingApproval: boolean;
  readonly hasPendingQuestion: boolean;
  readonly updatedAt: string;
}

export interface SubagentSummary {
  readonly entries: SubagentListEntry[];
  readonly runningCount: number;
  readonly totalCount: number;
}

function resolveDisplayStatus(
  thread: ThreadShell | undefined,
  task: DelegatedTaskRecord | undefined,
  hasPendingApproval: boolean,
  hasPendingQuestion: boolean,
): SubagentDisplayStatus {
  if (hasPendingApproval || hasPendingQuestion || thread?.status === "waiting_approval") {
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
  if (thread?.status === "error" || task?.workState === "failed" || task?.status === "failed") {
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

function statusPillMeta(
  status: SubagentDisplayStatus,
  compact = false,
): { label: string; tone: Tone } {
  switch (status) {
    case "running":
      return { label: "Running", tone: "info" };
    case "waiting_approval":
      return { label: compact ? "Waiting" : "Waiting approval", tone: "warning" };
    case "completed":
      return { label: compact ? "Done" : "Completed", tone: "success" };
    case "failed":
      return { label: "Failed", tone: "danger" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
    case "idle":
      return { label: "Idle", tone: "neutral" };
  }
}

export function isSubagentStatusActive(status: SubagentDisplayStatus): boolean {
  return status === "running" || status === "waiting_approval";
}

function isStatusActive(status: SubagentDisplayStatus): boolean {
  return isSubagentStatusActive(status);
}

/**
 * Collects delegated tasks on the active thread detail together with any child
 * threads marked `relationshipToParent === "subagent"`.
 */
export function summarizeSubagents(
  store: EnvironmentStore | null,
  parentThreadId: ThreadId | null,
): SubagentSummary {
  if (store === null || parentThreadId === null) {
    return { entries: [], runningCount: 0, totalCount: 0 };
  }

  const threads = store.threads();
  const threadsById = new Map<ThreadId, ThreadShell>();
  for (const thread of threads) {
    threadsById.set(thread.id, thread);
  }

  const parentDetail = store.getThreadDetail(parentThreadId);
  const taskByChildId = new Map<ThreadId, DelegatedTaskRecord>();
  for (const task of parentDetail?.delegatedTasks ?? []) {
    const existing = taskByChildId.get(task.childThreadId);
    if (existing === undefined || task.updatedAt >= existing.updatedAt) {
      taskByChildId.set(task.childThreadId, task);
    }
  }

  const childIds = new Set<ThreadId>(taskByChildId.keys());
  for (const thread of threads) {
    if (
      thread.lineage.parentThreadId === parentThreadId &&
      thread.lineage.relationshipToParent === "subagent"
    ) {
      childIds.add(thread.id);
    }
  }

  const entries: SubagentListEntry[] = [];
  let runningCount = 0;

  for (const childId of childIds) {
    const task = taskByChildId.get(childId);
    const thread = threadsById.get(childId);
    const hasPendingApproval =
      task?.hasPendingApproval === true || thread?.status === "waiting_approval";
    const hasPendingQuestion = task?.hasPendingQuestion === true;
    const status = resolveDisplayStatus(thread, task, hasPendingApproval, hasPendingQuestion);
    if (isStatusActive(status)) runningCount += 1;

    const updatedAt =
      thread !== undefined && task !== undefined
        ? thread.updatedAt >= task.updatedAt
          ? thread.updatedAt
          : task.updatedAt
        : (thread?.updatedAt ?? task?.updatedAt ?? "");

    entries.push({
      id: childId,
      title: task?.title || thread?.title || "Subagent",
      ...(task?.role !== undefined ? { role: task.role } : {}),
      model: task?.modelSelection.model ?? thread?.modelSelection.model,
      ...(task?.summary !== undefined
        ? { summary: task.summary }
        : thread?.latestMessagePreview !== null && thread?.latestMessagePreview !== undefined
          ? { summary: thread.latestMessagePreview }
          : {}),
      status,
      activeRunId: thread?.activeRunId ?? task?.childRunId ?? null,
      ...(task !== undefined ? { taskId: task.taskId } : {}),
      hasPendingApproval,
      hasPendingQuestion,
      updatedAt,
    });
  }

  entries.sort((a, b) => {
    const aActive = isStatusActive(a.status);
    const bActive = isStatusActive(b.status);
    if (aActive !== bActive) return aActive ? -1 : 1;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.title.localeCompare(b.title);
  });

  return { entries, runningCount, totalCount: entries.length };
}

export function SubagentsTab(props: SubagentsTabProps) {
  return (
    <View class="h-full min-h-0 flex-col">
      <If when={props.selectedSubagentId === null}>
        <SubagentsListView
          registry={props.registry}
          onSelectSubagent={props.onSelectSubagent}
        />
      </If>
      <If when={props.selectedSubagentId}>
        {(subId) => (
          <SideThreadPane
            registry={props.registry}
            threadId={subId()}
            onBackToSubagents={() => props.onSelectSubagent(null)}
            onClose={() => props.onSelectSubagent(null)}
            onOpenSubagent={(childId) => props.onSelectSubagent(childId)}
            onOpenInMainView={props.onOpenInMainView}
            onOpenFile={props.onOpenFile}
          />
        )}
      </If>
    </View>
  );
}

function SubagentsListView(props: {
  registry: ClientRegistry;
  onSelectSubagent: (threadId: ThreadId) => void;
}) {
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => props.registry.activeStore());
  const parentThreadId = computed(() => props.registry.activeThreadId());
  const summary = computed(() => summarizeSubagents(store(), parentThreadId()));
  const entries = computed(() => summary().entries);
  const runningCount = computed(() => summary().runningCount);
  const stoppingId = signal<ThreadId | null>(null);
  const actionError = signal<string | null>(null);

  const stopSubagent = async (entry: SubagentListEntry) => {
    const envId = environmentId();
    if (envId === null || stoppingId() !== null) return;
    stoppingId.set(entry.id);
    actionError.set(null);
    try {
      await dispatchChecked(props.registry, envId, {
        type: "runInterrupt",
        threadId: entry.id,
        ...(entry.activeRunId !== null ? { runId: entry.activeRunId } : {}),
        reason: "Stopped from subagents panel.",
      });
    } catch (error) {
      actionError.set(describeError(error));
    } finally {
      stoppingId.set(null);
    }
  };

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="h-10 shrink-0 border-b border-border/60 px-2 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <UiIcon name="bot" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="text-xs font-medium text-muted-foreground">
            {`Subagents (${entries().length})`}
          </Text>
        </View>
        <If when={runningCount() > 0}>
          <UiBadge label={`${runningCount()} running`} tone="info" />
        </If>
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="p-1.5 gap-1">
        <If when={actionError() !== null}>
          <View class="px-1 pb-1">
            <UiErrorBanner message={actionError()} />
          </View>
        </If>

        <If when={entries().length === 0}>
          <View class="items-center justify-center gap-1.5 px-4 py-12">
            <UiIcon name="bot" class="size-5 shrink-0 tint-muted-foreground opacity-60" />
            <Text class="text-xs font-medium text-foreground">No subagents yet</Text>
            <Text class="text-center text-xs text-muted-foreground">
              Delegated tasks and subagent threads for this conversation appear here.
            </Text>
          </View>
        </If>

        <Each of={entries()} key={(entry) => entry.id}>
          {(entry) => {
            const pill = computed(() => statusPillMeta(entry().status));
            const preview = computed(
              () => entry().summary || entry().role || entry().model || "",
            );
            const active = computed(() => isStatusActive(entry().status));
            return (
              <View class="flex-row items-center gap-1 rounded-md border border-border/50 bg-muted/15 px-1.5 py-1.5 hover:bg-accent/40">
                <Button
                  onPress={() => props.onSelectSubagent(entry().id)}
                  testID={`subagent-row-${entry().id}`}
                  class="flex-1 min-w-0 flex-row items-start gap-2 rounded px-1 py-0.5 active:opacity-80"
                >
                  <View class="pt-0.5">
                    <UiIcon name="bot" class="size-3.5 shrink-0 tint-muted-foreground" />
                  </View>
                  <View class="flex-1 min-w-0 gap-1">
                    <View class="flex-row items-center gap-1.5 min-w-0">
                      <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                        {entry().title}
                      </Text>
                      <UiBadge label={pill().label} tone={pill().tone} />
                    </View>
                    <If when={preview() !== ""}>
                      <Text class="truncate text-xs text-muted-foreground">
                        {preview()}
                      </Text>
                    </If>
                    <If when={entry().model !== undefined && entry().summary !== undefined}>
                      <Text class="truncate text-[11px] font-mono text-muted-foreground/75">
                        {entry().model}
                      </Text>
                    </If>
                  </View>
                </Button>
                <If when={active()}>
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label="Stop"
                    disabled={stoppingId() === entry().id}
                    onPress={() => void stopSubagent(entry())}
                    testID={`subagent-row-stop-${entry().id}`}
                  />
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}

export interface SideThreadPaneProps {
  registry: ClientRegistry;
  threadId: ThreadId;
  onBackToSubagents?: () => void;
  onOpenInMainView?: (threadId: ThreadId) => void;
  onClose?: () => void;
  onOpenFile?: (path: string) => void;
  onOpenSubagent?: (threadId: ThreadId) => void;
}

export function SideThreadPane(props: SideThreadPaneProps) {
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => props.registry.activeStore());
  const parentThreadId = computed(() => props.registry.activeThreadId());
  const subagentId = computed(() => props.threadId);
  const stopping = signal(false);
  const actionError = signal<string | null>(null);

  // Keep the side thread streaming live without switching the main activeThreadId.
  effect(() => {
    const envId = environmentId();
    const subId = subagentId();
    if (envId === null || subId === "") return;
    return props.registry.subscribeSideThread(envId, subId);
  });

  const detail = computed(() => {
    const currentStore = store();
    const subId = subagentId();
    if (currentStore === null || subId === "") return null;
    return currentStore.getThreadDetail(subId);
  });

  const threadShell = computed(() => {
    const currentDetail = detail();
    if (currentDetail !== null) return currentDetail.thread;
    const subId = subagentId();
    return store()?.threads().find((entry) => entry.id === subId) ?? null;
  });

  const parentTask = computed(() => {
    const currentStore = store();
    const parentId = parentThreadId();
    const subId = subagentId();
    if (currentStore === null || parentId === null) return undefined;
    return currentStore
      .getThreadDetail(parentId)
      ?.delegatedTasks.find((task) => task.childThreadId === subId);
  });

  const pendingRequests = computed(() =>
    (detail()?.pendingRequests ?? []).filter((request) => request.status === "pending"),
  );

  const title = computed(
    () => threadShell()?.title || parentTask()?.title || "Subagent",
  );
  const status = computed<SubagentDisplayStatus>(() =>
    resolveDisplayStatus(
      threadShell() ?? undefined,
      parentTask(),
      pendingRequests().some((req) => !isQuestionRequest(req)) ||
        parentTask()?.hasPendingApproval === true,
      pendingRequests().some((req) => isQuestionRequest(req)) ||
        parentTask()?.hasPendingQuestion === true,
    ),
  );
  const pill = computed(() => statusPillMeta(status(), true));
  const running = computed(() => isStatusActive(status()));
  const activeRunId = computed(
    () => threadShell()?.activeRunId ?? parentTask()?.childRunId ?? null,
  );

  const stopSubagent = async () => {
    const envId = environmentId();
    const subId = subagentId();
    if (envId === null || stopping()) return;
    stopping.set(true);
    actionError.set(null);
    try {
      await dispatchChecked(props.registry, envId, {
        type: "runInterrupt",
        threadId: subId,
        ...(activeRunId() !== null ? { runId: activeRunId()! } : {}),
        reason: "Stopped from subagent pane.",
      });
    } catch (error) {
      actionError.set(describeError(error));
    } finally {
      stopping.set(false);
    }
  };

  return (
    <View class="h-full min-h-0 flex-col bg-background">
      {/* SubagentPaneHeader (matching T3 Code SideThreadPane.tsx) */}
      <View class="h-9 shrink-0 border-b border-border/60 pr-1.5 pl-2 flex-row items-center gap-1.5">
        <If when={props.onBackToSubagents !== undefined}>
          <Button
            onPress={() => props.onBackToSubagents?.()}
            accessibilityLabel="Back to subagents"
            testID="subagent-pane-back"
            class="size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent/80 active:opacity-80"
          >
            <Text class="text-xs leading-none text-muted-foreground">←</Text>
          </Button>
        </If>
        <UiIcon name="bot" class="size-3.5 shrink-0 tint-muted-foreground" />
        <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {title()}
        </Text>
        <UiBadge label={pill().label} tone={pill().tone} />
        <If when={running()}>
          <UiIconButton
            icon="square"
            size="xs"
            tone="danger"
            disabled={stopping()}
            accessibilityLabel="Stop subagent"
            onPress={() => void stopSubagent()}
            testID="subagent-pane-stop"
          />
        </If>
        <If when={props.onOpenInMainView !== undefined}>
          <UiIconButton
            icon="externalLink"
            size="xs"
            accessibilityLabel="Open in main view"
            onPress={() => props.onOpenInMainView?.(subagentId())}
            testID="subagent-open-main"
          />
        </If>
        <If when={props.onClose !== undefined}>
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Close subagent pane"
            onPress={() => props.onClose?.()}
            testID="subagent-pane-close"
          />
        </If>
      </View>

      <If when={actionError() !== null}>
        <View class="shrink-0 px-2.5 pt-2">
          <UiErrorBanner message={actionError()} />
        </View>
      </If>

      <Timeline
        registry={props.registry}
        threadId={subagentId()}
        embedded
        onOpenFile={props.onOpenFile}
        onOpenSubagent={props.onOpenSubagent}
      />
      <ApprovalBar registry={props.registry} threadId={subagentId()} />
      <ChatComposer registry={props.registry} threadId={subagentId()} embedded />
    </View>
  );
}
