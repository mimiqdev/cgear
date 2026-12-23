import {
  cleanup,
  computed,
  effect,
  keymap,
  signal,
  Text,
  View,
  type KeyEvent,
} from "nsh";
import { Button, Input } from "nsh/base";

import { UiBadge, UiButton, UiErrorBanner } from "./primitives";
import {
  filterKeybindingRules,
  formatKeybindingLabel,
  groupKeybindingRules,
  keybindingFromKeyEvent,
  keybindingsStore,
  PROTECTED_KEYBINDINGS,
  type KeybindingRule,
  type KeybindingWhen,
  type KeybindingsStore,
} from "./keybindings";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/KeybindingsSettings.tsx
// - apps/web/src/components/settings/KeybindingsSettings.logic.ts

interface FocusablePillLike {
  focus?: () => void;
}

export interface KeybindingsSettingsProps {
  /** Optional isolated store (defaults to the workspace singleton backed by NSH Storage). */
  store?: KeybindingsStore;
  /** Optional external search query (e.g. passed down from SettingsDialog). */
  filterQuery?: string;
  /** Optional platform override used for formatting and conflict detection in tests. */
  platform?: string;
  /** Notified whenever shortcut recording starts or stops so parent dialogs can guard Escape. */
  onRecordingChange?: (recording: boolean) => void;
  /** Registers an Escape cancel handler (mirrors ProjectProfilePanel's SettingsDialog contract). */
  registerEscapeCancel?: (fn: (() => boolean) | null) => void;
}

