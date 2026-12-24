import type { Bounds, ViewRef } from "nsh";
import { computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type {
  RunId,
  ThreadId,
  ThreadShell,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import { ApprovalBar } from "./ApprovalBar";
import { PendingAssistantCitationsBar } from "./AssistantCitation";
import {
  resolveAssistantCitationSourceStatus,
  serializeAssistantCitation,
  withAssistantCitationComment,
  type AssistantCitation,
  type AssistantCitationJumpRequest,
} from "./assistantCitations";
import { ChatComposer } from "./ChatComposer";
import { SubagentStatusBar } from "./SubagentStatusBar";
import { Timeline } from "./Timeline";
import { UiIcon, type IconName } from "./icons";
import {
  describeError,
  dispatchChecked,
  isQuestionRequest,
} from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";
import { isSideChatUnused } from "./sideChat";
import {
  buildSubagentContextKey,
  deliveryNoteForTask,
  findOwnerTaskForChild,
  formatSubagentElapsed,
  formatSubagentSummaryFooter,
  isSubagentStatusActive,
  resolveOpenParentAction,
  resolveSubagentAttentionKind,
  resolveSubagentDisplayStatus,
  resolveSubagentModelMeta,
  resolveSubagentProgressLabel,
  resolveSubagentStopTarget,
  SubagentCancelTracker,
  subagentStatusPillMeta,
  summarizeSubagents,
  wakePolicyLabel,
  type SubagentDisplayStatus,
  type SubagentListEntry,
  type SubagentStopTarget,
  type SubagentSummary,
} from "./subagents";

export {
  isSubagentStatusActive,
  summarizeSubagents,
  type SubagentDisplayStatus,
  type SubagentListEntry,
  type SubagentSummary,
};

export interface SubagentsTabProps {
  registry: ClientRegistry;
  selectedSubagentId: ThreadId | null;
  onSelectSubagent: (threadId: ThreadId | null) => void;
  onOpenInMainView?: (threadId: ThreadId) => void;
  onOpenParent?: (parentThreadId: ThreadId) => void;
  onOpenFile?: (path: string) => void;
  cancelTracker?: SubagentCancelTracker;
}

const FOCUS_RING_CLASS =
  "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function useTrackerVersion(tracker: () => SubagentCancelTracker) {
  const version = signal(0);
  effect(() => {
    const current = tracker();
    return current.subscribe(() => {
      version.update((n) => n + 1);
    });
  });
  return version;
}

function useElapsedNow(active: () => boolean) {
  const nowMs = signal(Date.now());
  effect(() => {
    if (!active()) return;
    nowMs.set(Date.now());
    const timer = setInterval(() => {
      nowMs.set(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  });
  return nowMs;
}

function buildStopCommand(
  target: SubagentStopTarget,
  reason: string,
) {
  if (target.kind === "delegatedTask") {
    return {
      type: "delegatedTaskCancel" as const,
      parentThreadId: target.parentThreadId,
      taskId: target.taskId,
      reason,
    };
  }
  return {
    type: "runInterrupt" as const,
    threadId: target.threadId,
    ...(target.runId !== null ? { runId: target.runId } : {}),
    reason,
  };
}

function FocusableIconButton(props: {
  icon: IconName;
  accessibilityLabel: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: "default" | "danger";
  testID?: string;
}) {
  return (
    <Tooltip
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={props.disabled}
          accessibilityLabel={props.accessibilityLabel}
          onPress={props.onPress}
          testID={props.testID}
          class={`size-6 shrink-0 rounded-md active:opacity-80 disabled:opacity-35 ${FOCUS_RING_CLASS}`}
          classList={{
            "hover:bg-red-500/10": props.tone === "danger",
            "hover:bg-accent/80": props.tone !== "danger",
          }}
        >
          <UiIcon
            name={props.icon}
            class={
              props.tone === "danger"
                ? "size-3 shrink-0 tint-red-600 dark:tint-red-400"
                : "size-3 shrink-0 tint-muted-foreground"
            }
          />
        </Button>
      }
    >
      <TooltipContent text={props.accessibilityLabel} />
    </Tooltip>
  );
}

export function SubagentsTab(props: SubagentsTabProps) {
  return (
    <View class="h-full min-h-0 flex-col">
      <If when={props.selectedSubagentId === null}>
        <SubagentsListView
          registry={props.registry}
          onSelectSubagent={props.onSelectSubagent}
          onOpenInMainView={props.onOpenInMainView}
          onOpenParent={props.onOpenParent}
          cancelTracker={props.cancelTracker}
        />
      </If>
      <If when={props.selectedSubagentId}>
        {(subId) => (
          <SideThreadPane
            registry={props.registry}
            threadId={subId()}
            onBackToSubagents={() => props.onSelectSubagent(null)}
            onClose={() => props.onSelectSubagent(null)}
            onOpenInMainView={props.onOpenInMainView}
            onOpenParent={props.onOpenParent}
            onOpenFile={props.onOpenFile}
            cancelTracker={props.cancelTracker}
          />
        )}
      </If>
    </View>
  );
}

function SubagentsListView(props: {
  registry: ClientRegistry;
  onSelectSubagent: (threadId: ThreadId) => void;
  onOpenInMainView?: (threadId: ThreadId) => void;
  onOpenParent?: (parentThreadId: ThreadId) => void;
  cancelTracker?: SubagentCancelTracker;
}) {
  const tracker = computed(() => props.cancelTracker ?? trackerFor(props.registry));
  const trackerVersion = useTrackerVersion(tracker);
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => props.registry.activeStore());
  const parentThreadId = computed(() => props.registry.activeThreadId());
  const contextKey = computed(() =>
    buildSubagentContextKey(environmentId(), parentThreadId()),
  );
  const summary = computed(() => summarizeSubagents(store(), parentThreadId()));
  const entries = computed(() => summary().entries);
  const runningCount = computed(() => summary().runningCount);
  const waitingCount = computed(
    () => summary().waitingApprovalCount + summary().waitingQuestionCount,
  );
  const activeWorkingCount = computed(() =>
    Math.max(0, runningCount() - waitingCount()),
  );
  const hasActive = computed(() => runningCount() > 0);
  const nowMs = useElapsedNow(hasActive);

  const activeThreadShell = computed(() => {
    const id = parentThreadId();
    if (id === null) return null;
    return store()?.threads().find((entry) => entry.id === id) ?? null;
  });

  const headerParentAction = computed(() => {
    const activeId = parentThreadId();
    if (activeId === null) return null;
    const ownerParentId = activeThreadShell()?.lineage.parentThreadId ?? null;
    return resolveOpenParentAction({
      ownerParentId,
      activeMainThreadId: activeId,
      subagentThreadId: activeId,
      hasCustomCallback: props.onOpenParent !== undefined,
      hasOpenInMainView: props.onOpenInMainView !== undefined,
    });
  });

  const actionError = computed(() => {
    void trackerVersion();
    return tracker().getContextError(contextKey());
  });

  const footerText = computed(() => formatSubagentSummaryFooter(summary()));

  // Prune accepted stop locks when authoritative store state becomes terminal or advances.
  effect(() => {
    const envId = environmentId();
    const currentStore = store();
    void entries();
    if (envId === null || currentStore === null) return;
    tracker().prune(envId, currentStore);
  });

  // Track focused row for ArrowUp/ArrowDown/Home/End keyboard navigation across rows.
  const focusedRowId = signal<ThreadId | null>(null);
  const rowRefs = new Map<ThreadId, ViewRef>();

  effect(() => {
    const currentEntries = entries();
    const activeId = focusedRowId();
    if (activeId === null || currentEntries.length === 0) return;

    const focusAt = (index: number) => {
      const list = entries();
      if (list.length === 0) return;
      const clamped = Math.max(0, Math.min(list.length - 1, index));
      const target = list[clamped]!;
      focusedRowId.set(target.id);
      rowRefs.get(target.id)?.focus();
    };

    const currentIndex = () => {
      const list = entries();
      const id = focusedRowId();
      if (id === null) return 0;
      const idx = list.findIndex((item) => item.id === id);
      return idx === -1 ? 0 : idx;
    };

    const unbinders = [
      keymap.bind(
        "down",
        () => {
          const list = entries();
          if (list.length === 0) return;
          focusAt((currentIndex() + 1) % list.length);
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "up",
        () => {
          const list = entries();
          if (list.length === 0) return;
          focusAt((currentIndex() - 1 + list.length) % list.length);
        },
        { when: "notEditing" },
      ),
      keymap.bind("home", () => focusAt(0), { when: "notEditing" }),
      keymap.bind("end", () => focusAt(entries().length - 1), { when: "notEditing" }),
    ];

    return () => {
      for (const unbind of unbinders) unbind();
    };
  });

  // Clear stale row focus when switching parent thread/environment or row disappears.
  let lastListContextKey = "";
  effect(() => {
    const key = contextKey();
    const list = entries();
    if (key !== lastListContextKey) {
      lastListContextKey = key;
      focusedRowId.set(null);
      return;
    }
    const activeId = focusedRowId();
    if (activeId !== null && !list.some((item) => item.id === activeId)) {
      focusedRowId.set(null);
    }
  });

  const stopSubagent = async (entryId: ThreadId) => {
    const envId = environmentId();
    const parentId = parentThreadId();
    if (envId === null || parentId === null) return;
    if (props.registry.activeEnvironmentId() !== envId) return;
    if (props.registry.activeThreadId() !== parentId) return;

    const liveEntry = summary().entries.find((item) => item.id === entryId);
    const target = liveEntry?.stopTarget ?? null;
    if (target === null) return;

    const currentTracker = tracker();
    const reqContextKey = buildSubagentContextKey(envId, parentId);
    const lockKey = currentTracker.begin(envId, target, reqContextKey);
    if (lockKey === null) return;

    try {
      await dispatchChecked(
        props.registry,
        envId,
        buildStopCommand(target, "Stopped from subagents panel."),
      );
      currentTracker.markAccepted(lockKey);
      currentTracker.prune(envId, props.registry.getStore(envId) ?? null);
    } catch (error) {
      currentTracker.markFailed(lockKey, reqContextKey, describeError(error));
    }
  };

  const openSubagent = (entryId: ThreadId) => {
    const envId = environmentId();
    if (envId === null || props.registry.activeEnvironmentId() !== envId) return;
    props.onSelectSubagent(entryId);
  };

  const openInMain = (entryId: ThreadId) => {
    const envId = environmentId();
    if (envId === null || props.registry.activeEnvironmentId() !== envId) return;
    props.onOpenInMainView?.(entryId);
  };

  const openHeaderParent = () => {
    const envId = environmentId();
    const action = headerParentAction();
    if (envId === null || action === null) return;
    if (props.registry.activeEnvironmentId() !== envId) return;
    if (action.mode === "callback") {
      props.onOpenParent?.(action.parentThreadId);
    } else if (action.mode === "main") {
      props.onOpenInMainView?.(action.parentThreadId);
    }
  };

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="h-9 shrink-0 border-b border-border/60 px-2 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <UiIcon name="bot" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="text-xs font-medium text-muted-foreground">
            {`Subagents (${entries().length})`}
          </Text>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={waitingCount() > 0}>
            <UiBadge
              label={`${waitingCount()} waiting`}
              tone="warning"
              testID="subagents-waiting-badge"
            />
          </If>
          <If when={activeWorkingCount() > 0}>
            <UiBadge
              label={`${activeWorkingCount()} running`}
              tone="info"
              testID="subagents-running-badge"
            />
          </If>
          <If when={headerParentAction() !== null && headerParentAction()!.mode !== "already-active"}>
            <Button
              variant="outline"
              size="xs"
              label="Parent"
              leading={<Text class="text-xs leading-none text-muted-foreground">↖</Text>}
              onPress={openHeaderParent}
              accessibilityLabel="Open parent thread in main view"
              testID="subagents-list-open-parent"
              class={`h-6 shrink-0 gap-1 rounded-md border-border/70 bg-background px-1.5 text-[11px] font-medium ${FOCUS_RING_CLASS}`}
            />
          </If>
        </View>
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="p-1.5 gap-1">
        <If when={actionError() !== null}>
          <View class="px-1 pb-1" testID="subagents-action-error">
            <UiErrorBanner
              message={actionError()}
              actionLabel="Dismiss"
              onAction={() => tracker().clearContextError(contextKey())}
            />
          </View>
        </If>

        <If when={entries().length === 0}>
          <Empty class="py-10 px-4 border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="bot" />
              <EmptyTitle title="No subagents yet" class="text-xs font-medium" />
              <EmptyDescription
                description="Delegated tasks and subagent threads for this conversation appear here."
                class="text-xs"
              />
            </EmptyHeader>
          </Empty>
        </If>

        <Each of={entries()} key={(entry) => entry.id}>
          {(entry) => {
            const pill = computed(() =>
              subagentStatusPillMeta(entry().status, {
                attentionKind: entry().attentionKind,
                workState: entry().workState,
                taskStatus: entry().taskStatus,
                threadStatus: entry().threadStatus,
                compact: true,
              }),
            );
            const active = computed(() => isSubagentStatusActive(entry().status));
            const elapsed = computed(() =>
              formatSubagentElapsed(
                entry().startedAt,
                entry().completedAt,
                nowMs(),
                active(),
              ),
            );
            const clampedDepth = computed(() => Math.min(entry().depth, 3));
            const isStopLocked = computed(() => {
              void trackerVersion();
              const envId = environmentId();
              const target = entry().stopTarget;
              if (target !== null) return tracker().isLocked(envId, target);
              return tracker().isChildLocked(envId, entry().id);
            });
            const showStop = computed(
              () => entry().stopTarget !== null || isStopLocked(),
            );
            const modelParts = computed(() => {
              const parts: string[] = [];
              if (entry().modelLabel) parts.push(entry().modelLabel!);
              if (entry().effortLabel) parts.push(entry().effortLabel!);
              return parts;
            });
            const deliveryNote = computed(() =>
              deliveryNoteForTask({
                completionDelivery: entry().completionDelivery,
                workState: entry().workState,
                observedByParentRunId: entry().observedByParentRunId,
                notificationDisposedAt: entry().notificationDisposedAt,
              }),
            );
            const wakeNote = computed(() => wakePolicyLabel(entry().wakePolicy));
            const previewText = computed(
              () => entry().summary || entry().role || "",
            );
            const rowA11yLabel = computed(() => {
              const parts: string[] = [entry().title];
              if (modelParts().length > 0) parts.push(modelParts().join(" "));
              parts.push(entry().progressLabel);
              if (elapsed() !== null) parts.push(elapsed()!);
              if (entry().childCount > 0) {
                parts.push(
                  entry().childCount === 1
                    ? "1 nested subagent"
                    : `${entry().childCount} nested subagents`,
                );
              }
              return parts.join(", ");
            });

            return (
              <View
                style={
                  clampedDepth() > 0
                    ? { paddingLeft: clampedDepth() * 14 }
                    : undefined
                }
                class="flex-row items-center gap-1"
                testID={`subagent-row-container-${entry().id}`}
              >
                <If when={clampedDepth() > 0}>
                  <View
                    class="w-1.5 h-6 shrink-0 rounded-bl-sm border-b border-l border-border/70"
                  />
                </If>
                <Card class="flex-1 min-w-0 flex-row items-center gap-1 rounded-md border border-border/50 bg-muted/15 px-1.5 py-1 shadow-none hover:bg-accent/40">
                  <Button
                    ref={(el) => {
                      if (el) rowRefs.set(entry().id, el);
                      else rowRefs.delete(entry().id);
                    }}
                    variant="ghost"
                    size="sm"
                    onPress={() => openSubagent(entry().id)}
                    onFocusIn={() => focusedRowId.set(entry().id)}
                    onFocusOut={() => {
                      if (focusedRowId() === entry().id) {
                        focusedRowId.set(null);
                      }
                    }}
                    accessibilityLabel={rowA11yLabel()}
                    testID={`subagent-row-${entry().id}`}
                    class={`h-auto flex-1 min-w-0 flex-row items-start justify-start gap-2 rounded px-1 py-0.5 font-normal hover:bg-transparent active:opacity-80 ${FOCUS_RING_CLASS}`}
                  >
                    <View class="pt-0.5">
                      <If when={active() && entry().attentionKind === null}>
                        <Spinner class="size-3.5 shrink-0 text-sky-500" accessibilityLabel="Running" />
                      </If>
                      <If when={!active() || entry().attentionKind !== null}>
                        <UiIcon
                          name={entry().attentionKind !== null ? "alertCircle" : "bot"}
                          class={
                            entry().attentionKind !== null
                              ? "size-3.5 shrink-0 tint-amber-600 dark:tint-amber-400"
                              : "size-3.5 shrink-0 tint-muted-foreground"
                          }
                        />
                      </If>
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                          {entry().title}
                        </Text>
                        <If when={entry().childCount > 0}>
                          <Badge
                            variant="secondary"
                            label={String(entry().childCount)}
                            icon="git-branch"
                            testID={`subagent-row-children-${entry().id}`}
                            class="h-4 shrink-0 gap-0.5 px-1 py-0 font-mono text-[10px]"
                          />
                        </If>
                        <UiBadge
                          label={pill().label}
                          tone={pill().tone}
                          testID={`subagent-row-status-${entry().id}`}
                        />
                        <If when={elapsed() !== null}>
                          <Text
                            class="shrink-0 text-[10px] font-mono tabular-nums text-muted-foreground"
                            testID={`subagent-row-elapsed-${entry().id}`}
                          >
                            {elapsed()}
                          </Text>
                        </If>
                      </View>

                      <If when={previewText() !== ""}>
                        <Text class="truncate text-xs text-muted-foreground">
                          {previewText()}
                        </Text>
                      </If>

                      <If
                        when={
                          modelParts().length > 0 ||
                          entry().branch !== undefined ||
                          wakeNote() !== null ||
                          deliveryNote() !== null
                        }
                      >
                        <View class="flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0">
                          <If when={modelParts().length > 0}>
                            <Text
                              class="truncate text-[11px] font-mono text-muted-foreground/80"
                              testID={`subagent-row-model-${entry().id}`}
                            >
                              {modelParts().join(" · ")}
                            </Text>
                          </If>
                          <If when={entry().branch !== undefined}>
                            <View class="flex-row items-center gap-0.5 min-w-0">
                              <UiIcon name="gitBranch" class="size-2.5 shrink-0 tint-muted-foreground" />
                              <Text class="truncate text-[11px] font-mono text-muted-foreground/75">
                                {entry().branch}
                              </Text>
                            </View>
                          </If>
                          <If when={wakeNote() !== null}>
                            <Text class="text-[10px] text-muted-foreground/75">
                              {wakeNote()}
                            </Text>
                          </If>
                          <If when={deliveryNote() !== null}>
                            <Text class="text-[10px] text-muted-foreground/75">
                              {deliveryNote()}
                            </Text>
                          </If>
                        </View>
                      </If>
                    </View>
                  </Button>

                  <View class="shrink-0 flex-row items-center gap-0.5">
                    <If when={showStop()}>
                      <UiButton
                        size="xs"
                        variant="ghost"
                        label={isStopLocked() ? "Stopping…" : "Stop"}
                        accessibilityLabel={
                          entry().stopTarget?.kind === "delegatedTask"
                            ? `Cancel delegated task ${entry().title}`
                            : `Stop subagent ${entry().title}`
                        }
                        disabled={isStopLocked()}
                        onPress={() => void stopSubagent(entry().id)}
                        testID={`subagent-row-stop-${entry().id}`}
                      />
                    </If>
                    <If when={props.onOpenInMainView !== undefined}>
                      <FocusableIconButton
                        icon="externalLink"
                        accessibilityLabel={`Open ${entry().title} in main view`}
                        onPress={() => openInMain(entry().id)}
                        testID={`subagent-row-open-main-${entry().id}`}
                      />
                    </If>
                  </View>
                </Card>
              </View>
            );
          }}
        </Each>
      </Scroll>

      <If when={entries().length > 0}>
        <View
          testID="subagents-summary-footer"
          class="shrink-0 border-t border-border/60 px-2.5 py-1.5 flex-row items-center justify-between"
        >
          <Text class="min-w-0 truncate text-[11px] text-muted-foreground">
            {footerText()}
          </Text>
        </View>
      </If>
    </View>
  );
}

export interface SideThreadPaneProps {
  registry: ClientRegistry;
  threadId: ThreadId;
  onBackToSubagents?: () => void;
  onOpenInMainView?: (threadId: ThreadId) => void;
  onOpenParent?: (parentThreadId: ThreadId) => void;
  onClose?: () => void;
  onOpenFile?: (path: string) => void;
  onAddToParentChat?: (thread: ThreadShell) => void;
  onDeleted?: (threadId: ThreadId) => void;
  initialDraft?: string | null;
  initialCitation?: AssistantCitation | null;
  onInitialDraftConsumed?: () => void;
  isSideChatHint?: boolean;
  cancelTracker?: SubagentCancelTracker;
}


const trackers = new WeakMap<ClientRegistry, SubagentCancelTracker>();

function trackerFor(registry: ClientRegistry) {
  let tracker = trackers.get(registry);
  if (!tracker) {
    tracker = new SubagentCancelTracker();
    trackers.set(registry, tracker);
  }
  return tracker;
}

function useSubagentStatus(props: SideThreadPaneProps) {
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => props.registry.activeStore());
  const activeMainThreadId = computed(() => props.registry.activeThreadId());
  const subagentId = computed(() => props.threadId);
  const detail = computed(() => {
    const currentStore = store();
    const subId = subagentId();
    if (currentStore === null || subId === "") return null;
    return currentStore.getThreadDetail(subId);
  });

  const threadShell = computed(() => {
    const currentDetail = detail();

    const subId = subagentId();
    const shell = store()?.threads().find((entry) => entry.id === subId);
    if (shell && (!currentDetail || shell.updatedAt > currentDetail.thread.updatedAt)) return shell;
    return currentDetail?.thread ?? shell ?? null;
  });

  const parentTask = computed(() =>
    findOwnerTaskForChild(store(), subagentId(), activeMainThreadId()),
  );

  const ownerParentId = computed<ThreadId | null>(
    () =>
      threadShell()?.lineage.parentThreadId ??
      parentTask()?.parentThreadId ??
      null,
  );

  const pendingRequests = computed(() =>
    (detail()?.pendingRequests ?? []).filter(
      (request) => request.status === "pending",
    ),
  );

  const hasPendingApproval = computed(
    () =>
      pendingRequests().some((req) => !isQuestionRequest(req)) ||
      parentTask()?.hasPendingApproval === true ||
      threadShell()?.status === "waiting_approval",
  );
  const hasPendingQuestion = computed(
    () =>
      pendingRequests().some((req) => isQuestionRequest(req)) ||
      parentTask()?.hasPendingQuestion === true,
  );
  const attentionKind = computed(() =>
    resolveSubagentAttentionKind(
      hasPendingApproval(),
      hasPendingQuestion(),
      threadShell()?.status,
    ),
  );

  const title = computed(
    () => threadShell()?.title || parentTask()?.title || "Subagent",
  );
  const status = computed<SubagentDisplayStatus>(() =>
    resolveSubagentDisplayStatus(
      threadShell() ?? undefined,
      parentTask(),
      hasPendingApproval(),
      hasPendingQuestion(),
    ),
  );
  const progressLabel = computed(() =>
    resolveSubagentProgressLabel({
      status: status(),
      attentionKind: attentionKind(),
      workState: parentTask()?.workState,
      taskStatus: parentTask()?.status,
      threadStatus: threadShell()?.status,
    }),
  );
  const pill = computed(() =>
    subagentStatusPillMeta(status(), {
      attentionKind: attentionKind(),
      workState: parentTask()?.workState,
      taskStatus: parentTask()?.status,
      threadStatus: threadShell()?.status,
      compact: true,
    }),
  );
  const active = computed(() => isSubagentStatusActive(status()));
  const nowMs = useElapsedNow(active);

  const matchedRun = computed(() => {
    const runs = detail()?.runs;
    if (runs === undefined) return undefined;
    const targetRunId: RunId | null =
      threadShell()?.activeRunId ??
      threadShell()?.latestRunId ??
      parentTask()?.childRunId ??
      null;
    return targetRunId !== null
      ? runs.find((run) => run.id === targetRunId)
      : undefined;
  });

  const elapsed = computed(() => {
    const run = matchedRun();
    const task = parentTask();
    const startedAt = run?.startedAt ?? run?.requestedAt ?? task?.createdAt ?? null;
    const completedAt = run ? run.completedAt : task?.completedAt ?? null;
    return formatSubagentElapsed(startedAt, completedAt, nowMs(), active());
  });

  const openParentAction = computed(() =>
    resolveOpenParentAction({
      ownerParentId: props.onOpenParent || store()?.threads().some(t => t.id === ownerParentId())
        ? ownerParentId() : null,
      activeMainThreadId: activeMainThreadId(),
      subagentThreadId: subagentId(),
      hasCustomCallback: props.onOpenParent !== undefined,
      hasOpenInMainView: props.onOpenInMainView !== undefined,
    }),
  );

  const wakeNote = computed(() => wakePolicyLabel(parentTask()?.wakePolicy));
  const deliveryNote = computed(() =>
    parentTask() !== undefined ? deliveryNoteForTask(parentTask()!) : null,
  );

  const handleOpenParent = () => {
    const envId = environmentId();
    const action = openParentAction();
    if (envId === null || action === null) return;
    if (props.registry.activeEnvironmentId() !== envId) return;
    if (action.mode === "callback") {
      props.onOpenParent?.(action.parentThreadId);
    } else if (action.mode === "main") {
      props.onOpenInMainView?.(action.parentThreadId);
    }
  };

  const modelMeta = computed(() =>
    resolveSubagentModelMeta(
      store(),
      matchedRun()?.modelSelection ?? threadShell()?.modelSelection ?? parentTask()?.modelSelection ?? null,
    ),
  );

  return { parentTask, threadShell, active, attentionKind, title, pill, modelMeta, status,
    progressLabel, elapsed, wakeNote, deliveryNote, openParentAction, handleOpenParent };
}

function StatusStrip(props: { state: ReturnType<typeof useSubagentStatus> }) {
  const { attentionKind, title, pill, modelMeta, status, progressLabel, elapsed, wakeNote,
    deliveryNote, openParentAction, handleOpenParent } = props.state;
  return (
    <SubagentStatusBar
      title={title()}
      modelLabel={modelMeta()?.modelLabel ?? null}
      effortLabel={modelMeta()?.effortLabel ?? null}
      providerLabel={modelMeta()?.providerLabel ?? null}
      status={status()}
      progressLabel={progressLabel()}
      tone={pill().tone}
      attentionKind={attentionKind()}
      elapsed={elapsed()}
      wakePolicyLabel={wakeNote()}
      deliveryNote={deliveryNote()}
      openParentAction={openParentAction()}
      onOpenParent={handleOpenParent}
    />
  );
}

export function MainSubagentStatus(props: { registry: ClientRegistry }) {
  const state = useSubagentStatus({
    registry: props.registry,
    get threadId() { return props.registry.activeThreadId() ?? ""; },
    onOpenInMainView: id => {
      if (props.registry.activeStore()?.threads().some(t => t.id === id)) props.registry.selectThread(id);
    },
  });
  return (
    <View class="shrink-0" testID="main-subagent-status">
      <StatusStrip state={state} />
    </View>
  );
}

export function SideThreadPane(props: SideThreadPaneProps) {
  const tracker = computed(() => props.cancelTracker ?? trackerFor(props.registry));
  const trackerVersion = useTrackerVersion(tracker);
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => props.registry.activeStore());
  const subagentId = computed(() => props.threadId);
  const contextKey = computed(() =>
    buildSubagentContextKey(environmentId(), `pane:${subagentId()}`),
  );

  // Keep the side thread streaming live without switching the main activeThreadId.
  effect(() => {
    const envId = environmentId();
    const subId = subagentId();
    if (envId === null || subId === "") return;
    return props.registry.subscribeSideThread(envId, subId);
  });

  const state = useSubagentStatus(props);
  const { parentTask, threadShell, active, attentionKind, title, pill } = state;
  const isSideChat = computed(
    () =>
      threadShell()?.sideChat === true ||
      (threadShell() === null && props.isSideChatHint === true),
  );
  const sideChatTitle = computed(() => {
    const raw = threadShell()?.title?.trim();
    return raw !== undefined && raw !== "" ? raw : "Side chat";
  });
  const canAddToChat = computed(() => {
    const shell = threadShell();
    return shell !== null && !isSideChatUnused(shell);
  });
  const deleteConfirmOpen = signal(false);
  const deleting = signal(false);
  const sideChatError = signal<string | null>(null);
  const sideCitations = signal<AssistantCitation[]>([]);
  const sideCitationEditorIndex = signal<number | null>(null);
  const sideCitationAnchorBounds = signal<Bounds | null>(null);
  const sideFreshCitationIndex = signal<number | null>(null);
  const sideComposerSendNonce = signal(0);
  const sideRequestedCitation = signal<AssistantCitationJumpRequest | null>(null);
  let sideCitationActivation = 0;
  let lastSeededDraftKey = "";
  let lastSeededCitationKey = "";

  const addSideCitation = (
    citation: AssistantCitation,
    options?: { openComment?: boolean; sourceBounds?: Bounds },
  ) => {
    const serialized = serializeAssistantCitation(citation);
    let targetIdx = 0;
    let insertedNew = false;
    sideCitations.update((prev) => {
      const dupIdx = prev.findIndex((entry) => serializeAssistantCitation(entry) === serialized);
      if (dupIdx !== -1) {
        targetIdx = dupIdx;
        return prev;
      }
      targetIdx = prev.length;
      insertedNew = true;
      return [...prev, citation];
    });
    if (options?.openComment === true) {
      sideFreshCitationIndex.set(insertedNew ? targetIdx : null);
      sideCitationAnchorBounds.set(options.sourceBounds ?? null);
      sideCitationEditorIndex.set(targetIdx);
    }
  };

  effect(() => {
    const envId = environmentId();
    const subId = subagentId();
    const initialDraft = props.initialDraft ?? null;
    const initialCitation = props.initialCitation ?? null;
    if (envId === null || subId === "") return;
    if (initialDraft !== null && initialDraft !== "") {
      const seedKey = `${envId}:${subId}:${initialDraft}`;
      if (seedKey !== lastSeededDraftKey) {
        lastSeededDraftKey = seedKey;
        if (props.registry.getDraft(envId, subId) === "") {
          props.registry.setDraft(envId, subId, initialDraft);
        }
      }
    }
    if (initialCitation !== null) {
      const citKey = `${envId}:${subId}:${serializeAssistantCitation(initialCitation)}`;
      if (citKey !== lastSeededCitationKey) {
        lastSeededCitationKey = citKey;
        addSideCitation(initialCitation);
      }
      props.onInitialDraftConsumed?.();
    } else if (initialDraft !== null && initialDraft !== "") {
      props.onInitialDraftConsumed?.();
    }
  });

  const handleAddToParentChat = () => {
    const shell = threadShell();
    if (shell === null || isSideChatUnused(shell)) return;
    props.onAddToParentChat?.(shell);
  };

  const sideCitationStatuses = computed(() => {
    const statuses: Record<string, ReturnType<typeof resolveAssistantCitationSourceStatus>> = {};
    for (const citation of sideCitations()) {
      const targetStore = props.registry.getStore(citation.environmentId) ?? store();
      const detail = targetStore?.getThreadDetail(citation.threadId) ?? null;
      statuses[serializeAssistantCitation(citation)] = resolveAssistantCitationSourceStatus(
        citation,
        detail?.items ?? [],
        detail?.hasEarlierItems === true,
      );
    }
    return statuses;
  });

  const confirmDeleteSideChat = async () => {
    const envId = environmentId();
    const subId = subagentId();
    if (envId === null || subId === "" || deleting()) return;
    deleting.set(true);
    sideChatError.set(null);
    try {
      const receipt = await props.registry.deleteThread(envId, subId);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "Could not delete the side chat.");
      }
      props.registry.setDraft(envId, subId, "");
      deleteConfirmOpen.set(false);
      props.onDeleted?.(subId);
      props.onClose?.();
    } catch (error) {
      sideChatError.set(describeError(error));
    } finally {
      deleting.set(false);
    }
  };

  const stopTarget = computed<SubagentStopTarget | null>(() =>
    resolveSubagentStopTarget({
      task: parentTask(),
      childThread: threadShell() ?? undefined,
      active: active(),
    }),
  );

  const isStopLocked = computed(() => {
    void trackerVersion();
    const envId = environmentId();
    const target = stopTarget();
    if (target !== null) return tracker().isLocked(envId, target);
    return tracker().isChildLocked(envId, subagentId());
  });

  const showStop = computed(() => stopTarget() !== null || isStopLocked());

  const actionError = computed(() => {
    void trackerVersion();
    return tracker().getContextError(contextKey());
  });

  // Prune accepted stop locks when authoritative store state becomes terminal or advances.
  effect(() => {
    const envId = environmentId();
    const currentStore = store();
    void stopTarget();
    if (envId === null || currentStore === null) return;
    tracker().prune(envId, currentStore);
  });

  const stopSubagent = async () => {
    const envId = environmentId();
    const subId = subagentId();
    const target = stopTarget();
    if (envId === null || target === null) return;
    if (props.registry.activeEnvironmentId() !== envId) return;

    const currentTracker = tracker();
    const reqContextKey = buildSubagentContextKey(envId, `pane:${subId}`);
    const lockKey = currentTracker.begin(envId, target, reqContextKey);
    if (lockKey === null) return;

    try {
      await dispatchChecked(
        props.registry,
        envId,
        buildStopCommand(target, "Stopped from subagent pane."),
      );
      currentTracker.markAccepted(lockKey);
      currentTracker.prune(envId, props.registry.getStore(envId) ?? null);
    } catch (error) {
      currentTracker.markFailed(lockKey, reqContextKey, describeError(error));
    }
  };

  const handleOpenInMainView = () => {
    const envId = environmentId();
    const subId = subagentId();
    if (envId === null || props.registry.activeEnvironmentId() !== envId) return;
    props.onOpenInMainView?.(subId);
  };

  return (
    <View class="h-full min-h-0 flex-col bg-background">
      <If when={isSideChat()}>
        <View
          testID="side-chat-pane-header"
          class="h-9 shrink-0 border-b border-border/60 pr-1.5 pl-3 flex-row items-center gap-1.5"
        >
          <UiIcon name="messageSquare" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {sideChatTitle()}
          </Text>
          <Button
            variant="outline"
            size="xs"
            label="Add to chat"
            disabled={!canAddToChat() || props.onAddToParentChat === undefined}
            accessibilityLabel={
              canAddToChat()
                ? "Adds this side chat to the main thread's next message."
                : "Available after the first message."
            }
            onPress={handleAddToParentChat}
            testID="side-chat-add-to-chat"
            class={`h-6 shrink-0 rounded-md border-border/70 px-2 text-xs font-medium ${FOCUS_RING_CLASS}`}
          />
          <FocusableIconButton
            icon="trash"
            tone="danger"
            disabled={threadShell() === null || deleting()}
            accessibilityLabel="Delete side chat"
            onPress={() => {
              sideChatError.set(null);
              deleteConfirmOpen.set(true);
            }}
            testID="side-chat-delete"
          />
          <If when={props.onClose !== undefined}>
            <FocusableIconButton
              icon="x"
              accessibilityLabel="Close side chat"
              onPress={() => props.onClose?.()}
              testID="side-chat-close"
            />
          </If>
        </View>
      </If>
      <If when={!isSideChat()}>
        {/* SubagentPaneHeader (matching T3 Code SideThreadPane.tsx) */}
        <View class="h-9 shrink-0 border-b border-border/60 pr-1.5 pl-2 flex-row items-center gap-1.5">
          <If when={props.onBackToSubagents !== undefined}>
            <Tooltip
              side="bottom"
              trigger={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  icon="arrow-left"
                  onPress={() => props.onBackToSubagents?.()}
                  accessibilityLabel="Back to subagents"
                  testID="subagent-pane-back"
                  class={`size-6 shrink-0 rounded-md ${FOCUS_RING_CLASS}`}
                />
              }
            >
              <TooltipContent text="Back to subagents" />
            </Tooltip>
          </If>
          <UiIcon
            name={attentionKind() !== null ? "alertCircle" : "bot"}
            class={
              attentionKind() !== null
                ? "size-3.5 shrink-0 tint-amber-600 dark:tint-amber-400"
                : "size-3.5 shrink-0 tint-muted-foreground"
            }
          />
          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {title()}
          </Text>
          <UiBadge label={pill().label} tone={pill().tone} />
          <If when={showStop()}>
            <FocusableIconButton
              icon="square"
              tone="danger"
              disabled={isStopLocked()}
              accessibilityLabel={
                isStopLocked()
                  ? "Stopping subagent"
                  : stopTarget()?.kind === "delegatedTask"
                    ? "Cancel delegated task"
                    : "Stop subagent"
              }
              onPress={() => void stopSubagent()}
              testID="subagent-pane-stop"
            />
          </If>
          <If when={props.onOpenInMainView !== undefined}>
            <FocusableIconButton
              icon="externalLink"
              accessibilityLabel="Open in main view"
              onPress={handleOpenInMainView}
              testID="subagent-open-main"
            />
          </If>
          <If when={props.onClose !== undefined}>
            <FocusableIconButton
              icon="x"
              accessibilityLabel="Close subagent pane"
              onPress={() => props.onClose?.()}
              testID="subagent-pane-close"
            />
          </If>
        </View>
      </If>

      <If when={isSideChat() && sideChatError() !== null}>
        <View class="shrink-0 px-2.5 pt-2" testID="side-chat-pane-error">
          <UiErrorBanner
            message={sideChatError()}
            actionLabel="Dismiss"
            onAction={() => sideChatError.set(null)}
          />
        </View>
      </If>

      <If when={!isSideChat() && actionError() !== null}>
        <View class="shrink-0 px-2.5 pt-2" testID="subagent-pane-error">
          <UiErrorBanner
            message={actionError()}
            actionLabel="Dismiss"
            onAction={() => tracker().clearContextError(contextKey())}
          />
        </View>
      </If>

      <Timeline
        registry={props.registry}
        threadId={subagentId()}
        embedded
        onOpenFile={props.onOpenFile}
        citationEditorOpen={sideCitationEditorIndex() !== null}
        onQuoteCitation={addSideCitation}
        requestedCitation={sideRequestedCitation()}
        onClearRequestedCitation={() => sideRequestedCitation.set(null)}
        onJumpToCitation={(citation) => {
          if (citation.threadId === subagentId()) {
            sideCitationActivation += 1;
            sideRequestedCitation.set({ citation, activation: sideCitationActivation });
          }
        }}
      />
      <If when={!isSideChat()}>
        <StatusStrip state={state} />
      </If>
      <ApprovalBar registry={props.registry} threadId={subagentId()} />
      <If when={sideCitations().length > 0}>
        <PendingAssistantCitationsBar
          citations={sideCitations()}
          sourceStatuses={sideCitationStatuses()}
          activeEditorIndex={sideCitationEditorIndex()}
          activeEditorAnchorBounds={sideCitationAnchorBounds()}
          removeOnCancelIndex={sideFreshCitationIndex()}
          onActiveEditorIndexChange={(idx) => {
            sideCitationEditorIndex.set(idx);
            if (idx === null || idx !== sideFreshCitationIndex()) {
              sideCitationAnchorBounds.set(null);
            }
            if (idx !== sideFreshCitationIndex()) sideFreshCitationIndex.set(null);
          }}
          onJumpToSource={(citation) => {
            if (citation.threadId === subagentId()) {
              sideCitationActivation += 1;
              sideRequestedCitation.set({ citation, activation: sideCitationActivation });
            }
          }}
          onSaveComment={(index, comment) => {
            if (sideFreshCitationIndex() === index) sideFreshCitationIndex.set(null);
            sideCitationAnchorBounds.set(null);
            sideCitations.update((prev) => {
              const target = prev[index];
              if (target === undefined) return prev;
              const next = prev.slice();
              next[index] = withAssistantCitationComment(target, comment);
              return next;
            });
          }}
          onSaveAndSendComment={(index, comment) => {
            if (sideFreshCitationIndex() === index) sideFreshCitationIndex.set(null);
            sideCitationAnchorBounds.set(null);
            sideCitations.update((prev) => {
              const target = prev[index];
              if (target === undefined) return prev;
              const next = prev.slice();
              next[index] = withAssistantCitationComment(target, comment);
              return next;
            });
            sideCitationEditorIndex.set(null);
            sideComposerSendNonce.update((n) => n + 1);
          }}
          onRemove={(index) => {
            sideCitations.update((prev) => prev.filter((_, idx) => idx !== index));
            const openIdx = sideCitationEditorIndex();
            if (openIdx === index) {
              sideCitationEditorIndex.set(null);
              sideCitationAnchorBounds.set(null);
            } else if (openIdx !== null && openIdx > index) {
              sideCitationEditorIndex.set(openIdx - 1);
            }
            const freshIdx = sideFreshCitationIndex();
            if (freshIdx === index) sideFreshCitationIndex.set(null);
            else if (freshIdx !== null && freshIdx > index) sideFreshCitationIndex.set(freshIdx - 1);
          }}
        />
      </If>
      <ChatComposer
        registry={props.registry}
        threadId={subagentId()}
        embedded
        pendingCitations={sideCitations()}
        onCitationsConsumed={(consumed) => {
          const consumedSet = new Set(consumed.map(serializeAssistantCitation));
          sideCitations.update((prev) =>
            prev.filter((entry) => !consumedSet.has(serializeAssistantCitation(entry))),
          );
          sideCitationEditorIndex.set(null);
        }}
        sendRequestNonce={sideComposerSendNonce()}
      />

      <Dialog
        open={deleteConfirmOpen()}
        onOpenChange={(event) => {
          if (!event.open && !deleting()) deleteConfirmOpen.set(false);
        }}
      >
        <DialogContent
          showCloseButton={!deleting()}
          accessibilityLabel="Delete side chat"
          testID="side-chat-delete-dialog"
          class="max-w-sm"
        >
          <DialogHeader>
            <DialogTitle text={`Delete side chat “${sideChatTitle()}”?`} />
            <DialogDescription text="This permanently clears its conversation history." />
          </DialogHeader>
          <UiErrorBanner message={sideChatError()} />
          <DialogFooter>
            <UiButton
              size="sm"
              variant="ghost"
              label="Cancel"
              disabled={deleting()}
              onPress={() => deleteConfirmOpen.set(false)}
            />
            <UiButton
              size="sm"
              variant="danger"
              label={deleting() ? "Deleting…" : "Delete"}
              busy={deleting()}
              disabled={deleting()}
              onPress={() => void confirmDeleteSideChat()}
              testID="side-chat-delete-confirm"
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
