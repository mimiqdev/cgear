import type { InputRef, ViewRef } from "nsh";
import { cleanup, computed, effect, signal, Text, View } from "nsh";
import {
  Button as BaseButton,
  DatePicker,
  Input as RefInput,
  TimeField,
  type DatePickerValue,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Separator,
  Tabs,
  TabsList,
  TabsTrigger,
  toast,
} from "nsh-shadcn";

import { createIconHover, IconHoverScope, UiIcon, HoverButton } from "./icons";
import {
  addLocalDays,
  extractDatePickerDate,
  formatSnoozeDateTriggerLabel,
  formatSnoozeWakeDateTime,
  localSnoozeDate,
  localSnoozeTime,
  normalizeTimeFieldValue,
  pickSnoozePreset,
  resolveSnoozePresets,
  validateCustomSnooze,
  type SnoozeDurationUnit,
  type SnoozePreset,
} from "./sidebarSnooze";

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30";

const DATE_PICKER_POPUP_CLASS =
  "rounded-lg border border-border bg-popover p-0 text-popover-foreground shadow-md";
const DATE_PICKER_CALENDAR_CLASS = "bg-popover p-3 w-fit flex-col gap-3";
const DATE_PICKER_HEADER_CLASS = "flex-row h-8 w-full items-center justify-between px-1";
const DATE_PICKER_BODY_CLASS = "relative flex-col gap-3";
const DATE_PICKER_MONTH_CLASS = "flex-col w-full gap-1";
const DATE_PICKER_ROW_CLASS = "mt-1 w-full";
const DATE_PICKER_ITEM_CLASS =
  "group size-8 items-center justify-center rounded-md text-xs font-medium text-foreground select-none hover:bg-accent hover:text-accent-foreground selected:bg-primary selected:text-primary-foreground data-today:border data-today:border-border/80 data-outside:text-muted-foreground/50 disabled:text-muted-foreground disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring first:mr-auto last:ml-auto";
const TIME_FIELD_CLASS =
  "flex-row h-9 w-full items-center justify-center gap-0.5 rounded-md border border-input bg-transparent px-2.5 font-mono text-sm shadow-xs transition outline-none focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30";
const TIME_FIELD_SEGMENT_CLASS =
  "rounded px-1 py-0.5 text-sm tabular-nums text-foreground outline-none focus:bg-primary focus:text-primary-foreground disabled:opacity-50";
