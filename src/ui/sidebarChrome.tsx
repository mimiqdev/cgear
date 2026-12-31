import type { Accessor, JSX } from "nsh";
import { cleanup, computed, createMotion, effect, Image, reduceMotion, Text, View } from "nsh";

import type { ThemeStyle } from "../runtime";
import { statusMarkStyle } from "./cgearTheme";
import { UiTooltip } from "./primitives";
import { resolveTopicLeadStatus, type TopicLeadMeta } from "./sidebarListRows";
import { formatTopicElapsed } from "./sidebarTopicRuntime";
import { ACTIVITY_RING_SVG, RING_SPIN_SPEC } from "./ThreadActivityIndicator";

export interface SidebarSectionHeaderProps {
  testID: string;
  ruleTestID?: string;
  label: string;
  count: Accessor<number>;
  /** Extra top breathing space for secondary zone dividers (e.g. `THREADS`). */
  topSpacing?: boolean;
  children?: JSX.Element;
}

/**
 * Non-collapsible Region Rule divider for top-level sidebar zones (`TOPICS`, `THREADS`).
 * Keeps the label left-aligned at `x = 14px` (matching the Topic chevron rail) with a
 * hairline rule separating it from the right-aligned section actions.
 */
export function SidebarSectionHeader(props: SidebarSectionHeaderProps) {
  return (
    <View
      testID={props.testID}
      class="flex-row items-center gap-2 pl-1.5 pr-0.5 py-1"
      classList={{ "pt-2.5": props.topSpacing === true }}
    >
      <Text class="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80">
        {props.count() > 0 ? `${props.label} · ${props.count()}` : props.label}
      </Text>
      <View
        testID={props.ruleTestID}
        importantForAccessibility="no"
        class="flex-1 h-px bg-border/50"
      />
      <View class="shrink-0 flex-row items-center gap-1">
        {props.children}
      </View>
    </View>
  );
}

interface TopicElapsedTextProps {
  topicId: Accessor<string>;
  startedAtMs: Accessor<number | null>;
  elapsedNowMs: Accessor<number>;
  textClass: Accessor<string>;
}

/** Isolated text leaf so 1s elapsed ticks never recompute the row or sidebar tree. */
function TopicElapsedText(props: TopicElapsedTextProps) {
  const elapsed = computed(() =>
    formatTopicElapsed(props.startedAtMs(), props.elapsedNowMs()),
  );
  return (
    <If
      when={elapsed()}
      else={
        <Text class={`shrink-0 text-[11px] font-medium ${props.textClass()}`}>
          Running
        </Text>
      }
    >
      {(text) => (
        <Text
          testID={`topic-elapsed-${props.topicId()}`}
          class={`shrink-0 text-[11px] font-medium tabular-nums ${props.textClass()}`}
        >
          {text()}
        </Text>
      )}
    </If>
  );
}

export interface TopicStatusIndicatorProps {
  meta: Accessor<TopicLeadMeta>;
  /** Draws the dot as a hexagon under the C-Gear theme. */
  themeStyle?: ThemeStyle;
  /** Shared 1s clock signal read only by the elapsed-time text leaf. */
  elapsedNowMs?: Accessor<number>;
  testID?: string;
}

/**
 * Semantic live status indicator for Topic Lead rows (`Running` + elapsed / `Waiting` / `Paused` / `Idle`),
 * replacing ephemeral chat timestamps. Spins only while running and respects `reduceMotion()`.
 */
export function TopicStatusIndicator(props: TopicStatusIndicatorProps) {
  const status = computed(() => resolveTopicLeadStatus(props.meta()));
  const isRunning = computed(() => status().kind === "running");
  const topicId = computed(() => props.meta().topic.id);
  const startedAtMs = computed(() => props.meta().runningStartedAtMs);
  const textClass = computed(() => status().textClass);
  const elapsedNowMs = () => props.elapsedNowMs?.() ?? Date.now();
  const ringMotion = createMotion();

  effect(() => {
    if (!isRunning() || reduceMotion()) {
      ringMotion.stop();
      ringMotion.rotate.set(0);
      return;
    }
    void ringMotion.play(RING_SPIN_SPEC);
  });

  cleanup(() => {
    ringMotion.stop();
  });

  return (
    <UiTooltip
      text={status().tooltip}
      side="top"
      trigger={
        <View
          testID={props.testID ?? `topic-status-${topicId()}`}
          accessible={true}
          role="status"
          accessibilityLabel={status().accessibilityLabel}
          class="shrink-0 flex-row items-center gap-1"
        >
          <If
            when={isRunning()}
            else={
              <View
                importantForAccessibility="no"
                class={`size-1.5 shrink-0 rounded-full ${status().dotClass}`}
                style={statusMarkStyle(props.themeStyle ?? "clean", 8)}
              />
            }
          >
            <Image
              src={ACTIVITY_RING_SVG}
              importantForAccessibility="no"
              class="size-3 shrink-0 tint-emerald-600 dark:tint-emerald-400"
              style={ringMotion.style}
            />
          </If>
          <If
            when={isRunning()}
            else={
              <Text class={`shrink-0 text-[11px] font-medium ${textClass()}`}>
                {status().label}
              </Text>
            }
          >
            <TopicElapsedText
              topicId={topicId}
              startedAtMs={startedAtMs}
              elapsedNowMs={elapsedNowMs}
              textClass={textClass}
            />
          </If>
        </View>
      }
    />
  );
}
