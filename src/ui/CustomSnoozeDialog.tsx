import type { InputRef, ViewRef } from "nsh";
import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";

import { UiIcon, UiIconButton } from "./icons";
import { UiButton } from "./primitives";
import {
  addLocalDays,
  formatSnoozeWakeDateTime,
  localSnoozeDate,
  localSnoozeTime,
  pickSnoozePreset,
  resolveSnoozePresets,
  validateCustomSnooze,
  type SnoozeDurationUnit,
  type SnoozePreset,
} from "./sidebarSnooze";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/CustomSnoozeDialog.tsx
// - apps/web/src/components/Sidebar.snooze.ts
//
// Device-local only: reminds the user that snoozes live in NSH Storage on this
// device and do not sync to the server.

export type SnoozeDialogInitialView = "presets" | "custom";

export interface SnoozeDialogProps {
  open: boolean;
  initialView: SnoozeDialogInitialView;
  targetCount: number;
  targetLabel: string;
  currentSnoozedUntil: string | null;
  nowMs: number;
  onClose: () => void;
  onSelectSnooze: (snoozedUntil: string) => void;
  onUnsnooze?: () => void;
  onRestoreFocus?: (didMutate: boolean) => void;
}

const DURATION_UNITS: readonly { readonly id: SnoozeDurationUnit; readonly label: string }[] = [
  { id: "minutes", label: "Minutes" },
  { id: "hours", label: "Hours" },
  { id: "days", label: "Days" },
];

