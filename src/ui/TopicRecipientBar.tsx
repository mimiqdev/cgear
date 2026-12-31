// Compact Topic composer recipient switcher bar ("To: [Lead] [All (N)] [@worker] …")
// rendered directly above the composer frame when a Topic Lead has eligible active
// non-blind Workers (Issue #417).

import { computed, Text, View } from "nsh";
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import { cgearChamferStyle } from "./cgearTheme";
import { HoverDropdownMenuTrigger, UiIcon } from "./icons";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_ITEM_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  UiButton,
} from "./primitives";
import { ProviderIcon } from "./ProviderIcon";
import type {
  TopicRecipient,
  TopicRecipientWorkerOption,
} from "./topicRecipientLogic";
import type { ThemeStyle } from "../runtime";

const MAX_INLINE_WORKERS = 3;

export interface TopicRecipientBarProps {
  workers: readonly TopicRecipientWorkerOption[];
  recipient: TopicRecipient;
  themeStyle: ThemeStyle;
  onSelect: (recipient: TopicRecipient) => void;
}

export function TopicRecipientBar(props: TopicRecipientBarProps) {
  const isCGear = computed(() => props.themeStyle === "cgear");
  const pillChamfer = computed(() => cgearChamferStyle(props.themeStyle, 3));

  const inlineWorkers = computed(() => {
    if (props.workers.length <= MAX_INLINE_WORKERS) return props.workers;
    const base = props.workers.slice(0, MAX_INLINE_WORKERS - 1);
    const active = props.recipient;
    if (active.kind === "worker") {
      const selected = props.workers.find((w) => w.threadId === active.threadId);
      if (selected && !base.some((w) => w.threadId === selected.threadId)) {
        return [...base.slice(0, MAX_INLINE_WORKERS - 2), selected];
      }
    }
    return base;
  });

  const overflowWorkers = computed(() => {
    const shown = new Set(inlineWorkers().map((w) => w.threadId));
    return props.workers.filter((w) => !shown.has(w.threadId));
  });

  const pillClass = (selected: boolean) =>
    isCGear()
      ? selected
        ? "h-5 rounded-[2px] border-0 bg-accent px-2 text-[11px] font-medium text-foreground"
        : "h-5 rounded-[2px] border-0 bg-transparent px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      : `${COMPACT_SEGMENT_ITEM_CLASS} ${selected ? COMPACT_SEGMENT_ACTIVE_CLASS : ""}`;

  const workerCount = computed(() => props.workers.length);

  return (
    <View
      testID="topic-recipient-bar"
      class="flex-row flex-wrap items-center gap-1.5 px-0.5"
    >
      <Text class="text-[11px] font-medium text-muted-foreground">To:</Text>
      <View
        class={
          isCGear()
            ? "inline-flex flex-row flex-wrap items-center gap-0.5 rounded-[2px] border border-border/70 bg-muted/40 p-0.5"
            : `${COMPACT_SEGMENT_TRACK_CLASS} flex-wrap`
        }
        style={pillChamfer()}
      >
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiButton
              variant="ghost"
              size="xs"
              selected={props.recipient.kind === "lead"}
              accessibilityLabel="Send to Topic Lead (default)"
              onPress={() => props.onSelect({ kind: "lead" })}
              testID="topic-recipient-lead"
              class={pillClass(props.recipient.kind === "lead")}
            >
              <Text
                class={
                  props.recipient.kind === "lead"
                    ? "text-[11px] font-medium text-foreground"
                    : "text-[11px] font-medium text-muted-foreground"
                }
              >
                Lead
              </Text>
            </UiButton>
          }
        >
          <TooltipContent text="Route to Topic Lead only (default)" />
        </Tooltip>

        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiButton
              variant="ghost"
              size="xs"
              selected={props.recipient.kind === "all"}
              accessibilityLabel={`Broadcast to Lead and ${workerCount()} active non-blind worker${workerCount() === 1 ? "" : "s"}`}
              onPress={() => props.onSelect({ kind: "all" })}
              testID="topic-recipient-all"
              class={pillClass(props.recipient.kind === "all")}
            >
              <Text
                class={
                  props.recipient.kind === "all"
                    ? "text-[11px] font-medium text-foreground tabular-nums"
                    : "text-[11px] font-medium text-muted-foreground tabular-nums"
                }
              >
                {`All (${workerCount()})`}
              </Text>
            </UiButton>
          }
        >
          <TooltipContent
            text={`Broadcast to Lead + ${workerCount()} non-blind worker${workerCount() === 1 ? "" : "s"} (uses auto-turn budget)`}
          />
        </Tooltip>

        <Each of={inlineWorkers()} key={(worker) => worker.threadId}>
          {(worker) => {
            const isSelected = computed(
              () =>
                props.recipient.kind === "worker" &&
                props.recipient.threadId === worker().threadId,
            );
            return (
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <UiButton
                    variant="ghost"
                    size="xs"
                    selected={isSelected()}
                    accessibilityLabel={`Send directly to ${worker().fullTitle}`}
                    onPress={() =>
                      props.onSelect({ kind: "worker", threadId: worker().threadId })
                    }
                    testID={`topic-recipient-worker-${worker().threadId}`}
                    class={`${pillClass(isSelected())} gap-1`}
                  >
                    <If when={worker().isRunning}>
                      <View class="size-1.5 shrink-0 rounded-full bg-primary" />
                    </If>
                    <If when={worker().providerId !== null}>
                      <ProviderIcon provider={worker().providerId ?? undefined} size="xs" />
                    </If>
                    <Text
                      class={
                        isSelected()
                          ? "max-w-[120px] truncate text-[11px] font-medium text-foreground"
                          : "max-w-[120px] truncate text-[11px] font-medium text-muted-foreground"
                      }
                    >
                      {`@${worker().label}`}
                    </Text>
                  </UiButton>
                }
              >
                <TooltipContent text={`Direct message to ${worker().fullTitle}`} />
              </Tooltip>
            );
          }}
        </Each>

        <If when={overflowWorkers().length > 0}>
          <DropdownMenu
            side="top"
            align="start"
            sideOffset={6}
            contentClass="w-56 overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            trigger={
              <HoverDropdownMenuTrigger
                variant="ghost"
                size="sm"
                accessibilityLabel={`More workers (${overflowWorkers().length})`}
                testID="topic-recipient-more"
                class="h-5 shrink-0 flex-row items-center gap-0.5 rounded-[2px] px-1.5 text-[11px] font-medium text-muted-foreground transition hover:bg-accent/50 hover:text-foreground"
              >
                <Text class="text-[11px] font-medium text-muted-foreground tabular-nums">
                  {`+${overflowWorkers().length}`}
                </Text>
                <UiIcon name="chevronDown" class="size-2.5 shrink-0 tint-muted-foreground" />
              </HoverDropdownMenuTrigger>
            }
          >
            <DropdownMenuLabel
              label="Active workers"
              class="px-2 py-1 text-[11px] font-medium text-muted-foreground"
            />
            <Each of={overflowWorkers()} key={(worker) => worker.threadId}>
              {(worker) => (
                <DropdownMenuItem
                  testID={`topic-recipient-overflow-${worker().threadId}`}
                  onSelect={() =>
                    props.onSelect({ kind: "worker", threadId: worker().threadId })
                  }
                  class="flex-row items-center gap-1.5 px-2 py-1.5 text-xs"
                >
                  <If when={worker().isRunning}>
                    <View class="size-1.5 shrink-0 rounded-full bg-primary" />
                  </If>
                  <If when={worker().providerId !== null}>
                    <ProviderIcon provider={worker().providerId ?? undefined} size="xs" />
                  </If>
                  <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                    {`@${worker().label}`}
                  </Text>
                  <If when={worker().fullTitle !== worker().label}>
                    <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground">
                      {worker().fullTitle}
                    </Text>
                  </If>
                </DropdownMenuItem>
              )}
            </Each>
          </DropdownMenu>
        </If>
      </View>
    </View>
  );
}
