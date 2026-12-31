import type { Accessor } from "nsh";
import { computed, signal, Text, View } from "nsh";
import { Badge } from "nsh-shadcn";

import type {
  DelegatedAcceptanceState,
  DelegatedTaskRecord,
  ThreadId,
  TurnItemId,
} from "../contracts";
import type { ThemeStyle } from "../runtime";
import { cgearChamferStyle, statusMarkStyle } from "./cgearTheme";
import { DelegatedResultCard } from "./DelegatedResultCard";
import { UiIcon, HoverView } from "./icons";
import { ProviderIcon } from "./ProviderIcon";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_ITEM_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  SOFT_DANGER_BADGE_CLASS,
  UiButton,
} from "./primitives";
import {
  displayWorkerRole,
  mapWorkerStatus,
  shouldShowStatusPill,
  type TopicDagNode,
  type TopicWorkerWaveGroup,
} from "./topicDagLogic";
import { isWorkerActiveOrNeedsAttention } from "./topicOverviewHelpers";

export interface TopicOverviewWorkersSectionProps {
  themeStyle: Accessor<ThemeStyle>;
  workers: Accessor<readonly DelegatedTaskRecord[]>;
  workersViewMode: Accessor<"list" | "dag">;
  onChangeViewMode: (mode: "list" | "dag") => void;
  workerWaveGroups: Accessor<{ lead: TopicDagNode | null; waves: TopicWorkerWaveGroup[] }>;
  showSecondaryMeta: Accessor<boolean>;
  multiRepoProjectTitleByThread: Accessor<ReadonlyMap<ThreadId, string>>;
  providerDriversByInstanceId?: Accessor<ReadonlyMap<string, string>>;
  topicAttentionByThread: Accessor<ReadonlyMap<ThreadId, number>>;
  acceptanceBusyTaskId: Accessor<string | null>;
  onRecordUserAcceptance: (
    task: DelegatedTaskRecord,
    state: Exclude<DelegatedAcceptanceState, "pending">,
  ) => void;
  onOpenWorkerThread?: (threadId: ThreadId) => void;
  onBackToChat?: () => void;
  onOpenLeadMessage?: (itemId: TurnItemId) => void;
}