export function CustomSnoozeDialog(props: SnoozeDialogProps) {
  const view = signal<SnoozeDialogInitialView>("presets");
  const mode = signal<"date" | "duration">("date");
  const dateText = signal("");
  const timeText = signal("");
  const amountText = signal("2");
  const unit = signal<SnoozeDurationUnit>("hours");
  const error = signal<string | null>(null);
  const errorField = signal<"date" | "time" | "amount" | null>(null);
  const shownPresets = signal<readonly SnoozePreset[]>([]);

  let dateInputRef: InputRef | null = null;
  let timeInputRef: InputRef | null = null;
  let amountInputRef: InputRef | null = null;
  let firstPresetRef: ViewRef | null = null;
  let customToggleRef: ViewRef | null = null;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;
  let wasOpen = false;
  let mutatedInSession = false;

  const scheduleFocus = (target: () => { focus(): void } | null) => {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    focusTimer = setTimeout(() => {
      focusTimer = null;
      if (props.open) target()?.focus();
    }, 0);
  };

  cleanup(() => {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  });

  const focusActiveView = (nextView: SnoozeDialogInitialView, nextMode = mode()) => {
    if (nextView === "presets") {
      scheduleFocus(() => firstPresetRef ?? customToggleRef);
    } else if (nextMode === "duration") {
      scheduleFocus(() => amountInputRef);
    } else {
      scheduleFocus(() => dateInputRef);
    }
  };

  const resetForOpen = () => {
    mutatedInSession = false;
    const now = new Date(Date.now());
    const initialWake = new Date(now.getTime() + 3_600_000);
    view.set(props.initialView);
    mode.set("date");
    dateText.set(localSnoozeDate(initialWake));
    timeText.set(localSnoozeTime(initialWake));
    amountText.set("2");
    unit.set("hours");
    error.set(null);
    errorField.set(null);
    shownPresets.set(resolveSnoozePresets(now));
    focusActiveView(props.initialView, "date");
  };

  effect(() => {
    const isOpen = props.open;
    if (isOpen && !wasOpen) {
      wasOpen = true;
      resetForOpen();
      return;
    }
    if (!isOpen && wasOpen) {
      wasOpen = false;
      if (focusTimer !== null) {
        clearTimeout(focusTimer);
        focusTimer = null;
      }
      const didMutate = mutatedInSession;
      mutatedInSession = false;
      props.onRestoreFocus?.(didMutate);
    }
  });

  const presets = computed(() => shownPresets());

  const titleText = computed(() => {
    if (view() === "custom") {
      return props.targetCount > 1
        ? `Custom snooze (${props.targetCount} threads)`
        : "Custom snooze";
    }
    return props.targetCount > 1
      ? `Snooze ${props.targetCount} threads`
      : "Snooze thread";
  });

  const handleClose = () => {
    props.onClose();
  };

  const handlePickPreset = (presetId: string) => {
    const picked = pickSnoozePreset(shownPresets(), presetId, new Date(Date.now()));
    if (picked === null) {
      error.set("That snooze time has passed. Choose another time.");
      errorField.set(null);
      shownPresets.set(resolveSnoozePresets(new Date(Date.now())));
      return;
    }
    mutatedInSession = true;
    props.onSelectSnooze(picked.snoozedUntil);
    props.onClose();
  };

  const handleSubmitCustom = () => {
    const input =
      mode() === "date"
        ? { mode: "date" as const, date: dateText(), time: timeText() }
        : { mode: "duration" as const, amount: amountText(), unit: unit() };
    const result = validateCustomSnooze(input, new Date(Date.now()));
    if (!result.ok) {
      error.set(result.error);
      errorField.set(result.field);
      if (result.field === "date") scheduleFocus(() => dateInputRef);
      else if (result.field === "time") scheduleFocus(() => timeInputRef);
      else scheduleFocus(() => amountInputRef);
      return;
    }
    mutatedInSession = true;
    props.onSelectSnooze(result.snoozedUntil);
    props.onClose();
  };

  const applyQuickDate = (daysAhead: number) => {
    const target = addLocalDays(new Date(Date.now()), daysAhead);
    dateText.set(localSnoozeDate(target));
    error.set(null);
    errorField.set(null);
  };

  const switchView = (nextView: SnoozeDialogInitialView) => {
    view.set(nextView);
    error.set(null);
    errorField.set(null);
    if (nextView === "presets") {
      shownPresets.set(resolveSnoozePresets(new Date(Date.now())));
    }
    focusActiveView(nextView);
  };

  const switchMode = (nextMode: "date" | "duration") => {
    mode.set(nextMode);
    error.set(null);
    errorField.set(null);
    focusActiveView("custom", nextMode);
  };

  const existingWakeText = computed(() =>
    props.currentSnoozedUntil !== null
      ? formatSnoozeWakeDateTime(props.currentSnoozedUntil)
      : null,
  );

  return (
    <Dialog
      open={props.open}
      onOpenChange={(event) => { if (!event.open) handleClose(); }}
      accessibilityLabel={titleText()}
      backdropClass="bg-black/40"
      class="w-full max-w-md overflow-hidden rounded-xl border border-border/80 bg-popover p-4 shadow-xl"
    >
      <View class="gap-3" testID="snooze-dialog">
        <View class="flex-row items-start justify-between gap-2">
          <View class="gap-1 flex-1 min-w-0">
            <View class="flex-row items-center gap-1.5">
              <UiIcon name="clock" class="size-4 shrink-0 tint-foreground" />
              <Text class="text-sm font-semibold text-foreground">{titleText()}</Text>
            </View>
            <Text class="truncate text-xs text-muted-foreground" testID="snooze-target-label">
              {props.targetLabel}
            </Text>
          </View>
          <UiIconButton
            icon="x"
            size="sm"
            accessibilityLabel="Close snooze dialog"
            onPress={handleClose}
            testID="snooze-close"
          />
        </View>

        <View
          testID="snooze-local-notice"
          class="flex-row items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/8 px-2.5 py-1.5"
        >
          <Text class="flex-1 text-[11px] leading-snug text-amber-800 dark:text-amber-300">
            This device only — saved in local browser/app storage. Does not sync to the server.
          </Text>
        </View>

        <If when={existingWakeText() !== null}>
          <View class="flex-row items-center justify-between gap-2 rounded-md bg-muted/50 px-2.5 py-1.5">
            <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">
              {`Currently snoozed until ${existingWakeText()}`}
            </Text>
            <If when={props.onUnsnooze !== undefined}>
              <UiButton
                size="xs"
                variant="secondary"
                label="Unsnooze"
                accessibilityLabel="Cancel snooze and restore now"
                onPress={() => {
                  mutatedInSession = true;
                  props.onUnsnooze?.();
                  props.onClose();
                }}
                testID="snooze-dialog-unsnooze"
              />
            </If>
          </View>
        </If>

        <If when={view() === "presets"}>
          <View class="gap-1" testID="snooze-presets-panel">
            <Each of={presets()} key={(preset) => preset.id}>
              {(preset, index) => (
                <Button
                  ref={(el) => {
                    if (index() === 0) firstPresetRef = el;
                  }}
                  testID={`snooze-preset-${preset().id.replaceAll(":", "-")}`}
                  accessibilityLabel={
                    preset().whenLabel !== ""
                      ? `${preset().label}, ${preset().whenLabel}`
                      : preset().label
                  }
                  onPress={() => handlePickPreset(preset().id)}
                  class="h-8 w-full flex-row items-center justify-between gap-2 rounded-md px-2.5 text-left transition hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                    {preset().label}
                  </Text>
                  <If when={preset().whenLabel !== ""}>
                    <Text class="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {preset().whenLabel}
                    </Text>
                  </If>
                </Button>
              )}
            </Each>
            <View class="h-px bg-border/60 my-1" />
            <Button
              ref={(el) => {
                customToggleRef = el;
              }}
              testID="snooze-open-custom"
              accessibilityLabel="Choose custom snooze date, time, or duration"
              onPress={() => switchView("custom")}
              class="h-8 w-full flex-row items-center justify-between gap-2 rounded-md px-2.5 transition hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Text class="text-xs font-medium text-foreground">Custom date or duration…</Text>
              <UiIcon name="chevronRight" class="size-3.5 shrink-0 tint-muted-foreground" />
            </Button>
          </View>
        </If>

        <If when={view() === "custom"}>
          <View class="gap-3" testID="snooze-custom-panel">
            <View
              class="flex-row items-center gap-1 rounded-lg border border-border/70 bg-muted/40 p-1"
              accessibilityLabel="Schedule type"
            >
              <Button
                testID="snooze-mode-date"
                accessibilityLabel="Schedule by date and time"
                accessibilityState={{ selected: mode() === "date" }}
                onPress={() => switchMode("date")}
                class="flex-1 h-7 items-center justify-center rounded-md transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                classList={{
                  "bg-background shadow-sm": mode() === "date",
                  "bg-transparent hover:bg-accent/60": mode() !== "date",
                }}
              >
                <Text
                  class="text-xs font-medium"
                  classList={{
                    "text-foreground": mode() === "date",
                    "text-muted-foreground": mode() !== "date",
                  }}
                >
                  Date and time
                </Text>
              </Button>
              <Button
                testID="snooze-mode-duration"
                accessibilityLabel="Schedule by duration"
                accessibilityState={{ selected: mode() === "duration" }}
                onPress={() => switchMode("duration")}
                class="flex-1 h-7 items-center justify-center rounded-md transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                classList={{
                  "bg-background shadow-sm": mode() === "duration",
                  "bg-transparent hover:bg-accent/60": mode() !== "duration",
                }}
              >
                <Text
                  class="text-xs font-medium"
                  classList={{
                    "text-foreground": mode() === "duration",
                    "text-muted-foreground": mode() !== "duration",
                  }}
                >
                  Duration
                </Text>
              </Button>
            </View>

            <If when={mode() === "date"}>
              <View class="gap-2.5">
                <View class="flex-row items-center gap-2">
                  <View class="flex-1 min-w-0 gap-1">
                    <Text class="text-xs font-medium text-muted-foreground">Date (YYYY-MM-DD)</Text>
                    <Input
                      ref={(el) => {
                        dateInputRef = el;
                      }}
                      testID="snooze-date-input"
                      accessibilityLabel="Snooze date"
                      value={dateText()}
                      onChange={({ value }) => {
                        dateText.set(value);
                        error.set(null);
                        errorField.set(null);
                      }}
                      onSubmit={handleSubmitCustom}
                      placeholder="YYYY-MM-DD"
                      autoCapitalize="none"
                      autoCorrect={false}
                      class="w-full h-8 rounded-md border bg-background px-2.5 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                      classList={{
                        "border-red-500": errorField() === "date",
                        "border-input": errorField() !== "date",
                      }}
                    />
                  </View>
                  <View class="w-28 shrink-0 gap-1">
                    <Text class="text-xs font-medium text-muted-foreground">Time (HH:MM)</Text>
                    <Input
                      ref={(el) => {
                        timeInputRef = el;
                      }}
                      testID="snooze-time-input"
                      accessibilityLabel="Snooze time"
                      value={timeText()}
                      onChange={({ value }) => {
                        timeText.set(value);
                        error.set(null);
                        errorField.set(null);
                      }}
                      onSubmit={handleSubmitCustom}
                      placeholder="HH:MM"
                      autoCapitalize="none"
                      autoCorrect={false}
                      class="w-full h-8 rounded-md border bg-background px-2.5 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                      classList={{
                        "border-red-500": errorField() === "time",
                        "border-input": errorField() !== "time",
                      }}
                    />
                  </View>
                </View>

                <View class="flex-row flex-wrap items-center gap-1">
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Today"
                    accessibilityLabel="Set date to today"
                    onPress={() => applyQuickDate(0)}
                    testID="snooze-quick-today"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Tomorrow"
                    accessibilityLabel="Set date to tomorrow"
                    onPress={() => applyQuickDate(1)}
                    testID="snooze-quick-tomorrow"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Next week"
                    accessibilityLabel="Set date to 7 days from today"
                    onPress={() => applyQuickDate(7)}
                    testID="snooze-quick-next-week"
                  />
                </View>
              </View>
            </If>

            <If when={mode() === "duration"}>
              <View class="gap-2.5">
                <View class="flex-row items-center gap-2">
                  <View class="w-28 shrink-0 gap-1">
                    <Text class="text-xs font-medium text-muted-foreground">Snooze for</Text>
                    <Input
                      ref={(el) => {
                        amountInputRef = el;
                      }}
                      testID="snooze-amount-input"
                      accessibilityLabel="Snooze duration amount"
                      value={amountText()}
                      onChange={({ value }) => {
                        amountText.set(value);
                        error.set(null);
                        errorField.set(null);
                      }}
                      onSubmit={handleSubmitCustom}
                      placeholder="2"
                      autoCapitalize="none"
                      autoCorrect={false}
                      class="w-full h-8 rounded-md border bg-background px-2.5 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                      classList={{
                        "border-red-500": errorField() === "amount",
                        "border-input": errorField() !== "amount",
                      }}
                    />
                  </View>
                  <View class="flex-1 min-w-0 gap-1">
                    <Text class="text-xs font-medium text-muted-foreground">Unit</Text>
                    <View class="flex-row items-center gap-1" accessibilityLabel="Duration unit">
                      <Each of={DURATION_UNITS} key={(item) => item.id}>
                        {(item) => (
                          <Button
                            testID={`snooze-unit-${item().id}`}
                            accessibilityLabel={`Duration unit ${item().label}`}
                            accessibilityState={{ selected: unit() === item().id }}
                            onPress={() => {
                              unit.set(item().id);
                              error.set(null);
                              errorField.set(null);
                            }}
                            class="flex-1 h-8 items-center justify-center rounded-md border transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            classList={{
                              "border-primary bg-accent text-foreground": unit() === item().id,
                              "border-border/70 bg-background text-muted-foreground hover:bg-accent/60":
                                unit() !== item().id,
                            }}
                          >
                            <Text class="text-xs font-medium">{item().label}</Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </View>
                </View>
              </View>
            </If>
          </View>
        </If>

        <If when={error() !== null}>
          <View
            role="alert"
            testID="snooze-error"
            class="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2"
          >
            <Text class="text-xs leading-snug text-red-700 dark:text-red-300">
              {error()!}
            </Text>
          </View>
        </If>

        <View class="flex-row items-center justify-between gap-2 pt-1">
          <View class="flex-row items-center gap-1">
            <If when={view() === "custom"}>
              <UiButton
                size="sm"
                variant="ghost"
                label="Presets"
                accessibilityLabel="Back to snooze presets"
                onPress={() => switchView("presets")}
                testID="snooze-back-presets"
              />
            </If>
          </View>
          <View class="flex-row items-center gap-2">
            <UiButton
              size="sm"
              variant="ghost"
              label="Cancel"
              onPress={handleClose}
              testID="snooze-cancel"
            />
            <If when={view() === "custom"}>
              <UiButton
                size="sm"
                variant="primary"
                label="Snooze"
                onPress={handleSubmitCustom}
                testID="snooze-confirm"
              />
            </If>
          </View>
        </View>
      </View>
    </Dialog>
  );
}