export function KeybindingsSettings(props: KeybindingsSettingsProps) {
  const store = props.store ?? keybindingsStore;
  const localQuery = signal("");
  const searchFocused = signal(false);
  const recordingRuleId = signal<string | null>(null);
  const inlineError = signal<string | null>(null);
  const statusMessage = signal<string | null>(null);

  const pillRefs = new Map<string, FocusablePillLike | null>();
  let activeRecorderRef: FocusablePillLike | null = null;
  let releaseStoreRecording: (() => void) | null = null;
  let captureSubmitted = false;

  const effectiveQuery = computed(() =>
    props.filterQuery !== undefined ? props.filterQuery : localQuery(),
  );

  const filteredRules = computed(() =>
    filterKeybindingRules(store.rules(), effectiveQuery(), props.platform),
  );

  const groupedRules = computed(() => groupKeybindingRules(filteredRules()));

  const releaseRecordingToken = () => {
    if (releaseStoreRecording !== null) {
      const release = releaseStoreRecording;
      releaseStoreRecording = null;
      release();
    }
  };

  const focusPill = (ruleId: string) => {
    queueMicrotask(() => {
      try {
        pillRefs.get(ruleId)?.focus?.();
      } catch {
        // Ignore non-focusable host elements during teardown.
      }
    });
  };

  const stopRecording = (restoreFocusForId: string | null) => {
    const prevId = recordingRuleId();
    if (prevId === null && releaseStoreRecording === null) return;
    recordingRuleId.set(null);
    activeRecorderRef = null;
    captureSubmitted = false;
    releaseRecordingToken();
    props.onRecordingChange?.(false);
    if (restoreFocusForId !== null) {
      focusPill(restoreFocusForId);
    }
  };

  const focusRecorder = () => {
    queueMicrotask(() => {
      try {
        activeRecorderRef?.focus?.();
      } catch {
        // Ignore non-focusable host elements during teardown.
      }
    });
  };

  const startRecording = (ruleId: string) => {
    inlineError.set(null);
    statusMessage.set(null);
    if (recordingRuleId() === ruleId) {
      focusRecorder();
      return;
    }
    if (releaseStoreRecording === null) {
      releaseStoreRecording = store.beginRecording();
    }
    captureSubmitted = false;
    recordingRuleId.set(ruleId);
    props.onRecordingChange?.(true);
    focusRecorder();
  };

  const cancelRecording = (): boolean => {
    const currentId = recordingRuleId();
    if (currentId === null) return false;
    inlineError.set(null);
    statusMessage.set("Recording cancelled.");
    stopRecording(currentId);
    return true;
  };

  const commitCapturedKey = async (rule: KeybindingRule, key: string) => {
    if (captureSubmitted) return;
    captureSubmitted = true;
    inlineError.set(null);
    statusMessage.set(null);
    const result = await store.setRule(rule.id, { key });
    if (!result.ok) {
      inlineError.set(result.reason);
      stopRecording(rule.id);
      return;
    }
    const label = formatKeybindingLabel(key, props.platform);
    if (result.conflicts.length > 0) {
      const names = result.conflicts.map((conflict) => conflict.label).join(", ");
      statusMessage.set(`Saved ${label} for ${rule.label} (conflicts with ${names}).`);
    } else {
      statusMessage.set(`Saved ${label} for ${rule.label}.`);
    }
    stopRecording(rule.id);
  };

  const handleCaptureKeyDown = (rule: KeybindingRule, event: KeyEvent) => {
    if (recordingRuleId() !== rule.id || captureSubmitted) return;
    const captured = keybindingFromKeyEvent(event, props.platform);
    if (captured.kind === "ignore") return;
    if (captured.kind === "cancel") {
      cancelRecording();
      return;
    }
    void commitCapturedKey(rule, captured.key);
  };

  const toggleWhenScope = async (rule: KeybindingRule) => {
    inlineError.set(null);
    statusMessage.set(null);
    const nextWhen: KeybindingWhen = rule.when === "always" ? "notEditing" : "always";
    const result = await store.setRule(rule.id, { key: rule.key, when: nextWhen });
    if (!result.ok) {
      inlineError.set(result.reason);
      return;
    }
    statusMessage.set(
      nextWhen === "always"
        ? `${rule.label} is now active everywhere (including inputs).`
        : `${rule.label} is now disabled while typing in inputs.`,
    );
  };

  const handleUnassign = async (rule: KeybindingRule) => {
    inlineError.set(null);
    statusMessage.set(null);
    if (recordingRuleId() === rule.id) stopRecording(null);
    const result = await store.unassignRule(rule.id);
    if (!result.ok) {
      inlineError.set(result.reason);
      return;
    }
    statusMessage.set(`Unassigned ${rule.label}.`);
    focusPill(rule.id);
  };

  const handleResetRule = async (rule: KeybindingRule) => {
    inlineError.set(null);
    statusMessage.set(null);
    if (recordingRuleId() === rule.id) stopRecording(null);
    const result = await store.resetRule(rule.id);
    if (!result.ok) {
      inlineError.set(result.reason);
      return;
    }
    statusMessage.set(`Reset ${rule.label} to default.`);
    focusPill(rule.id);
  };

  const handleResetAll = async () => {
    inlineError.set(null);
    statusMessage.set(null);
    stopRecording(null);
    const result = await store.resetAll();
    if (!result.ok) {
      inlineError.set(result.reason);
      return;
    }
    statusMessage.set("Restored all default keyboard shortcuts.");
  };

  // Hydrate from NSH Storage on mount and keep in sync with cross-window updates.
  effect(() => {
    void store.hydrate();
    const unsub = store.subscribeStorageChanges();
    return () => unsub();
  });

  // Guard Escape and capture chords in web/browser hosts while recording.
  effect(() => {
    const activeId = recordingRuleId();
    if (activeId === null) return;
    const unbindEscape = keymap.bind(
      "escape",
      () => {
        cancelRecording();
      },
      { when: "always", repeat: false, overFocused: true },
    );

    const win = globalThis as unknown as {
      addEventListener?: (
        type: string,
        fn: (event: unknown) => void,
        capture?: boolean,
      ) => void;
      removeEventListener?: (
        type: string,
        fn: (event: unknown) => void,
        capture?: boolean,
      ) => void;
    };
    let onWindowKeyDown: ((raw: unknown) => void) | null = null;
    if (typeof win.addEventListener === "function" && typeof win.removeEventListener === "function") {
      onWindowKeyDown = (raw: unknown) => {
        if (recordingRuleId() !== activeId || captureSubmitted) return;
        const rule = store.rules().find((entry) => entry.id === activeId);
        if (rule === undefined) return;
        const event = raw as {
          key?: string;
          code?: string;
          keyCode?: number;
          isComposing?: boolean;
          metaKey?: boolean;
          ctrlKey?: boolean;
          altKey?: boolean;
          shiftKey?: boolean;
          preventDefault?: () => void;
          stopPropagation?: () => void;
          getModifierState?: (key: string) => boolean;
        };
        const captured = keybindingFromKeyEvent(event, props.platform);
        if (captured.kind === "ignore") return;
        event.preventDefault?.();
        event.stopPropagation?.();
        if (captured.kind === "cancel") {
          cancelRecording();
          return;
        }
        void commitCapturedKey(rule, captured.key);
      };
      win.addEventListener("keydown", onWindowKeyDown, true);
    }

    return () => {
      unbindEscape();
      if (onWindowKeyDown !== null) {
        win.removeEventListener?.("keydown", onWindowKeyDown, true);
      }
    };
  });

  // Clear non-empty search query on Escape while the search input is focused.
  effect(() => {
    if (props.filterQuery !== undefined) return;
    if (recordingRuleId() !== null) return;
    if (!searchFocused() || localQuery().length === 0) return;
    return keymap.bind(
      "escape",
      () => {
        localQuery.set("");
      },
      { when: "always", repeat: false, overFocused: true },
    );
  });

  // Expose Escape cancel callback for SettingsDialog's onCancel hook.
  props.registerEscapeCancel?.(() => cancelRecording());

  // Always release recording state and Escape hook on unmount.
  cleanup(() => {
    props.registerEscapeCancel?.(null);
    if (recordingRuleId() !== null || releaseStoreRecording !== null) {
      recordingRuleId.set(null);
      activeRecorderRef = null;
      releaseRecordingToken();
      props.onRecordingChange?.(false);
    }
  });

  const conflictSummary = (rule: KeybindingRule): string => {
    const names = rule.conflicts.map((conflict) => conflict.label);
    return names.length === 1
      ? `Conflicts with ${names[0]}. Custom binding takes precedence.`
      : `Conflicts with ${names.join(", ")}. Custom binding takes precedence.`;
  };

  return (
    <View class="gap-4" testID="keybindings-settings">
      <View class="flex-row items-center justify-between gap-3">
        <If when={props.filterQuery === undefined}>
          <View class="flex-1 min-w-0">
            <Input
              testID="keybindings-search"
              value={localQuery()}
              onChange={({ value }) => localQuery.set(value)}
              onFocus={() => searchFocused.set(true)}
              onBlur={() => searchFocused.set(false)}
              onKeyDown={(event) => {
                if (
                  event.key === "Escape" &&
                  !event.isComposing &&
                  !event.modifiers.control &&
                  !event.modifiers.alt &&
                  !event.modifiers.platform &&
                  !event.modifiers.shift &&
                  localQuery().length > 0
                ) {
                  localQuery.set("");
                }
              }}
              placeholder="Search shortcuts…"
              accessibilityLabel="Search shortcuts"
              autoCapitalize="none"
              autoCorrect={false}
              class="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
            />
          </View>
        </If>
        <View class="shrink-0 flex-row items-center gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            label="Reset all"
            disabled={!store.hasCustomizations() || store.saving()}
            onPress={() => {
              void handleResetAll();
            }}
            testID="keybindings-reset-all"
          />
        </View>
      </View>

      <If when={store.warning()}>
        {(warning) => (
          <View testID="keybindings-warning">
            <UiErrorBanner
              tone="warning"
              message={warning()}
              actionLabel="Dismiss"
              onAction={() => store.dismissWarning()}
            />
          </View>
        )}
      </If>

      <If when={inlineError()}>
        {(error) => (
          <View testID="keybindings-error">
            <UiErrorBanner
              tone="error"
              message={error()}
              actionLabel="Dismiss"
              onAction={() => inlineError.set(null)}
            />
          </View>
        )}
      </If>

      <If when={statusMessage()}>
        {(message) => (
          <View
            class="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5"
            testID="keybindings-status"
          >
            <Text class="text-xs text-muted-foreground">{message()}</Text>
          </View>
        )}
      </If>

      <If when={groupedRules().length === 0}>
        <View
          class="rounded-lg border border-border/70 bg-card/50 px-4 py-6 items-center"
          testID="keybindings-empty"
        >
          <Text class="text-xs text-muted-foreground">No shortcuts match your search.</Text>
        </View>
      </If>

      <Each of={groupedRules()} key={(entry) => entry.group}>
        {(entry) => (
          <View class="gap-1.5">
            <Text class="px-1 text-xs font-medium text-muted-foreground">{entry().group}</Text>
            <View class="overflow-hidden rounded-lg border border-border/80 bg-card/60">
              <Each of={entry().rules} key={(rule) => rule.id}>
                {(rule) => {
                  const isRecordingThis = computed(() => recordingRuleId() === rule().id);
                  const displayLabel = computed(() =>
                    rule().isUnassigned
                      ? "Unassigned"
                      : formatKeybindingLabel(rule().key, props.platform),
                  );
                  return (
                    <View
                      class="gap-1.5 border-b border-border/50 px-3.5 py-2.5 last:border-b-0"
                      testID={`keybinding-row-${rule().id}`}
                    >
                      <View class="flex-row items-center justify-between gap-3">
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="flex-row items-center gap-2">
                            <Text class="text-sm font-medium text-foreground">{rule().label}</Text>
                            <If when={rule().source === "custom" && !rule().isUnassigned}>
                              <UiBadge label="Custom" tone="info" />
                            </If>
                            <If when={rule().isUnassigned}>
                              <UiBadge label="Unassigned" tone="neutral" />
                            </If>
                          </View>
                          <Text class="text-xs text-muted-foreground">{rule().detail}</Text>
                          <View class="pt-0.5 flex-row items-center gap-2">
                            <Button
                              onPress={() => {
                                void toggleWhenScope(rule());
                              }}
                              disabled={store.saving()}
                              accessibilityLabel={`Toggle scope for ${rule().label}`}
                              testID={`keybinding-when-${rule().id}`}
                              class="rounded px-1.5 py-0.5 border border-border/60 bg-muted/40 hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Text class="text-xs text-muted-foreground">
                                {rule().when === "always" ? "Always active" : "Outside inputs"}
                              </Text>
                            </Button>
                          </View>
                        </View>

                        <View class="shrink-0 flex-row items-center gap-1.5">
                          <If when={rule().source === "custom"}>
                            <UiButton
                              variant="ghost"
                              size="xs"
                              label="Reset"
                              disabled={store.saving()}
                              accessibilityLabel={`Reset ${rule().label} to default`}
                              onPress={() => {
                                void handleResetRule(rule());
                              }}
                              testID={`keybinding-reset-${rule().id}`}
                            />
                          </If>

                          <If when={!rule().isUnassigned && !isRecordingThis()}>
                            <UiButton
                              variant="ghost"
                              size="xs"
                              label="Clear"
                              disabled={store.saving()}
                              accessibilityLabel={`Unassign ${rule().label}`}
                              onPress={() => {
                                void handleUnassign(rule());
                              }}
                              testID={`keybinding-unassign-${rule().id}`}
                            />
                          </If>

                          <If when={!isRecordingThis()}>
                            <Button
                              ref={(el) => {
                                pillRefs.set(rule().id, el as FocusablePillLike | null);
                              }}
                              onPress={() => startRecording(rule().id)}
                              disabled={store.saving()}
                              accessibilityLabel={`Record shortcut for ${rule().label}: ${displayLabel()}`}
                              testID={`keybinding-pill-${rule().id}`}
                              class="h-7 min-w-20 items-center justify-center rounded-md border border-border bg-muted/60 px-2.5 hover:border-ring hover:bg-accent/80 focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Text
                                class="text-xs font-medium"
                                classList={{
                                  "font-mono text-foreground": !rule().isUnassigned,
                                  "text-muted-foreground": rule().isUnassigned,
                                }}
                              >
                                {displayLabel()}
                              </Text>
                            </Button>
                          </If>

                          <If when={isRecordingThis()}>
                            <View class="flex-row items-center gap-1.5">
                              <View
                                ref={(el) => {
                                  activeRecorderRef = el as FocusablePillLike | null;
                                  if (el !== null && recordingRuleId() === rule().id) {
                                    focusRecorder();
                                  }
                                }}
                                testID={`keybinding-input-${rule().id}`}
                                focusable
                                captureKeys="all"
                                accessibilityLabel={`Press a new shortcut for ${rule().label}, or Escape to cancel`}
                                onKeyDown={(event) => handleCaptureKeyDown(rule(), event)}
                                class="h-7 w-40 justify-center rounded-md border border-ring bg-background px-2 ring-2 ring-ring/40"
                              >
                                <Text class="font-mono text-xs text-muted-foreground">
                                  Press shortcut…
                                </Text>
                              </View>
                              <UiButton
                                variant="secondary"
                                size="xs"
                                label="Cancel"
                                onPress={() => cancelRecording()}
                                testID={`keybinding-cancel-${rule().id}`}
                              />
                            </View>
                          </If>
                        </View>
                      </View>

                      <If when={rule().conflicts.length > 0}>
                        <View
                          class="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1"
                          testID={`keybinding-conflict-${rule().id}`}
                        >
                          <Text class="text-xs text-amber-800 dark:text-amber-300">
                            {conflictSummary(rule())}
                          </Text>
                        </View>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        )}
      </Each>

      <View class="gap-1.5">
        <Text class="px-1 text-xs font-medium text-muted-foreground">Protected</Text>
        <View class="overflow-hidden rounded-lg border border-border/80 bg-card/40">
          <Each of={PROTECTED_KEYBINDINGS} key={(binding) => binding.keys}>
            {(binding) => (
              <View class="flex-row items-center justify-between gap-4 border-b border-border/50 px-3.5 py-2.5 last:border-b-0">
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-sm font-medium text-foreground">{binding().action}</Text>
                    <UiBadge label="Protected" tone="neutral" />
                  </View>
                  <Text class="text-xs text-muted-foreground">{binding().detail}</Text>
                </View>
                <View class="shrink-0 rounded-md border border-border bg-muted/60 px-2 py-1">
                  <Text class="font-mono text-xs font-medium text-foreground">
                    {binding().keys}
                  </Text>
                </View>
              </View>
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}
