import type { Accessor, JSX } from "nsh";
import { cleanup, computed, createMotion, effect, reduceMotion, Text, View } from "nsh";

import type { ThemeStyle } from "../runtime";
import { statusMarkStyle } from "./cgearTheme";
import { ICON_MOTION_SPECS } from "./iconMotion";
import { UiTooltip } from "./primitives";
import { resolveTopicLeadStatus, type TopicLeadMeta } from "./sidebarListRows";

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

export interface TopicStatusIndicatorProps {
  meta: Accessor<TopicLeadMeta>;
  /** Draws the dot as a hexagon under the C-Gear theme. */
  themeStyle?: ThemeStyle;
  testID?: string;
}

/**
 * Semantic live status indicator for Topic Lead rows (`Running` / `Waiting` / `Paused` / `Idle`),
 * replacing ephemeral chat timestamps. Pulses only while running and respects `reduceMotion()`.
 */
export function TopicStatusIndicator(props: TopicStatusIndicatorProps) {
  const status = computed(() => resolveTopicLeadStatus(props.meta()));
  const dotMotion = createMotion();

  effect(() => {
    const running = status().kind === "running";
    if (!running || reduceMotion()) {
      dotMotion.stop();
      dotMotion.opacity.set(1);
      return;
    }
    void dotMotion.play(ICON_MOTION_SPECS.pulse);
  });

  cleanup(() => {
    dotMotion.stop();
  });

  return (
    <UiTooltip
      text={status().tooltip}
      side="top"
      trigger={
        <View
          testID={props.testID ?? `topic-status-${props.meta().topic.id}`}
          accessible={true}
          role="status"
          accessibilityLabel={status().accessibilityLabel}
          class="shrink-0 flex-row items-center gap-1"
        >
          <View
            importantForAccessibility="no"
            class={`size-1.5 shrink-0 rounded-full ${status().dotClass}`}
            style={[dotMotion.style, statusMarkStyle(props.themeStyle ?? "clean", 8)]}
          />
          <Text class={`shrink-0 text-[11px] font-medium ${status().textClass}`}>
            {status().label}
          </Text>
        </View>
      }
    />
  );
}
