import type { Accessor } from "nsh";
import { computed, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Spinner,
  Switch,
  Textarea,
} from "nsh-shadcn";

import type {
  CandidateGroup,
  DelegatedTaskId,
  DelegatedAcceptanceState,
  DelegatedTaskRecord,
  ModelSelection,
  ProjectId,
  ProjectShell,
  RuntimeMode,
  ThreadId,
  TopicLeadMode,
  TopicMemoryEntry,
  TopicMemoryEntryId,
  TopicProjectBinding,
  TopicShell,
  TopicUsageSummaryResponse,
  TurnItemId,
} from "../contracts";
import type { ThemeStyle } from "../runtime";
import { cgearChamferStyle, statusMarkStyle } from "./cgearTheme";
import { TopicArena } from "./TopicArena";
import { DelegatedResultCard } from "./DelegatedResultCard";
import { HoverView, UiIcon, UiIconButton } from "./icons";
import { TimelineMarkdown } from "./MarkdownExtensions";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_ITEM_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  CompactSelect,
  UiButton,
  UiErrorBanner,
} from "./primitives";
import { uiStorage } from "./nshPersistence";
import { mapWorkerStatus } from "./topicDagLogic";
import {
  attentionDismissKey,
  buildAutoTurnBudgetItems,
  handleTopicMarkdownLink,
  isTaskDismissible,
  isWorkerActiveOrNeedsAttention,
  loadDismissedTopicAlerts,
  memoryKindSurfaceClass,
  memoryKindTextClass,
  saveDismissedTopicAlerts,
  stripMarkdownToExcerpt,
} from "./topicOverviewHelpers";
import {
  formatMemoryKindLabel,
  formatRuntimeCeilingLabel,
  isOptimisticLockConflict,
  type LeadModelOption,
} from "./topicUiLogic";
import { computeTopicUsageSummary } from "./topicUsageLogic";
import { formatPercent, formatTokenCount } from "./usageStats";

export interface TopicOverviewSummaryTabProps {
  themeStyle: Accessor<ThemeStyle>;
  wideLayout: Accessor<boolean>;
  topic: Accessor<TopicShell>;

  // Live / attention strip
  leadWaiting: Accessor<boolean>;
  workers: Accessor<readonly DelegatedTaskRecord[]>;
  topicAttentionByThread: Accessor<ReadonlyMap<ThreadId, number>>;
  acceptanceBusyTaskId: Accessor<string | null>;
  onRecordUserAcceptance: (
    task: DelegatedTaskRecord,
    state: Exclude<DelegatedAcceptanceState, "pending">,
  ) => void;
  arenas: Accessor<readonly CandidateGroup[]>;
  onPromote: (groupId: string, winner: DelegatedTaskId) => Promise<void>;
  onOpenWorkerThread?: (threadId: ThreadId, changes?: boolean) => void;
  onOpenLeadMessage?: (itemId: TurnItemId) => void;
  onBackToChat?: () => void;
  onJumpToWorkers: () => void;

  // Topic Brief
  briefEditing: Accessor<boolean>;
  briefDraft: Accessor<string>;
  briefBaseRevision: Accessor<number>;
  briefDirty: Accessor<boolean>;
  briefSaving: Accessor<boolean>;
  briefReloading: Accessor<boolean>;
  briefError: Accessor<string | null>;
  briefRemoteConflict: Accessor<boolean>;
  onDismissBriefError?: () => void;
  onStartEditBrief: () => void;
  onCancelEditBrief: () => void;
  onChangeBriefDraft: (value: string) => void;
  onDiscardBrief: () => void;
  onSaveBrief: () => void;
  onReloadBrief: (mode: "replace" | "rebase") => void;

  // Pinned & active rules
  activeMemories: Accessor<readonly TopicMemoryEntry[]>;
  projectTitleById: Accessor<ReadonlyMap<ProjectId, string>>;
  onJumpToMemory: () => void;
  onSelectMemoryEntry: (entryId: TopicMemoryEntryId) => void;

