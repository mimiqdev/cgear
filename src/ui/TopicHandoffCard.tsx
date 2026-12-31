import type { Accessor } from "nsh";
import { computed, Text, View } from "nsh";

import { activeThemeStyle, cgearChamferStyle } from "./cgearTheme";
import { UiIcon, type IconName } from "./icons";
import { UiBadge, UiButton } from "./primitives";
import {
  formatDeliverableAttribution,
  type TopicHandoffCardModel,
} from "./topicHandoffLogic";

export interface TopicHandoffCardProps {
  card: Accessor<TopicHandoffCardModel>;
  highlighted: Accessor<boolean>;
  searchMatch: Accessor<boolean>;
  activeSearchMatch: Accessor<boolean>;
  canJump: Accessor<boolean>;
  onJump: () => void;
}

function cardIconName(kind: TopicHandoffCardModel["kind"]): IconName {
  switch (kind) {
    case "topic_handoff_outgoing":
      return "arrowRight";
    case "topic_handoff_incoming":
      return "arrowRightLeft";
    case "topic_handoff_reply":
      return "checkCircle";
  }
}

function cardAccentClass(kind: TopicHandoffCardModel["kind"]): string {
  switch (kind) {
    case "topic_handoff_outgoing":
      return "border-border/80 bg-card/90";
    case "topic_handoff_incoming":
      return "border-amber-500/40 bg-amber-500/5";
    case "topic_handoff_reply":
      return "border-emerald-500/40 bg-emerald-500/5";
  }
}

function iconTintClass(kind: TopicHandoffCardModel["kind"]): string {
  switch (kind) {
    case "topic_handoff_outgoing":
      return "size-3.5 shrink-0 tint-primary";
    case "topic_handoff_incoming":
      return "size-3.5 shrink-0 tint-amber-500";
    case "topic_handoff_reply":
      return "size-3.5 shrink-0 tint-emerald-500";
  }
}

export function TopicHandoffCard(props: TopicHandoffCardProps) {
  const c = props.card;
  const iconName = computed(() => cardIconName(c().kind));
  const accentClass = computed(() => cardAccentClass(c().kind));
  const iconTint = computed(() => iconTintClass(c().kind));

  return (
    <View
      testID={`topic-handoff-card-${c().itemId}`}
      style={cgearChamferStyle(activeThemeStyle(), 8)}
      class={`flex-col gap-2 border px-3 py-2.5 ${activeThemeStyle() === "cgear" ? "rounded-none" : "rounded-lg"} ${accentClass()}`}
      classList={{
        "ring-1 ring-amber-500/50":
          !props.highlighted() && props.searchMatch() && !props.activeSearchMatch(),
        "ring-2 ring-primary/60": props.highlighted() || props.activeSearchMatch(),
      }}
    >
      {/* Directional header */}
      <View class="flex-row items-center justify-between gap-2 min-w-0">
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
          <UiIcon name={iconName()} class={iconTint()} />
          <Text
            testID={`topic-handoff-header-${c().itemId}`}
            class="min-w-0 truncate text-xs font-semibold text-foreground"
          >
            {c().headerTitle}
          </Text>
          <UiBadge
            label={c().statusBadge.label}
            tone={c().statusBadge.tone}
            testID={`topic-handoff-status-${c().itemId}`}
          />
          <UiBadge
            label={c().directionBadge.label}
            tone={c().directionBadge.tone}
          />
        </View>
        <If when={props.canJump()}>
          <UiButton
            variant="ghost"
            size="xs"
            label={c().jumpLabel}
            trailing={<UiIcon name="externalLink" class="size-3 shrink-0 tint-muted-foreground" />}
            testID={`topic-handoff-jump-${c().itemId}`}
            onPress={() => props.onJump()}
          />
        </If>
      </View>

      {/* Provenance row */}
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="font-mono text-[10px] text-muted-foreground/80">
          {`handoff: ${c().handoffId}`}
        </Text>
        <If when={c().kind === "topic_handoff_incoming"}>
          <Text class="font-mono text-[10px] text-muted-foreground/80">
            {`source: ${c().sourceTopicId}`}
          </Text>
        </If>
        <If when={c().senderAgent !== undefined}>
          <Text class="font-mono text-[10px] text-muted-foreground/80">
            {`sender: ${c().senderAgent ?? ""}`}
          </Text>
        </If>
        <If when={c().hopDepth !== undefined}>
          <Text class="font-mono text-[10px] text-muted-foreground/80">
            {`hop: ${c().hopDepth ?? 1}`}
          </Text>
        </If>
      </View>

      {/* Task brief / reply summary */}
      <View class="flex-col gap-0.5">
        <Text class="text-[10px] font-medium uppercase tracking-wider text-muted-foreground/75">
          {c().bodyLabel}
        </Text>
        <Text
          testID={`topic-handoff-body-${c().itemId}`}
          class="text-xs leading-relaxed text-foreground/95"
        >
          {c().bodyText}
        </Text>
      </View>

      {/* Expected output (outgoing / incoming) */}
      <If when={(c().expectedOutput ?? "").trim() !== ""}>
        <View class="flex-col gap-0.5 rounded border border-border/50 bg-background/50 px-2 py-1.5">
          <Text class="text-[10px] font-medium uppercase tracking-wider text-muted-foreground/75">
            Expected output
          </Text>
          <Text class="text-xs text-foreground/85">{c().expectedOutput ?? ""}</Text>
        </View>
      </If>

      {/* Deliverables with provenance attribution (reply) */}
      <If when={c().deliverables.length > 0}>
        <View class="flex-col gap-1 border-t border-border/50 pt-1.5">
          <Text class="text-[10px] font-medium uppercase tracking-wider text-muted-foreground/75">
            Deliverables
          </Text>
          <Each of={c().deliverables} key={(d) => `${d.label}\0${d.reference}`}>
            {(d) => (
              <View class="flex-row items-center justify-between gap-2 min-w-0">
                <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                  <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
                  <Text class="truncate text-xs font-medium text-foreground">
                    {d().label}
                  </Text>
                  <Text class="min-w-0 truncate font-mono text-[10px] text-muted-foreground">
                    {d().reference}
                  </Text>
                </View>
                <Text class="shrink-0 text-[10px] text-muted-foreground/80">
                  {formatDeliverableAttribution(d(), c().sourceTopicTitle)}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Truncation / acceptance note */}
      <If when={c().truncated || c().acceptanceRequired}>
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={c().truncated}>
            <Text class="text-[10px] text-muted-foreground/80">
              {c().totalBytes !== undefined
                ? `Summary truncated from ${c().totalBytes} bytes.`
                : "Summary truncated."}
            </Text>
          </If>
          <If when={c().acceptanceRequired}>
            <Text
              testID={`topic-handoff-acceptance-note-${c().itemId}`}
              class="text-[10px] font-medium text-amber-600 dark:text-amber-400"
            >
              Delivery recorded — human acceptance is still required.
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
