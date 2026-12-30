import { computed, Scroll, Text, View } from "nsh";
import {
  Popover,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type { ThemeStyle } from "../runtime";
import { UiIcon, UiIconButton, HoverView } from "./icons";
import {
  terminalContextChipLabel,
  terminalContextChipRangeLabel,
  terminalContextPreviewText,
  type TerminalContextChip,
} from "./terminalContextChips";

export interface TerminalContextInlineChipProps {
  chip: TerminalContextChip;
  onRemove: (chipId: string) => void;
  themeStyle?: ThemeStyle;
}

/**
 * Removable inline pill for captured terminal output attached to the composer.
 * Clicking the chip label opens a scrollable preview popover; hover shows a
 * compact snippet tooltip; the sibling `×` button removes the chip cleanly.
 */
export function TerminalContextInlineChip(props: TerminalContextInlineChipProps) {
  const isCGear = computed(() => props.themeStyle === "cgear");
  const label = computed(() => terminalContextChipLabel(props.chip));
  const rangeLabel = computed(() => terminalContextChipRangeLabel(props.chip));
  const preview = computed(() => terminalContextPreviewText(props.chip));

  return (
    <View
      testID={`terminal-context-chip-${props.chip.id}`}
      class={
        isCGear()
          ? "max-w-72 flex-row items-center gap-0.5 rounded-[2px] border border-border/85 bg-muted/50 py-0.5 pl-1.5 pr-0.5"
          : "max-w-72 flex-row items-center gap-0.5 rounded-md border border-border/70 bg-muted/50 py-0.5 pl-1.5 pr-0.5"
      }
    >
      <Popover
        side="top"
        align="start"
        class="w-96 max-w-full p-0"
        trigger={
          <HoverView
            role="button"
            focusable
            accessibilityLabel={`Terminal output ${label()}. Press to inspect.`}
            class={
              isCGear()
                ? "min-w-0 flex-1 flex-row items-center gap-1.5 rounded-[2px] px-0.5 py-0.5 hover:bg-accent/60"
                : "min-w-0 flex-1 flex-row items-center gap-1.5 rounded px-0.5 py-0.5 hover:bg-accent/60"
            }
          >
            <Tooltip
              side="top"
              delayDuration={350}
              trigger={
                <View class="min-w-0 flex-row items-center gap-1.5">
                  <UiIcon
                    name="terminal"
                    class="size-3 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                  />
                  <Text class="min-w-0 truncate text-xs font-medium text-foreground">
                    {label()}
                  </Text>
                </View>
              }
            >
              <TooltipContent text={preview()} />
            </Tooltip>
          </HoverView>
        }
      >
        <View class="overflow-hidden rounded-md bg-popover">
          <View class="flex-row items-center gap-2 border-b border-border/70 px-3 py-2">
            <UiIcon
              name="terminal"
              class="size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400"
            />
            <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {props.chip.terminalLabel}
            </Text>
            <Text class="shrink-0 font-mono text-[11px] text-muted-foreground">
              {rangeLabel()}
            </Text>
          </View>
          <Scroll style={{ maxHeight: 260 }} class="w-full" contentClass="p-3">
            <Text class="font-mono text-xs leading-relaxed text-foreground">
              {props.chip.text}
            </Text>
          </Scroll>
        </View>
      </Popover>

      <UiIconButton
        icon="x"
        size="xs"
        accessibilityLabel={`Remove terminal context ${props.chip.terminalLabel}`}
        onPress={() => props.onRemove(props.chip.id)}
        testID={`terminal-context-remove-${props.chip.id}`}
      />
    </View>
  );
}
