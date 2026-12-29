import type { Accessor, JSX } from "nsh";
import { cleanup, computed, createMotion, effect, reduceMotion, Text, View } from "nsh";

import type { ThemeStyle } from "../runtime";
import { statusMarkStyle } from "./cgearTheme";
import { ICON_MOTION_SPECS, resolveChevronRotateDeg } from "./iconMotion";
import { UiIcon } from "./icons";
import { UiTooltip } from "./primitives";
import { resolveTopicLeadStatus, type TopicLeadMeta } from "./sidebarListRows";

export interface SidebarSectionHeaderProps {
  testID: string;
  toggleTestID: string;
  label: string;
  count: Accessor<number>;
  collapsed: Accessor<boolean>;
  recycleKey: string;
  onToggle: () => void;
  children?: JSX.Element;
}

/**
 * Shared collapsible section header for top-level sidebar groups (`TOPICS`, `THREADS`).
 * Keeps the toggle chevron at `x = 14px`, title rail at `x = 36px`, and right-edge padding identical.
 */
export function SidebarSectionHeader(props: SidebarSectionHeaderProps) {
  return (
    <View
      testID={props.testID}
      class="flex-row items-center justify-between pl-1.5 pr-0.5 py-1"
    >
      <View
        role="button"
        focusable
        onPress={props.onToggle}
        accessibilityLabel={
          props.collapsed()
            ? `Expand ${props.label.toLowerCase()} section`
            : `Collapse ${props.label.toLowerCase()} section`
        }
        accessibilityState={{ expanded: !props.collapsed() }}
        class="flex-row items-center gap-1.5"
        testID={props.toggleTestID}
      >
        <View class="size-4 shrink-0 items-center justify-center">
          <UiIcon
            name="chevronRight"
            rotateDeg={() => resolveChevronRotateDeg(!props.collapsed())}
            recycleKey={() => props.recycleKey}
            class="size-3 shrink-0 tint-muted-foreground"
          />
        </View>
        <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {props.label}
        </Text>
        <If when={props.count() > 0}>
          <Text class="text-[11px] text-muted-foreground/80">
            {`${props.count()}`}
          </Text>
        </If>
      </View>
      <View class="flex-row items-center gap-1">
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