  // Quick Controls
  scopeBusy: Accessor<boolean>;
  scopeError: Accessor<string | null>;
  onDismissScopeError?: () => void;
  effectiveWorkerCeiling: Accessor<RuntimeMode>;
  sessionCeiling: Accessor<RuntimeMode>;
  allowedCeilings: Accessor<readonly RuntimeMode[]>;
  leadModelOptions: Accessor<readonly LeadModelOption[]>;
  onUpdateTopicSetting: (patch: {
    leadMode?: TopicLeadMode;
    strictEnforcement?: boolean;
    workerRuntimeCeiling?: RuntimeMode;
    automationPaused?: boolean;
    maxAutoTurnsPerHumanTurn?: number;
    defaultModelSelection?: ModelSelection;
    clearDefaultModel?: boolean;
  }) => void;
  onJumpToSettings: () => void;

  // Bound projects compact card
  boundProjects: Accessor<readonly TopicProjectBinding[]>;
  allUserProjects: Accessor<readonly ProjectShell[]>;
  unlinkedProjects: Accessor<readonly ProjectShell[]>;
  linkProjectId: Accessor<string>;
  onChangeLinkProjectId: (value: string) => void;
  onLinkProject: () => void;

  // 7d usage snapshot
  usage7d: Accessor<TopicUsageSummaryResponse | null>;
  usage7dLoading: Accessor<boolean>;
  usage7dError: Accessor<string | null>;
  onDismissUsage7dError?: () => void;
}