const TIME_FIELD_SEPARATOR_CLASS = "text-muted-foreground";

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

  const datePickerOpen = signal(false);

  let dateTriggerRef: ViewRef | null = null;
  const dateTriggerHover = createIconHover();
  let amountInputRef: InputRef | null = null;
  let firstPresetRef: ViewRef | null = null;
  let customToggleRef: ViewRef | null = null;
  const customToggleHover = createIconHover();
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
      scheduleFocus(() => dateTriggerRef);
    }
  };

  const resetForOpen = () => {
    mutatedInSession = false;
    const now = new Date(Date.now());
    const initialWake = new Date(now.getTime() + 3_600_000);
    view.set(props.initialView);
    mode.set("date");
    datePickerOpen.set(false);
    dateTriggerHover.reset();
    customToggleHover.reset();
    dateText.set(localSnoozeDate(initialWake));
    timeText.set(localSnoozeTime(initialWake));
    amountText.set("2");
    unit.set("hours");
    error.set(null);
    errorField.set(null);
    shownPresets.set(resolveSnoozePresets(now));
    focusActiveView(props.initialView, "date");
  };

  const finalizeClose = () => {
    if (!wasOpen) return;
    wasOpen = false;
    dateTriggerHover.reset();
    customToggleHover.reset();
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    const didMutate = mutatedInSession;
    mutatedInSession = false;
    props.onRestoreFocus?.(didMutate);
  };

  effect(() => {
    const isOpen = props.open;
    if (isOpen && !wasOpen) {
      wasOpen = true;
      resetForOpen();
      return;
    }
    if (!isOpen && wasOpen) {
      finalizeClose();
    }
  });

  cleanup(() => {
    finalizeClose();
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
    toast.success(`Snoozed until ${formatSnoozeWakeDateTime(picked.snoozedUntil)}.`);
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
      if (result.field === "date") scheduleFocus(() => dateTriggerRef);
      else if (result.field === "amount") scheduleFocus(() => amountInputRef);
      return;
    }
    mutatedInSession = true;
    props.onSelectSnooze(result.snoozedUntil);
    toast.success(`Snoozed until ${formatSnoozeWakeDateTime(result.snoozedUntil)}.`);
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
    datePickerOpen.set(false);
    dateTriggerHover.reset();
    customToggleHover.reset();
    error.set(null);
    errorField.set(null);
    if (nextView === "presets") {
      shownPresets.set(resolveSnoozePresets(new Date(Date.now())));
    }
    focusActiveView(nextView);
  };

  const switchMode = (nextMode: "date" | "duration") => {
    mode.set(nextMode);
    datePickerOpen.set(false);
    dateTriggerHover.reset();
    customToggleHover.reset();
    error.set(null);
    errorField.set(null);
    focusActiveView("custom", nextMode);
  };

  const handleDatePickerChange = (value: DatePickerValue) => {
    const picked = extractDatePickerDate(value);
    if (picked !== "") {
      dateText.set(picked);
      error.set(null);
      errorField.set(null);
    }
  };

  const todayIso = computed(() => localSnoozeDate(new Date(props.nowMs || Date.now())));

  const existingWakeText = computed(() =>
    props.currentSnoozedUntil !== null
      ? formatSnoozeWakeDateTime(props.currentSnoozedUntil)
      : null,
  );

  return (
    <Dialog
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) handleClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        class="sm:max-w-md p-6 gap-4 bg-popover"
      >
        <View class="relative gap-4" testID="snooze-dialog">
          <View class="pr-8">
            <DialogHeader>
              <DialogTitle text={titleText()} />
              <DialogDescription
                text={props.targetLabel}
                testID="snooze-target-label"
              />
            </DialogHeader>
            <HoverButton
              variant="ghost"
              size="icon-sm"
              accessibilityLabel="Close snooze dialog"
              onPress={handleClose}
              testID="snooze-close"
              class="absolute -top-2 -right-2 text-muted-foreground hover:text-foreground"
            ><UiIcon name="x" class="size-3.5 shrink-0 text-current" /></HoverButton>
          </View>

          <Alert
            testID="snooze-local-notice"
            class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-100"
          >
            <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription
              description="This device only — saved in local browser/app storage. Does not sync to the server."
              class="text-xs text-amber-800 dark:text-amber-200"
            />
          </Alert>

          <If when={existingWakeText() !== null}>
            <View class="flex-row items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2">
              <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">
                {`Currently snoozed until ${existingWakeText()}`}
              </Text>
              <If when={props.onUnsnooze !== undefined}>
                <Button
                  size="sm"
                  variant="secondary"
                  label="Unsnooze"
                  accessibilityLabel="Cancel snooze and restore now"
                  onPress={() => {
                    mutatedInSession = true;
                    props.onUnsnooze?.();
                    toast.success("Snooze removed.");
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
                  <BaseButton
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
                    class="h-9 w-full flex-row items-center justify-between gap-2 rounded-md px-3 text-left transition hover:bg-accent active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <Text class="flex-1 min-w-0 truncate text-sm font-medium text-foreground">
                      {preset().label}
                    </Text>
                    <If when={preset().whenLabel !== ""}>
                      <Text class="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {preset().whenLabel}
                      </Text>
                    </If>
                  </BaseButton>
                )}
              </Each>
              <Separator class="my-1.5" />
              <BaseButton
                ref={(el) => {
                  customToggleRef = el;
                }}
                testID="snooze-open-custom"
                accessibilityLabel="Choose custom snooze date, time, or duration"
                onMouseEnter={customToggleHover.onMouseEnter}
                onMouseLeave={customToggleHover.onMouseLeave}
                onPress={() => switchView("custom")}
                class="h-9 w-full flex-row items-center justify-between gap-2 rounded-md px-3 transition hover:bg-accent active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <IconHoverScope hover={customToggleHover.hovered}>
                  <Text class="text-sm font-medium text-foreground">
                    Custom date or duration…
                  </Text>
                  <UiIcon
                    name="chevronRight"
                    class="size-4 shrink-0 tint-muted-foreground"
                  />
                </IconHoverScope>
              </BaseButton>
            </View>
          </If>

          <If when={view() === "custom"}>
            <View class="gap-4" testID="snooze-custom-panel">
              <Tabs
                orientation="horizontal"
                value={mode()}
                onValueChange={({ value }) => {
                  if (value === "date" || value === "duration") {
                    switchMode(value);
                  }
                }}
              >
                <TabsList class="w-full" accessibilityLabel="Schedule type">
                  <TabsTrigger
                    value="date"
                    label="Date and time"
                    accessibilityLabel="Schedule by date and time"
                    testID="snooze-mode-date"
                    class="flex-1"
                  />
                  <TabsTrigger
                    value="duration"
                    label="Duration"
                    accessibilityLabel="Schedule by duration"
                    testID="snooze-mode-duration"
                    class="flex-1"
                  />
                </TabsList>
              </Tabs>

              <If when={mode() === "date"}>
                <View class="gap-3">
                  <View class="flex-row items-start gap-3">
                    <Field class="flex-1 min-w-0" invalid={errorField() === "date"}>
                      <FieldLabel label="Date" />
                      <DatePicker
                        value={dateText() || null}
                        open={datePickerOpen()}
                        onOpenChange={({ open }) => datePickerOpen.set(open)}
                        onChange={({ value }) => handleDatePickerChange(value)}
                        dateFormat="%Y-%m-%d"
                        disabledMatcher={{ before: todayIso() }}
                        presentation="popover"
                        placement="bottom"
                        align="start"
                        offset={4}
                        accessibilityLabel="Snooze date"
                        popupClass={DATE_PICKER_POPUP_CLASS}
                        calendarClass={DATE_PICKER_CALENDAR_CLASS}
                        headerClass={DATE_PICKER_HEADER_CLASS}
                        bodyClass={DATE_PICKER_BODY_CLASS}
                        monthClass={DATE_PICKER_MONTH_CLASS}
                        rowClass={DATE_PICKER_ROW_CLASS}
                        itemClass={DATE_PICKER_ITEM_CLASS}
                        trigger={
                          <View
                            ref={(el) => {
                              dateTriggerRef = el;
                            }}
                            role="button"
                            focusable
                            onMouseEnter={dateTriggerHover.onMouseEnter}
                            onMouseLeave={dateTriggerHover.onMouseLeave}
                            testID="snooze-date-input"
                            accessibilityLabel={`Snooze date, ${formatSnoozeDateTriggerLabel(dateText())}`}
                            class={`${SHADCN_INPUT_CLASS} flex-row items-center gap-2`}
                            classList={{
                              "border-destructive ring-destructive/20": errorField() === "date",
                            }}
                          >
                            <IconHoverScope hover={dateTriggerHover.hovered}>
                              <UiIcon
                                name="calendar"
                                class="size-4 shrink-0 tint-muted-foreground"
                              />
                              <Text class="flex-1 min-w-0 truncate text-sm text-foreground">
                                {formatSnoozeDateTriggerLabel(dateText())}
                              </Text>
                            </IconHoverScope>
                          </View>
                        }
                      />
                    </Field>
                    <Field class="w-28 shrink-0" invalid={errorField() === "time"}>
                      <FieldLabel label="Time" />
                      <TimeField
                        value={timeText() || "09:00"}
                        onChange={({ value }) => {
                          const normalized = normalizeTimeFieldValue(value);
                          if (normalized !== "") {
                            timeText.set(normalized);
                            error.set(null);
                            errorField.set(null);
                          }
                        }}
                        precision="minute"
                        hourCycle="h23"
                        accessibilityLabel="Snooze time"
                        testID="snooze-time-input"
                        class={TIME_FIELD_CLASS}
                        classList={{
                          "border-destructive ring-destructive/20": errorField() === "time",
                        }}
                        segmentClass={TIME_FIELD_SEGMENT_CLASS}
                        separatorClass={TIME_FIELD_SEPARATOR_CLASS}
                      />
                    </Field>
                  </View>

                  <View class="flex-row flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      label="Today"
                      accessibilityLabel="Set date to today"
                      onPress={() => applyQuickDate(0)}
                      testID="snooze-quick-today"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      label="Tomorrow"
                      accessibilityLabel="Set date to tomorrow"
                      onPress={() => applyQuickDate(1)}
                      testID="snooze-quick-tomorrow"
                    />
                    <Button
                      size="sm"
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
                <View class="flex-row items-start gap-3">
                  <Field class="w-28 shrink-0" invalid={errorField() === "amount"}>
                    <FieldLabel label="Snooze for" />
                    <RefInput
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
                      class={`${SHADCN_INPUT_CLASS} font-mono`}
                      classList={{
                        "border-destructive ring-destructive/20": errorField() === "amount",
                      }}
                    />
                  </Field>
                  <Field class="flex-1 min-w-0">
                    <FieldLabel label="Unit" />
                    <View class="flex-row items-center gap-1.5" accessibilityLabel="Duration unit">
                      <Each of={DURATION_UNITS} key={(item) => item.id}>
                        {(item) => (
                          <Button
                            variant={unit() === item().id ? "default" : "outline"}
                            label={item().label}
                            accessibilityLabel={`Duration unit ${item().label}`}
                            accessibilityState={{ selected: unit() === item().id }}
                            onPress={() => {
                              unit.set(item().id);
                              error.set(null);
                              errorField.set(null);
                            }}
                            testID={`snooze-unit-${item().id}`}
                            class="flex-1 px-2"
                          />
                        )}
                      </Each>
                    </View>
                  </Field>
                </View>
              </If>
            </View>
          </If>

          <If when={error() !== null}>
            <Alert
              variant="destructive"
              testID="snooze-error"
              class="grid-cols-[1rem_1fr] gap-x-3 py-2.5"
            >
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={error()!} class="text-xs" />
            </Alert>
          </If>

          <DialogFooter class="sm:justify-between">
            <View class="flex-row items-center gap-2">
              <If when={view() === "custom"}>
                <Button
                  variant="ghost"
                  label="Presets"
                  accessibilityLabel="Back to snooze presets"
                  onPress={() => switchView("presets")}
                  testID="snooze-back-presets"
                />
              </If>
            </View>
            <View class="flex-row items-center gap-2">
              <Button
                variant="outline"
                label="Cancel"
                onPress={handleClose}
                testID="snooze-cancel"
              />
              <If when={view() === "custom"}>
                <Button
                  variant="default"
                  label="Snooze"
                  onPress={handleSubmitCustom}
                  testID="snooze-confirm"
                />
              </If>
            </View>
          </DialogFooter>
        </View>
      </DialogContent>
    </Dialog>
  );
}
