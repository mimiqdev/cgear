import type { Accessor } from "nsh";
import { computed, signal, Text, View } from "nsh";

import type { DelegatedAcceptanceState, DelegatedTaskRecord, TurnItemId } from "../contracts";
import type { ThemeStyle } from "../runtime";
import { activeThemeStyle, cgearChamferFrameStyles } from "./cgearTheme";
import {
  type EvidenceRow,
  hasResultCardDetails,
  resultCardView,
  summarizeResultCardDetails,
} from "./delegatedResultLogic";
import { HoverView, UiIcon, UiIconButton } from "./icons";
import { UiButton } from "./primitives";

const ROW_ICON: Record<EvidenceRow["state"], "check" | "x" | "minus" | "alertTriangle"> = {
  ok: "check",
  missing: "x",
  failed: "alertTriangle",
  unknown: "minus",
};

const ROW_TINT: Record<EvidenceRow["state"], string> = {
  ok: "tint-emerald-600 dark:tint-emerald-400",
  missing: "tint-destructive",
  failed: "tint-destructive",
  unknown: "tint-muted-foreground/70",
};

/**
 * Compact outcome / evidence / remaining-decision card for one delegated task with an
 * acceptance policy, so the result can be judged before opening the Worker transcript.
 */
export function DelegatedResultCard(props: {
  task: () => DelegatedTaskRecord;
  busy: () => boolean;
  onDecide: (state: Exclude<DelegatedAcceptanceState, "pending">) => void;
  /** Opens the Lead thread at the user message a requirement was quoted from. */
  onOpenSource?: (itemId: TurnItemId) => void;
  /** Initial expanded state for detail rows (defaults to collapsed). */
  defaultExpanded?: boolean;
  /** Optional dismiss handler for stale/non-active result cards. */
  onDismiss?: () => void;
  /** Optional explicit theme style (defaults to mirrored app theme style). */
  themeStyle?: Accessor<ThemeStyle>;
}) {
  const expanded = signal(props.defaultExpanded === true);
  const view = computed(() => resultCardView(props.task()));
  const testID = computed(() => `topic-worker-result-${props.task().childThreadId}`);
  const effectiveThemeStyle = () => props.themeStyle?.() ?? activeThemeStyle();
  const isCGear = () => effectiveThemeStyle() === "cgear";
  return (
    <If when={view() !== null}>
      {() => {
        const v = computed(() => view()!);
        const hasDetails = computed(() => hasResultCardDetails(v()));
        const detailSummary = computed(() => summarizeResultCardDetails(v()));
        return (
          <View
            testID={testID()}
            style={cgearChamferFrameStyles(effectiveThemeStyle(), 8).outer}
            class={
              isCGear()
                ? "ml-6 mr-2 mb-2 flex min-w-0 flex-col gap-1.5 rounded-none border bg-muted/35 px-3 py-2.5"
                : "ml-6 mr-2 mb-2 flex min-w-0 flex-col gap-1.5 rounded-md border bg-muted/35 px-3 py-2.5"
            }
            classList={{
              "border-border/50": v().tone === "neutral",
              "border-emerald-500/35": v().tone === "success",
              "border-amber-500/40": v().tone === "warning",
              "border-destructive/40": v().tone === "destructive",
            }}
          >
            <View class="min-w-0 flex-row flex-wrap items-center gap-x-2 gap-y-1">
              <Text
                testID={`${testID()}-headline`}
                class="min-w-0 flex-1 truncate text-xs font-medium"
                classList={{
                  "text-foreground": v().tone === "neutral" || v().tone === "success",
                  "text-amber-700 dark:text-amber-400": v().tone === "warning",
                  "text-destructive": v().tone === "destructive",
                }}
              >
                {v().headline}
              </Text>
              <View class="shrink-0 flex-row items-center gap-1.5">
                <If when={v().revision !== null}>
                  <Text class="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {`rev ${v().revision ?? ""}`}
                  </Text>
                </If>
                <If when={v().reworkLabel !== null}>
                  <Text
                    testID={`${testID()}-rework`}
                    class="shrink-0 text-[11px] tabular-nums text-muted-foreground"
                  >
                    {v().reworkLabel ?? ""}
                  </Text>
                </If>
                <If when={detailSummary() !== null}>
                  <Text
                    testID={`${testID()}-summary`}
                    class="shrink-0 text-[11px] tabular-nums text-muted-foreground"
                  >
                    {detailSummary() ?? ""}
                  </Text>
                </If>
                <If when={hasDetails()}>
                  <UiButton
                    variant="ghost"
                    size="xs"
                    label="Details"
                    expanded={expanded()}
                    leading={
                      <UiIcon
                        name={expanded() ? "chevronDown" : "chevronRight"}
                        class="size-3 shrink-0 tint-muted-foreground"
                      />
                    }
                    testID={`${testID()}-details-toggle`}
                    class="px-1.5 text-[11px]"
                    onPress={() => expanded.set(!expanded())}
                  />
                </If>
                <If when={props.onDismiss !== undefined}>
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Dismiss result"
                    testID={`${testID()}-dismiss`}
                    onPress={() => props.onDismiss?.()}
                  />
                </If>
              </View>
            </View>

            <If when={v().outcome !== null}>
              <Text class="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                {v().outcome ?? ""}
              </Text>
            </If>
            <If when={v().reworkReason !== null}>
              <Text
                testID={`${testID()}-rework-reason`}
                class="text-[11px] leading-snug text-destructive"
              >
                {v().reworkReason ?? ""}
              </Text>
            </If>

            <If when={expanded() && hasDetails()}>
              <View class="flex min-w-0 flex-col gap-1.5 pt-0.5" testID={`${testID()}-details`}>
                <If when={v().requirements.length > 0}>
                  <View class="flex min-w-0 flex-col gap-1" testID={`${testID()}-requirements`}>
                    <Each of={v().requirements} key={(row) => `${row.sourceItemId ?? "lead"}:${row.text}`}>
                      {(row) => (
                        <View class="min-w-0 flex-col">
                          <Text class="line-clamp-2 text-[11px] leading-snug text-foreground">
                            {`“${row().text}”`}
                          </Text>
                          <If when={row().sourceItemId === null || props.onOpenSource === undefined}>
                            <Text class="text-[11px] text-muted-foreground">{row().origin}</Text>
                          </If>
                          <If when={row().sourceItemId !== null && props.onOpenSource !== undefined}>
                            <HoverView
                              role="button"
                              focusable
                              accessibilityLabel={`${row().origin}: open the message`}
                              testID={`${testID()}-source-${row().sourceItemId ?? ""}`}
                              class="self-start flex-row items-center gap-0.5 rounded-sm"
                              onPress={() => {
                                const itemId = row().sourceItemId;
                                if (itemId !== null) props.onOpenSource?.(itemId);
                              }}
                            >
                              <Text class="text-[11px] text-muted-foreground underline hover:text-foreground">
                                {row().origin}
                              </Text>
                              <UiIcon name="chevronRight" class="size-3 tint-muted-foreground/70" />
                            </HoverView>
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
                <If when={v().waiver !== null}>
                  <View class="flex min-w-0 flex-col gap-0.5" testID={`${testID()}-waiver`}>
                    <Text class="text-[11px] text-amber-700 dark:text-amber-400">
                      {`Waived by the Lead: ${v().waiver?.reason ?? ""}`}
                    </Text>
                    <Each of={v().waiver?.lines ?? []} key={(line) => line}>
                      {(line) => (
                        <Text class="line-clamp-1 text-[11px] text-muted-foreground line-through">
                          {line()}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>

                <If when={v().evidence.length > 0}>
                  <View class="flex min-w-0 flex-col gap-0.5" testID={`${testID()}-evidence`}>
                    <Each of={v().evidence} key={(row) => `${row.kind}:${row.label}`}>
                      {(row) => (
                        <View class="min-w-0 flex-row items-center gap-1.5">
                          <UiIcon
                            name={ROW_ICON[row().state]}
                            class={`size-3 shrink-0 ${ROW_TINT[row().state]}`}
                          />
                          <Text class="min-w-0 truncate font-mono text-[11px] text-foreground">
                            {row().label}
                          </Text>
                          <If when={row().detail !== null}>
                            <Text class="shrink-0 text-[11px] text-muted-foreground">
                              {row().detail ?? ""}
                            </Text>
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>

                <If when={v().notChecked !== null}>
                  <Text class="text-[11px] text-muted-foreground">
                    {`Not checked: ${v().notChecked ?? ""}`}
                  </Text>
                </If>
                <If when={v().unverified.length > 0}>
                  <Text class="text-[11px] text-muted-foreground">
                    {`Unverified: ${v().unverified.join("; ")}`}
                  </Text>
                </If>
                <If when={v().missing.length > 0}>
                  <View class="flex min-w-0 flex-col gap-0.5" testID={`${testID()}-missing`}>
                    <Each of={v().missing} key={(item) => item}>
                      {(item) => <Text class="text-[11px] text-destructive">{item()}</Text>}
                    </Each>
                  </View>
                </If>
                <If when={v().note !== null}>
                  <Text class="text-[11px] text-foreground">{`“${v().note ?? ""}”`}</Text>
                </If>
              </View>
            </If>

            <If when={v().userDecision !== null}>
              <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                <UiButton
                  size="xs"
                  variant="success"
                  label="Accept"
                  testID={`${testID()}-accept`}
                  class="text-[11px]"
                  disabled={props.busy() || !(v().userDecision?.canAccept ?? false)}
                  onPress={() => props.onDecide("accepted")}
                />
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Request changes"
                  testID={`${testID()}-changes`}
                  class="text-[11px]"
                  disabled={props.busy()}
                  onPress={() => props.onDecide("changes_requested")}
                />
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Mark blocked"
                  testID={`${testID()}-blocked`}
                  class="text-[11px]"
                  disabled={props.busy()}
                  onPress={() => props.onDecide("blocked")}
                />
              </View>
            </If>
          </View>
        );
      }}
    </If>
  );
}