export function TopicOverviewSummaryTab(props: TopicOverviewSummaryTabProps) {
  const dismissedByTopic = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const dismissedKeys = computed<ReadonlySet<string>>(() => {
    uiStorage.revision();
    const tid = props.topic().id;
    return dismissedByTopic().get(tid) ?? loadDismissedTopicAlerts(tid);
  });

  const dismissTasks = (tasks: readonly DelegatedTaskRecord[]) => {
    const dismissible = tasks.filter(isTaskDismissible);
    if (dismissible.length === 0) return;
    const tid = props.topic().id;
    const next = new Set(dismissedKeys());
    for (const task of dismissible) {
      next.add(attentionDismissKey(task));
    }
    dismissedByTopic.update((prev) => {
      const copy = new Map(prev);
      copy.set(tid, next);
      return copy;
    });
    saveDismissedTopicAlerts(tid, next);
  };

  const attentionWorkers = computed(() =>
    props.workers().filter((task) => {
      const explicit = props.topicAttentionByThread().get(task.childThreadId) ?? 0;
      if (!isWorkerActiveOrNeedsAttention(task, explicit)) return false;
      if (isTaskDismissible(task) && dismissedKeys().has(attentionDismissKey(task))) {
        return false;
      }
      return true;
    }),
  );

  const dismissibleFailedTasks = computed(() =>
    attentionWorkers().filter((task) => task.status === "failed" && isTaskDismissible(task)),
  );

  const attentionSummary = computed(() => {
    let running = 0;
    let failed = 0;
    let needsAttention = props.leadWaiting() ? 1 : 0;
    for (const task of attentionWorkers()) {
      const explicit = props.topicAttentionByThread().get(task.childThreadId) ?? 0;
      if (
        explicit > 0 ||
        task.hasPendingApproval ||
        task.hasPendingQuestion ||
        task.acceptance?.state === "pending"
      ) {
        if (task.status === "running" || task.status === "queued") {
          running += 1;
        } else {
          needsAttention += 1;
        }
      } else if (task.status === "failed") {
        failed += 1;
      } else if (task.status === "running" || task.status === "queued") {
        running += 1;
      }
    }
    const parts: string[] = [];
    if (running > 0) parts.push(`${running} running`);
    if (needsAttention > 0) parts.push(`${needsAttention} needs attention`);
    if (failed > 0) parts.push(`${failed} failed`);
    return parts.join(" · ") || `${attentionWorkers().length} active`;
  });

  const showLiveStrip = computed(() => props.leadWaiting() || attentionWorkers().length > 0);

  const pendingDecisionTasks = computed(() =>
    attentionWorkers().filter((task) => task.acceptance !== undefined),
  );

  const quickWorkerRows = computed(() =>
    attentionWorkers()
      .filter((task) => task.acceptance === undefined)
      .slice(0, 3),
  );

  const pinnedRules = computed(() => props.activeMemories().slice(0, 5));

  const budgetItems = computed(() =>
    buildAutoTurnBudgetItems(props.topic().maxAutoTurnsPerHumanTurn),
  );

  const currentDefaultModelValue = computed(() => {
    const sel = props.topic().defaultModelSelection;
    if (!sel) return "";
    const match = props
      .leadModelOptions()
      .find((opt) => opt.instanceId === sel.instanceId && opt.modelId === sel.model);
    return match?.value ?? "";
  });

  const usageView7d = computed(() => {
    const raw = props.usage7d();
    return raw === null ? null : computeTopicUsageSummary(raw);
  });

  const leftColumn = (
    <View class="min-w-0 flex flex-col gap-6" style={props.wideLayout() ? { flex: 62 } : undefined}>
      {/* Live / Needs Attention Strip — hidden when completely idle */}
      <If when={showLiveStrip()}>
        <View
          testID="topic-overview-live-strip"
          class="min-w-0 flex flex-col gap-2.5 rounded-md border bg-muted/30 px-3.5 py-3"
          classList={{
            "border-destructive/35": props.leadWaiting(),
            "border-border/50": !props.leadWaiting(),
          }}
        >
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 min-w-0">
              <View
                class="size-2 shrink-0 rounded-full"
                style={statusMarkStyle(props.themeStyle())}
                classList={{
                  "bg-destructive": props.leadWaiting(),
                  "bg-amber-500": !props.leadWaiting(),
                }}
              />
              <Text class="text-[11px] font-semibold uppercase tracking-wider text-foreground">
                Live &amp; Needs Attention
              </Text>
              <Text class="text-[11px] text-muted-foreground tabular-nums">
                {attentionSummary()}
              </Text>
            </View>
            <View class="flex-row items-center gap-1 shrink-0">
              <If when={dismissibleFailedTasks().length > 0}>
                <UiButton
                  variant="ghost"
                  size="xs"
                  label="Clear failed"
                  testID="topic-live-strip-clear-failed"
                  class="text-[11px]"
                  onPress={() => dismissTasks(dismissibleFailedTasks())}
                />
              </If>
              <If when={attentionWorkers().length > 0}>
                <UiButton
                  variant="ghost"
                  size="xs"
                  label="Inspect →"
                  testID="topic-live-strip-inspect"
                  class="text-[11px]"
                  onPress={props.onJumpToWorkers}
                />
              </If>
            </View>
          </View>

          <If when={props.leadWaiting()}>
            <HoverView
              role="button"
              focusable
              testID="topic-live-strip-lead-waiting"
              onPress={() => props.onBackToChat?.()}
              class="flex-row items-center gap-2 py-1.5 rounded px-1 -mx-1 hover:bg-accent/50"
            >
              <View
                class="size-1.5 shrink-0 rounded-full bg-destructive"
                style={statusMarkStyle(props.themeStyle())}
              />
              <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                Lead is awaiting your approval or response
              </Text>
              <Text class="shrink-0 text-[11px] text-destructive">
                Open Lead
              </Text>
              <UiIcon name="chevronRight" class="size-3 shrink-0 tint-muted-foreground/60" />
            </HoverView>
          </If>

          <If when={quickWorkerRows().length > 0}>
            <View class="flex flex-col">
              <Each of={quickWorkerRows()} key={(task) => task.taskId}>
                {(task, idx) => {
                  const status = computed(() => mapWorkerStatus(task().status));
                  const needsYou = computed(
                    () =>
                      (props.topicAttentionByThread().get(task().childThreadId) ?? 0) > 0 ||
                      task().hasPendingApproval ||
                      task().hasPendingQuestion,
                  );
                  return (
                    <View class="flex flex-col">
                      <If when={idx() > 0}>
                        <View class="h-px bg-border/40" />
                      </If>
                      <View class="flex-row items-center gap-1">
                        <HoverView
                          role="button"
                          focusable
                          testID={`topic-live-strip-worker-${task().childThreadId}`}
                          onPress={() =>
                            props.onOpenWorkerThread
                              ? props.onOpenWorkerThread(task().childThreadId)
                              : props.onJumpToWorkers()
                          }
                          class="min-w-0 flex-1 flex-row items-center gap-2 py-1.5 rounded px-1 -mx-1 hover:bg-accent/50"
                        >
                          <View
                            class="size-1.5 shrink-0 rounded-full"
                            style={statusMarkStyle(props.themeStyle())}
                            classList={{
                              "bg-destructive": needsYou() || status() === "failed",
                              "bg-primary": !needsYou() && status() === "running",
                              "bg-muted-foreground/60": !needsYou() && status() !== "running" && status() !== "failed",
                            }}
                          />
                          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                            {task().title || task().role || task().childThreadId}
                          </Text>
                          <Text class="shrink-0 text-[11px] text-muted-foreground">
                            {needsYou() ? "Needs You" : status()}
                          </Text>
                          <UiIcon name="chevronRight" class="size-3 shrink-0 tint-muted-foreground/60" />
                        </HoverView>
                        <If when={isTaskDismissible(task())}>
                          <UiIconButton
                            icon="x"
                            size="xs"
                            accessibilityLabel="Dismiss alert"
                            testID={`topic-live-strip-dismiss-${task().childThreadId}`}
                            onPress={() => dismissTasks([task()])}
                          />
                        </If>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={pendingDecisionTasks().length > 0}>
            <View class="flex flex-col gap-1.5 -ml-4">
              <Each of={pendingDecisionTasks()} key={(task) => task.taskId}>
                {(task) => (
                  <DelegatedResultCard
                    task={task}
                    themeStyle={props.themeStyle}
                    busy={() => props.acceptanceBusyTaskId() !== null}
                    onDecide={(state) => props.onRecordUserAcceptance(task(), state)}
                    onOpenSource={props.onOpenLeadMessage}
                    onDismiss={isTaskDismissible(task()) ? () => dismissTasks([task()]) : undefined}
                  />
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>

      {/* Topic Brief — Markdown rendered by default, Edit toggle */}
      <View
        class="min-w-0 flex flex-col gap-3 border-b border-border/60 pb-6"
        testID="topic-brief-section"
      >
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0">
            <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Topic Brief
            </Text>
            <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
              {`rev ${props.topic().briefRevision}`}
            </Text>
            <If when={props.briefDirty()}>
              <View class="flex-row items-center gap-1" testID="topic-brief-unsaved">
                <View class="size-1.5 rounded-full bg-amber-500" />
                <Text class="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                  Unsaved
                </Text>
              </View>
            </If>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <If when={!props.briefEditing() && !props.briefDirty()}>
              <UiButton
                variant="ghost"
                size="xs"
                leading={<UiIcon name="pencil" class="size-3 shrink-0 tint-muted-foreground" />}
                label="Edit"
                testID="topic-brief-edit"
                onPress={props.onStartEditBrief}
              />
            </If>
            <If when={props.briefEditing() || props.briefDirty()}>
              <UiButton
                variant="ghost"
                size="xs"
                label={props.briefDirty() ? "Discard" : "Cancel"}
                disabled={props.briefSaving() || props.briefReloading()}
                class="text-[11px]"
                testID="topic-brief-cancel"
                onPress={props.briefDirty() ? props.onDiscardBrief : props.onCancelEditBrief}
              />
              <UiButton
                variant={props.briefDirty() ? "primary" : "secondary"}
                size="xs"
                label={props.briefSaving() ? "Saving..." : "Save Brief"}
                disabled={props.briefSaving() || props.briefReloading() || !props.briefDirty()}
                class="px-2.5"
                onPress={props.onSaveBrief}
                testID="topic-brief-save"
              />
            </If>
          </View>
        </View>

        <If when={props.briefRemoteConflict() || props.briefError() !== null}>
          <Alert variant="destructive" class="flex flex-row items-start gap-2">
            <View class="min-w-0 flex-1 flex-col gap-2">
              <AlertDescription
                description={
                  props.briefError() !== null
                    ? isOptimisticLockConflict(props.briefError())
                      ? `Brief revision conflict (${props.briefError()}). Reload latest or rebase your draft onto the latest revision.`
                      : (props.briefError() ?? "")
                    : `Brief was updated remotely (rev ${props.topic().briefRevision} vs draft rev ${props.briefBaseRevision()}). Saving will fail until reloaded or rebased.`
                }
              />
              <If when={props.briefRemoteConflict() || isOptimisticLockConflict(props.briefError())}>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    variant="secondary"
                    size="xs"
                    label={props.briefReloading() ? "Reloading..." : "Reload latest"}
                    disabled={props.briefReloading() || props.briefSaving()}
                    onPress={() => props.onReloadBrief("replace")}
                    testID="topic-brief-reload"
                  />
                  <UiButton
                    variant="ghost"
                    size="xs"
                    label="Keep draft on latest rev"
                    disabled={props.briefReloading() || props.briefSaving()}
                    onPress={() => props.onReloadBrief("rebase")}
                    testID="topic-brief-rebase"
                  />
                </View>
              </If>
            </View>
            <If when={props.briefError() !== null && props.onDismissBriefError !== undefined}>
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Dismiss error"
                testID="topic-brief-error-dismiss"
                class="-my-0.5 -mr-1 shrink-0"
                onPress={() => props.onDismissBriefError?.()}
              />
            </If>
          </Alert>
        </If>

        <If
          when={props.briefEditing() || props.briefDirty()}
          else={
            <View class="min-w-0" testID="topic-brief-rendered">
              <If
                when={props.topic().briefMd.trim() !== ""}
                else={
                  <Text class="py-1 text-xs text-muted-foreground">
                    No Topic Brief written yet. Click Edit to capture goals, scope, and constraints in Markdown.
                  </Text>
                }
              >
                <TimelineMarkdown
                  markdown={props.topic().briefMd}
                  streaming={false}
                  compact
                  onLinkPress={handleTopicMarkdownLink}
                />
              </If>
            </View>
          }
        >
          <Textarea
            class="min-h-40 w-full rounded-lg border border-border/50 bg-muted/25 px-3.5 py-2.5 text-xs md:text-xs font-mono leading-relaxed text-foreground shadow-none transition-colors placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:bg-background focus-visible:ring-1 focus-visible:ring-ring/30 dark:bg-muted/25 dark:focus-visible:bg-background"
            placeholder="Write the authoritative Topic Brief in Markdown..."
            value={props.briefDraft()}
            onChange={({ value }) => props.onChangeBriefDraft(value)}
            testID="topic-brief-textarea"
          />
        </If>
      </View>

      {/* Pinned & Active Rules (Top 5) */}
      <View
        class="min-w-0 flex flex-col gap-2.5"
        testID="topic-pinned-rules-section"
      >
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0">
            <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Pinned &amp; Active Rules
            </Text>
            <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
              {`${props.activeMemories().length}`}
            </Text>
          </View>
          <UiButton
            variant="ghost"
            size="xs"
            label={`Open Memory (${props.activeMemories().length}) →`}
            testID="topic-open-memory-link"
            class="text-[11px]"
            onPress={props.onJumpToMemory}
          />
        </View>

        <If when={pinnedRules().length === 0}>
          <Text class="py-1 text-xs text-muted-foreground">
            No active rules or decisions yet. Open Memory to record durable context.
          </Text>
        </If>

        <If when={pinnedRules().length > 0}>
          <View class="min-w-0 flex flex-col">
            <Each of={pinnedRules()} key={(entry) => entry.id}>
              {(entry, idx) => (
                <View class="min-w-0 flex-col">
                  <If when={idx() > 0}>
                    <View class="h-px bg-border/40" />
                  </If>
                  <HoverView
                    role="button"
                    focusable
                    testID={`topic-pinned-rule-${entry().slug}`}
                    onPress={() => props.onSelectMemoryEntry(entry().id)}
                    class="-mx-2 flex-row items-center gap-2 rounded-md px-2 py-2 transition-colors hover:bg-accent/40"
                  >
                    <View class={`shrink-0 rounded px-1.5 py-0.5 ${memoryKindSurfaceClass(entry().kind)}`}>
                      <Text
                        class={`text-[10px] font-medium leading-none ${memoryKindTextClass(entry().kind)}`}
                      >
                        {formatMemoryKindLabel(entry().kind)}
                      </Text>
                    </View>
                    <If when={entry().locked}>
                      <UiIcon name="lock" class="size-3 shrink-0 tint-muted-foreground" />
                    </If>
                    <Text class="shrink-0 max-w-[160px] truncate font-mono text-xs font-medium text-foreground">
                      {entry().slug}
                    </Text>
                    <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {stripMarkdownToExcerpt(entry().content)}
                    </Text>
                    <Text class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/70">
                      {`rev ${entry().revision}`}
                    </Text>
                  </HoverView>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );

  const rightColumn = (
    <View class="min-w-0 flex flex-col gap-6" style={props.wideLayout() ? { flex: 38 } : undefined}>
      {/* Quick Controls */}
      <View
        class="min-w-0 flex flex-col gap-3 border-b border-border/60 pb-5"
        testID="topic-quick-controls"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Quick Controls
          </Text>
          <UiButton
            variant="ghost"
            size="xs"
            label="All Settings →"
            testID="topic-quick-all-settings"
            class="text-[11px]"
            onPress={props.onJumpToSettings}
          />
        </View>

        <If when={props.scopeError() !== null}>
          <UiErrorBanner
            message={props.scopeError()}
            onDismiss={props.onDismissScopeError}
            dismissTestID="topic-scope-error-dismiss"
          />
        </If>

        {/* Lead Mode segmented toggle */}
        <View class="flex-row items-center justify-between gap-3 py-0.5">
          <Text class="text-xs text-foreground">Lead Mode</Text>
          <View
            style={cgearChamferStyle(props.themeStyle(), 5)}
            class={
              props.themeStyle() === "cgear"
                ? COMPACT_SEGMENT_TRACK_CLASS.replace("rounded-md", "rounded-none")
                : COMPACT_SEGMENT_TRACK_CLASS
            }
          >
            <UiButton
              variant="ghost"
              size="xs"
              chamferPx={props.themeStyle() === "cgear" ? 4 : undefined}
              selected={props.topic().leadMode === "read_only"}
              label="Read-only"
              disabled={props.scopeBusy()}
              testID="topic-quick-lead-mode-read_only"
              class={COMPACT_SEGMENT_ITEM_CLASS}
              classList={{
                [COMPACT_SEGMENT_ACTIVE_CLASS]: props.topic().leadMode === "read_only",
              }}
              onPress={() => {
                if (props.topic().leadMode !== "read_only") {
                  props.onUpdateTopicSetting({ leadMode: "read_only" });
                }
              }}
            />
            <UiButton
              variant="ghost"
              size="xs"
              chamferPx={props.themeStyle() === "cgear" ? 4 : undefined}
              selected={props.topic().leadMode === "full"}
              label="Full"
              disabled={props.scopeBusy()}
              testID="topic-quick-lead-mode-full"
              class={COMPACT_SEGMENT_ITEM_CLASS}
              classList={{
                [COMPACT_SEGMENT_ACTIVE_CLASS]: props.topic().leadMode === "full",
              }}
              onPress={() => {
                if (props.topic().leadMode !== "full") {
                  props.onUpdateTopicSetting({ leadMode: "full" });
                }
              }}
            />
          </View>
        </View>

        <View class="h-px bg-border/40" />

        {/* Worker Ceiling */}
        <View class="flex-col gap-1 py-0.5">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-xs text-foreground">Worker Ceiling</Text>
            <CompactSelect
              size="sm"
              class="w-36"
              value={props.effectiveWorkerCeiling()}
              disabled={props.scopeBusy()}
              testID="topic-quick-worker-ceiling"
              onValueChange={({ value }) => {
                if (value) {
                  props.onUpdateTopicSetting({ workerRuntimeCeiling: value as RuntimeMode });
                }
              }}
              items={props.allowedCeilings().map((mode) => ({
                value: mode,
                title: formatRuntimeCeilingLabel(mode),
              }))}
            />
          </View>
          <If when={props.effectiveWorkerCeiling() !== props.topic().workerRuntimeCeiling}>
            <Text class="text-[11px] text-muted-foreground">
              {`Capped by session ceiling (${formatRuntimeCeilingLabel(props.sessionCeiling())}).`}
            </Text>
          </If>
        </View>

        <View class="h-px bg-border/40" />

        {/* Auto-advance Budget */}
        <View class="flex-row items-center justify-between gap-3 py-0.5">
          <Text class="text-xs text-foreground">Auto-advance Budget</Text>
          <CompactSelect
            size="sm"
            class="w-36"
            value={String(props.topic().maxAutoTurnsPerHumanTurn)}
            disabled={props.scopeBusy()}
            testID="topic-quick-auto-budget"
            onValueChange={({ value }) => {
              const parsed = Number.parseInt(value ?? "", 10);
              if (Number.isFinite(parsed) && parsed > 0) {
                props.onUpdateTopicSetting({ maxAutoTurnsPerHumanTurn: parsed });
              }
            }}
            items={budgetItems()}
          />
        </View>

        <View class="h-px bg-border/40" />

        {/* Pause Automation */}
        <View class="flex-row items-center justify-between gap-3 py-0.5">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs text-foreground">Pause Automation</Text>
            <If when={props.topic().automationPaused && props.topic().automationPauseReason === "auto_turn_budget"}>
              <Text class="text-[11px] text-amber-700 dark:text-amber-400">
                Paused at auto-turn budget
              </Text>
            </If>
          </View>
          <Switch
            checked={props.topic().automationPaused}
            disabled={props.scopeBusy()}
            testID="topic-quick-automation-paused"
            onCheckedChange={({ checked }) =>
              props.onUpdateTopicSetting({ automationPaused: checked })
            }
          />
        </View>

        {/* Default Lead Model (when eligible models are loaded) */}
        <If when={props.leadModelOptions().length > 0}>
          <View class="h-px bg-border/40" />
          <View class="flex-row items-center justify-between gap-3 py-0.5">
            <Text class="text-xs text-foreground">Default Lead Model</Text>
            <CompactSelect
              size="sm"
              class="w-40"
              value={currentDefaultModelValue()}
              disabled={props.scopeBusy()}
              testID="topic-quick-default-model"
              onValueChange={({ value }) => {
                if (!value) {
                  props.onUpdateTopicSetting({ clearDefaultModel: true });
                  return;
                }
                const opt = props.leadModelOptions().find((o) => o.value === value);
                if (opt) {
                  props.onUpdateTopicSetting({
                    defaultModelSelection: {
                      instanceId: opt.instanceId,
                      model: opt.modelId,
                      options: [],
                    },
                  });
                }
              }}
              items={[
                { value: "", title: "Provider default" },
                ...props.leadModelOptions().map((opt) => ({
                  value: opt.value,
                  title: opt.title,
                })),
              ]}
            />
          </View>
        </If>
      </View>

      {/* Bound Projects — compact list + quick + Bind */}
      <View
        class="min-w-0 flex flex-col gap-2.5 border-b border-border/60 pb-5"
        testID="topic-overview-projects-card"
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Bound Projects
            </Text>
            <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
              {`${props.boundProjects().length}`}
            </Text>
          </View>
        </View>

        <If when={props.boundProjects().length === 0}>
          <Text class="text-xs text-muted-foreground">
            No projects bound yet.
          </Text>
        </If>

        <If when={props.boundProjects().length > 0}>
          <View class="flex flex-col">
            <Each of={props.boundProjects()} key={(b) => b.projectId}>
              {(binding, idx) => {
                const projTitle = computed(
                  () =>
                    props.allUserProjects().find((p) => p.id === binding().projectId)?.title ??
                    binding().projectId,
                );
                return (
                  <View class="flex flex-col">
                    <If when={idx() > 0}>
                      <View class="h-px bg-border/40" />
                    </If>
                    <View class="flex-row items-center gap-2 py-1.5 min-w-0">
                      <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                      <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                        {projTitle()}
                      </Text>
                      <If when={binding().note.trim() !== ""}>
                        <Text class="shrink-0 max-w-[100px] truncate text-[11px] text-muted-foreground">
                          {binding().note}
                        </Text>
                      </If>
                      <If when={binding().isPrimary}>
                        <View class="shrink-0 rounded bg-primary/10 px-1.5 py-0.5">
                          <Text class="text-[10px] font-medium leading-none text-primary">
                            Primary
                          </Text>
                        </View>
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={props.unlinkedProjects().length > 0}>
          <View class="flex-row items-center gap-1.5 pt-0.5">
            <CompactSelect
              size="sm"
              class="min-w-0 flex-1"
              value={props.linkProjectId()}
              testID="topic-quick-bind-select"
              onValueChange={({ value }) => props.onChangeLinkProjectId(value ?? "")}
              items={[
                { value: "", title: "Select project..." },
                ...props.unlinkedProjects().map((p) => ({ value: p.id, title: p.title })),
              ]}
            />
            <UiButton
              variant="secondary"
              size="xs"
              label="+ Bind"
              disabled={props.scopeBusy() || !props.linkProjectId()}
              class="h-7 px-2.5"
              testID="topic-quick-bind-button"
              onPress={props.onLinkProject}
            />
          </View>
        </If>
      </View>

      {/* Usage Snapshot (7d) */}
      <View
        class="min-w-0 flex flex-col gap-2.5"
        testID="topic-overview-usage-snapshot"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Usage Snapshot (7d)
          </Text>
          <UiButton
            variant="ghost"
            size="xs"
            label="Breakdown →"
            testID="topic-usage-snapshot-breakdown"
            class="text-[11px]"
            onPress={props.onJumpToWorkers}
          />
        </View>

        <If when={props.usage7dLoading() && props.usage7d() === null}>
          <View class="flex-row items-center gap-2 py-1">
            <Spinner class="size-3" />
            <Text class="text-xs text-muted-foreground">Loading 7d usage…</Text>
          </View>
        </If>

        <If when={props.usage7dError() !== null && props.usage7d() === null}>
          <UiErrorBanner
            tone="warning"
            message={props.usage7dError()}
            onDismiss={props.onDismissUsage7dError}
            dismissTestID="topic-usage7d-error-dismiss"
          />
        </If>

        <If when={props.usage7d() !== null && usageView7d() !== null}>
          {() => {
            const raw = () => props.usage7d()!;
            const v = () => usageView7d()!;
            const hasTokens = () => v().totalTokens > 0;
            const leadGrow = () => Math.max(0, v().leadShare * 100);
            const workerGrow = () => Math.max(0, v().workerShare * 100);
            return (
              <View class="flex flex-col gap-2.5">
                <View class="flex-row items-baseline justify-between gap-2">
                  <Text
                    testID="topic-usage-snapshot-total"
                    class="font-mono text-lg font-semibold tracking-tight tabular-nums text-foreground"
                  >
                    {v().hasAnyKnownUsage ? formatTokenCount(v().totalTokens) : "—"}
                  </Text>
                  <Text class="text-[11px] text-muted-foreground tabular-nums">
                    {`${raw().totals.runCount} known runs${
                      raw().unknownRuns.total > 0 ? ` · ${raw().unknownRuns.total} unknown` : ""
                    }`}
                  </Text>
                </View>

                <View class="h-2 w-full flex-row overflow-hidden rounded-full bg-muted/60">
                  <If when={hasTokens()}>
                    <If when={leadGrow() > 0}>
                      <View class="h-full bg-primary" style={{ flexGrow: leadGrow() }} />
                    </If>
                    <If when={workerGrow() > 0}>
                      <View class="h-full bg-sky-500" style={{ flexGrow: workerGrow() }} />
                    </If>
                  </If>
                </View>

                <View class="flex-row items-center justify-between gap-2 text-[11px]">
                  <View class="flex-row items-center gap-1.5">
                    <View class="size-2 rounded-full bg-primary" />
                    <Text class="text-[11px] text-foreground tabular-nums">
                      {`Lead ${formatTokenCount(v().leadTokens)}`}
                    </Text>
                    <If when={hasTokens()}>
                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                        {formatPercent(v().leadShare)}
                      </Text>
                    </If>
                  </View>
                  <View class="flex-row items-center gap-1.5">
                    <View class="size-2 rounded-full bg-sky-500" />
                    <Text class="text-[11px] text-foreground tabular-nums">
                      {`Workers ${formatTokenCount(v().workerTokens)}`}
                    </Text>
                    <If when={hasTokens()}>
                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                        {formatPercent(v().workerShare)}
                      </Text>
                    </If>
                  </View>
                </View>
              </View>
            );
          }}
        </If>
      </View>
    </View>
  );

  return (
    <View
      testID="topic-overview-summary-tab"
      class="mx-auto w-full max-w-5xl px-6 py-6"
    >
      <Each of={props.arenas()} key={(group) => group.groupId}>
        {(group) => (
          <TopicArena group={group()} onPromote={props.onPromote} onInspect={props.onOpenWorkerThread} />
        )}
      </Each>
      <If
        when={props.wideLayout()}
        else={
          <View class="flex flex-col gap-6">
            {leftColumn}
            {rightColumn}
          </View>
        }
      >
        <View class="flex-row items-start gap-8">
          {leftColumn}
          {rightColumn}
        </View>
      </If>
    </View>
  );
}