export function TopicOverviewWorkersSection(props: TopicOverviewWorkersSectionProps) {
  const completedExpanded = signal(false);

  const workerAttnCount = (task: DelegatedTaskRecord): number => {
    const explicit = props.topicAttentionByThread().get(task.childThreadId) ?? 0;
    if (explicit > 0) return explicit;
    return task.hasPendingApproval || task.hasPendingQuestion ? 1 : 0;
  };

  const activeWorkers = computed(() =>
    props.workers().filter((task) => isWorkerActiveOrNeedsAttention(task, workerAttnCount(task))),
  );

  const completedWorkers = computed(() =>
    props.workers().filter((task) => !isWorkerActiveOrNeedsAttention(task, workerAttnCount(task))),
  );

  const showCompletedRows = computed(
    () => activeWorkers().length === 0 || completedExpanded(),
  );

  const renderWorkerRow = (task: Accessor<DelegatedTaskRecord>, idx: Accessor<number>) => {
    const status = computed(() => mapWorkerStatus(task().status));
    const attnCount = computed(() => workerAttnCount(task()));
    const needsYou = computed(() => attnCount() > 0);
    const roleLabel = computed(() => displayWorkerRole(task().role));
    const projectTitle = computed(() =>
      props.multiRepoProjectTitleByThread().get(task().childThreadId),
    );
    const workerProvider = computed(() => {
      const instanceId = task().modelSelection?.instanceId;
      if (!instanceId) return undefined;
      return props.providerDriversByInstanceId?.().get(instanceId) ?? instanceId;
    });
    const showStatus = computed(() => shouldShowStatusPill(status(), needsYou()));
    return (
      <View class="min-w-0 flex-col">
        <If when={idx() > 0}>
          <View class="mx-2 h-px bg-border/40" />
        </If>
        <View
          testID={`topic-worker-row-${task().childThreadId}`}
          role="button"
          focusable
          onPress={() => props.onOpenWorkerThread?.(task().childThreadId)}
          class="group min-w-0 w-full flex-row items-center gap-2 overflow-hidden rounded-md px-2.5 py-2 hover:bg-accent/50"
          classList={{
            "bg-destructive/10 hover:bg-destructive/15": needsYou(),
            "bg-accent/40": !needsYou() && status() === "running",
          }}
        >
          <View
            class="size-2 shrink-0 rounded-full"
            style={statusMarkStyle(props.themeStyle())}
            classList={{
              "bg-destructive": needsYou() || status() === "failed",
              "bg-primary": !needsYou() && status() === "running",
              "bg-emerald-500/70": !needsYou() && status() === "completed",
            }}
          />
          <If when={workerProvider() !== undefined}>
            <ProviderIcon provider={workerProvider()} size="xs" />
          </If>
          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {task().title || task().role || task().childThreadId}
          </Text>
          <View class="shrink-0 flex-row items-center gap-2">
            <If when={props.showSecondaryMeta() && roleLabel() !== null}>
              <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground">
                {roleLabel() ?? ""}
              </Text>
            </If>
            <If when={props.showSecondaryMeta() && projectTitle() !== undefined}>
              <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground/80">
                {projectTitle() ?? ""}
              </Text>
            </If>
            <If when={showStatus()}>
              <Badge
                variant={needsYou() || status() === "failed" ? "outline" : "default"}
                class={needsYou() || status() === "failed" ? SOFT_DANGER_BADGE_CLASS : undefined}
                label={needsYou() ? `Needs You (${attnCount()})` : status()}
              />
            </If>
            <UiIcon
              name="chevronRight"
              class="size-3 shrink-0 tint-muted-foreground/60"
            />
          </View>
        </View>
        <DelegatedResultCard
          task={task}
          themeStyle={props.themeStyle}
          busy={() => props.acceptanceBusyTaskId() !== null}
          onDecide={(state) => props.onRecordUserAcceptance(task(), state)}
          onOpenSource={props.onOpenLeadMessage}
        />
      </View>
    );
  };

  const renderDagNode = (node: TopicDagNode) => {
    const roleLabel = displayWorkerRole(node.role);
    const showStatus = shouldShowStatusPill(node.status, node.needsYou);
    const isLead = node.kind === "lead";
    return (
      <View
        role="button"
        focusable
        testID={`topic-dag-node-${node.threadId}`}
        onPress={() => {
          if (isLead) {
            props.onBackToChat?.();
          } else {
            props.onOpenWorkerThread?.(node.threadId);
          }
        }}
        class="group min-w-0 w-full flex-row items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 hover:bg-accent/50"
        classList={{
          "bg-destructive/10 hover:bg-destructive/15": node.needsYou,
          "bg-accent/40": !node.needsYou && node.status === "running",
        }}
      >
        <If when={!isLead}>
          <View
            class="size-2 shrink-0 rounded-full"
            style={statusMarkStyle(props.themeStyle())}
            classList={{
              "bg-destructive": node.needsYou || node.status === "failed",
              "bg-primary": !node.needsYou && node.status === "running",
              "bg-emerald-500/70": !node.needsYou && node.status === "completed",
              "bg-muted-foreground/50": !node.needsYou && node.status === "idle",
            }}
          />
        </If>
        <If when={node.providerId !== undefined}>
          <ProviderIcon provider={node.providerId} size="xs" />
        </If>
        <Text
          testID={`topic-dag-node-title-${node.threadId}`}
          class="min-w-0 flex-1 truncate text-xs text-foreground"
          classList={{
            "font-semibold": isLead,
            "font-medium": !isLead,
          }}
        >
          {node.label}
        </Text>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={props.showSecondaryMeta() && roleLabel !== null}>
            <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground">
              {roleLabel ?? ""}
            </Text>
          </If>
          <If when={props.showSecondaryMeta() && node.projectTitle !== undefined}>
            <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground/80">
              {node.projectTitle ?? ""}
            </Text>
          </If>
          <If when={showStatus}>
            <View testID={`topic-dag-node-badge-${node.threadId}`} class="shrink-0">
              <Badge
                variant={node.needsYou || node.status === "failed" ? "outline" : "default"}
                class={
                  node.needsYou || node.status === "failed" ? SOFT_DANGER_BADGE_CLASS : undefined
                }
                label={node.needsYou ? `Needs You (${node.attentionCount})` : node.status}
              />
            </View>
          </If>
        </View>
      </View>
    );
  };

  return (
    <View
      class="min-w-0 flex flex-col gap-3 border-b border-border/60 pb-6"
      testID="topic-workers-section"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Workers
          </Text>
          <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
            {`${props.workers().length}`}
          </Text>
        </View>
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
            selected={props.workersViewMode() === "list"}
            label="List"
            testID="topic-workers-view-list"
            class={COMPACT_SEGMENT_ITEM_CLASS}
            classList={{
              [COMPACT_SEGMENT_ACTIVE_CLASS]: props.workersViewMode() === "list",
            }}
            onPress={() => props.onChangeViewMode("list")}
          />
          <UiButton
            variant="ghost"
            size="xs"
            chamferPx={props.themeStyle() === "cgear" ? 4 : undefined}
            selected={props.workersViewMode() === "dag"}
            label="Graph"
            testID="topic-workers-view-dag"
            class={COMPACT_SEGMENT_ITEM_CLASS}
            classList={{
              [COMPACT_SEGMENT_ACTIVE_CLASS]: props.workersViewMode() === "dag",
            }}
            onPress={() => props.onChangeViewMode("dag")}
          />
        </View>
      </View>

      <If when={props.workersViewMode() === "list"}>
        <View class="min-w-0 flex flex-col gap-3" testID="topic-workers-list">
          <If when={props.workers().length === 0}>
            <Text class="py-1.5 text-xs text-muted-foreground">
              No delegated Workers yet. Ask the Lead Coordinator in Chat to delegate implementation or research tasks.
            </Text>
          </If>

          <If when={activeWorkers().length > 0}>
            <View class="min-w-0 flex flex-col" testID="topic-workers-active-list">
              <Each of={activeWorkers()} key={(task) => task.taskId}>
                {(task, idx) => renderWorkerRow(task, idx)}
              </Each>
            </View>
          </If>

          <If when={completedWorkers().length > 0}>
            <View class="min-w-0 flex flex-col gap-1" testID="topic-workers-completed-section">
              <If when={activeWorkers().length > 0}>
                <HoverView
                  role="button"
                  focusable
                  testID="topic-workers-completed-toggle"
                  onPress={() => completedExpanded.set(!completedExpanded())}
                  class="flex-row items-center gap-1.5 self-start rounded px-1.5 py-1 hover:bg-accent/40"
                >
                  <UiIcon
                    name={showCompletedRows() ? "chevronDown" : "chevronRight"}
                    class="size-3 shrink-0 tint-muted-foreground"
                  />
                  <Text class="text-[11px] font-medium text-muted-foreground">
                    {`Historical (${completedWorkers().length})`}
                  </Text>
                </HoverView>
              </If>
              <If when={showCompletedRows()}>
                <View class="min-w-0 flex flex-col" testID="topic-workers-completed-list">
                  <Each of={completedWorkers()} key={(task) => task.taskId}>
                    {(task, idx) => renderWorkerRow(task, idx)}
                  </Each>
                </View>
              </If>
            </View>
          </If>
        </View>
      </If>

      <If when={props.workersViewMode() === "dag"}>
        <View testID="topic-workers-dag" class="min-w-0 w-full flex flex-col overflow-hidden">
          <If when={props.workerWaveGroups().lead !== null}>
            {() => {
              const lead = () => props.workerWaveGroups().lead!;
              const hasWaves = () => props.workerWaveGroups().waves.length > 0;
              return (
                <View class="min-w-0 w-full flex-row items-stretch">
                  <View class="relative w-[21px] shrink-0">
                    <If when={hasWaves()}>
                      <View
                        class="absolute bottom-0 w-px bg-border"
                        style={{ left: 10, top: 14 }}
                        testID="topic-dag-connector-lead-spine"
                      />
                    </If>
                    <View
                      class="absolute size-[9px] rounded-full"
                      style={{ left: 6, top: 9, ...statusMarkStyle(props.themeStyle()) }}
                      classList={{
                        "bg-destructive": lead().needsYou || lead().status === "failed",
                        "bg-primary": !lead().needsYou && lead().status === "running",
                        "bg-muted-foreground/50":
                          !lead().needsYou &&
                          lead().status !== "running" &&
                          lead().status !== "failed",
                      }}
                    />
                  </View>
                  <View class="min-w-0 flex-1 pb-1">{renderDagNode(lead())}</View>
                </View>
              );
            }}
          </If>

          <If when={props.workerWaveGroups().waves.length === 0}>
            <Text class="pl-7 pt-1 text-xs text-muted-foreground">
              No delegated Workers yet. Ask the Lead Coordinator in Chat to delegate implementation or research tasks.
            </Text>
          </If>

          <Each of={props.workerWaveGroups().waves} key={(wave) => `wave-${wave.index}`}>
            {(wave, waveIdx) => {
              const isLast = () => waveIdx() === props.workerWaveGroups().waves.length - 1;
              return (
                <View
                  class="min-w-0 w-full flex-row items-stretch"
                  testID={`topic-dag-wave-${wave().index}`}
                >
                  {/* Main continuous vertical spine + overlaid junction dot + horizontal elbow */}
                  <View
                    class="relative w-[21px] shrink-0"
                    testID={`topic-dag-connector-junction-${wave().index}`}
                  >
                    <View
                      class="absolute top-0 w-px bg-border"
                      style={isLast() ? { left: 10, height: 14 } : { left: 10, bottom: 0 }}
                      testID={`topic-dag-connector-spine-${wave().index}`}
                    />
                    <View
                      class="absolute right-0 h-px bg-border"
                      style={{ left: 10, top: 13 }}
                      testID={`topic-dag-connector-elbow-${wave().index}`}
                    />
                    <View
                      class="absolute size-[7px] rounded-full bg-border"
                      style={{ left: 7, top: 10 }}
                      testID={`topic-dag-connector-dot-${wave().index}`}
                    />
                  </View>

                  {/* Sequential single worker */}
                  <If when={wave().layout === "single"}>
                    <View class="min-w-0 flex-1 pb-0.5">{renderDagNode(wave().nodes[0]!)}</View>
                  </If>

                  {/* Parallel fork (2-3 siblings on wide viewports): horizontal branch bar into columns */}
                  <If when={wave().layout === "columns"}>
                    <View
                      class="min-w-0 flex-1 flex-row items-start pb-1"
                      testID={`topic-dag-connector-fork-${wave().index}`}
                    >
                      <Each of={wave().nodes} key={(node) => node.id}>
                        {(node, siblingIdx) => {
                          const hasNext = () => siblingIdx() < wave().nodes.length - 1;
                          return (
                            <View class="min-w-0 flex-1 flex-col">
                              <View class="relative w-full" style={{ height: 24 }}>
                                <View
                                  class="absolute left-0 h-px bg-border"
                                  style={{ top: 13, width: 12 }}
                                  testID={
                                    siblingIdx() === 0
                                      ? `topic-dag-connector-fork-bar-${wave().index}`
                                      : undefined
                                  }
                                />
                                <If when={hasNext()}>
                                  <View
                                    class="absolute right-0 h-px bg-border"
                                    style={{ left: 12, top: 13 }}
                                  />
                                </If>
                                <View
                                  class="absolute bottom-0 w-px bg-border"
                                  style={{ left: 11, top: 14 }}
                                />
                              </View>
                              <View class="min-w-0 w-full" classList={{ "pr-2": hasNext() }}>
                                {renderDagNode(node())}
                              </View>
                            </View>
                          );
                        }}
                      </Each>
                    </View>
                  </If>

                  {/* Parallel fork (narrow viewports or 4+ siblings): vertical sub-rail to preserve title width */}
                  <If when={wave().layout === "rail"}>
                    <View
                      class="min-w-0 flex-1 flex-col pb-1"
                      testID={`topic-dag-connector-fork-${wave().index}`}
                    >
                      <Each of={wave().nodes} key={(node) => node.id}>
                        {(node, siblingIdx) => {
                          const hasPrev = () => siblingIdx() > 0;
                          const hasNext = () => siblingIdx() < wave().nodes.length - 1;
                          return (
                            <View class="min-w-0 w-full flex-row items-stretch">
                              <View class="relative w-3 shrink-0">
                                <If when={hasPrev() || hasNext()}>
                                  <View
                                    class="absolute w-px bg-border"
                                    style={
                                      !hasPrev()
                                        ? { left: 0, top: 13, bottom: 0 }
                                        : hasNext()
                                          ? { left: 0, top: 0, bottom: 0 }
                                          : { left: 0, top: 0, height: 14 }
                                    }
                                  />
                                </If>
                                <View
                                  class="absolute left-0 right-0 h-px bg-border"
                                  style={{ top: 13 }}
                                  testID={
                                    siblingIdx() === 0
                                      ? `topic-dag-connector-rail-arm-${wave().index}`
                                      : undefined
                                  }
                                />
                              </View>
                              <View class="min-w-0 flex-1 pb-0.5 pl-0.5">
                                {renderDagNode(node())}
                              </View>
                            </View>
                          );
                        }}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
