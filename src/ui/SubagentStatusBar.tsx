import { computed, Text, View } from "nsh";
import { Badge, Tooltip, TooltipContent } from "nsh-shadcn";

import { UiIcon } from "./icons";
import { UiBadge, UiButton } from "./primitives";
import { ProviderIcon } from "./ProviderIcon";
import {
  buildSubagentStatusAnnouncement,
  type OpenParentAction,
  type SubagentAttentionKind,
  type SubagentDisplayStatus,
} from "./subagents";
import type { Tone } from "./logic";

export interface SubagentStatusBarProps {
  readonly title: string;
  readonly modelLabel: string | null;
  readonly effortLabel: string | null;
  readonly providerLabel?: string | null;
  readonly provider?: string | null;
  readonly status: SubagentDisplayStatus;
  readonly progressLabel: string;
  readonly tone: Tone;
  readonly attentionKind: SubagentAttentionKind;
  readonly elapsed: string | null;
  readonly wakePolicyLabel?: string | null;
  readonly deliveryNote?: string | null;
  readonly openParentAction: OpenParentAction | null;
  readonly onOpenParent?: () => void;
}

/**
 * Compact subagent metadata bar shown above ApprovalBar / ChatComposer in SideThreadPane.
 * Adapted from upstream T3 Code `ProviderSubagentBar.tsx` + `ReadOnlyComposerBar.tsx`
 * without hiding C-Gear's interactive composer or competing with ApprovalBar.
 */
export function SubagentStatusBar(props: SubagentStatusBarProps) {
  const announcement = computed(() =>
    buildSubagentStatusAnnouncement({
      title: props.title,
      modelLabel: props.modelLabel,
      effortLabel: props.effortLabel,
      progressLabel: props.progressLabel,
      elapsed: props.elapsed,
    }),
  );

  const openParentDisabled = computed(
    () => props.openParentAction?.mode === "already-active",
  );
  const openParentLabel = computed(() =>
    openParentDisabled() ? "Parent active" : "Open parent",
  );
  const openParentA11yLabel = computed(() =>
    openParentDisabled()
      ? "Parent thread is already open in main view"
      : "Open parent thread in main view",
  );

  return (
    <View
      testID="subagent-status-bar"
      accessibilityLabel={announcement()}
      class="shrink-0 flex-row flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-2.5 py-1"
    >
      <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
        <If
          when={props.attentionKind !== null}
          else={
            <If
              when={Boolean(props.provider)}
              else={<UiIcon name="bot" class="size-3.5 shrink-0 tint-muted-foreground" />}
            >
              <ProviderIcon provider={props.provider} size="xs" />
            </If>
          }
        >
          <UiIcon
            name="alertCircle"
            class="size-3.5 shrink-0 tint-amber-600 dark:tint-amber-400"
          />
        </If>
        <If when={props.modelLabel !== null}>
          <Text
            testID="subagent-status-model"
            class="min-w-0 max-w-44 truncate text-xs font-medium text-foreground"
          >
            {props.modelLabel}
          </Text>
        </If>
        <If when={props.effortLabel !== null}>
          <Text
            testID="subagent-status-effort"
            class="shrink-0 text-[11px] text-muted-foreground"
          >
            {props.effortLabel}
          </Text>
        </If>
        <If when={props.providerLabel !== null && props.providerLabel !== undefined && props.providerLabel !== ""}>
          <Text class="shrink-0 text-[11px] text-muted-foreground/75">
            {props.providerLabel}
          </Text>
        </If>
        <UiBadge
          label={props.progressLabel}
          tone={props.tone}
          testID="subagent-status-badge"
        />
        <If when={props.elapsed !== null}>
          <Text
            testID="subagent-status-elapsed"
            class="shrink-0 text-[11px] font-mono tabular-nums text-muted-foreground"
          >
            {props.elapsed}
          </Text>
        </If>
        <If when={props.wakePolicyLabel !== null && props.wakePolicyLabel !== undefined}>
          <Badge
            variant="secondary"
            label={props.wakePolicyLabel!}
            class="h-4 px-1.5 py-0 text-[10px] font-medium"
          />
        </If>
        <If when={props.deliveryNote !== null && props.deliveryNote !== undefined}>
          <Text class="shrink-0 text-[11px] text-muted-foreground">
            {props.deliveryNote}
          </Text>
        </If>
      </View>

      <If when={props.openParentAction !== null}>
        <Tooltip
          side="top"
          trigger={
            <UiButton
              variant="secondary"
              size="xs"
              label={openParentLabel()}
              disabled={openParentDisabled()}
              accessibilityLabel={openParentA11yLabel()}
              leading={<Text class="text-xs leading-none text-muted-foreground">↖</Text>}
              onPress={() => {
                if (!openParentDisabled()) {
                  props.onOpenParent?.();
                }
              }}
              testID="subagent-open-parent"
              class="gap-1 px-2"
            />
          }
        >
          <TooltipContent text={openParentA11yLabel()} />
        </Tooltip>
      </If>
    </View>
  );
}
