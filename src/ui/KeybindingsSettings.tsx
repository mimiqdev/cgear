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
import { Button as BaseButton, Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Kbd,
  Separator,
  Switch,
} from "nsh-shadcn";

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
import { vimModeStore, type VimModeStore } from "./vimMode";
import { UiIcon } from "./icons";
import { UiButton } from "./primitives";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/KeybindingsSettings.tsx
// - apps/web/src/components/settings/KeybindingsSettings.logic.ts

interface FocusablePillLike {
  focus?: () => void;
}

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

export interface KeybindingsSettingsProps {
  /** Optional isolated store (defaults to the workspace singleton backed by NSH Storage). */
  store?: KeybindingsStore;
  /** Optional isolated Vim mode store (defaults to the workspace singleton backed by NSH Storage). */
  vimMode?: VimModeStore;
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
  const vimMode = props.vimMode ?? vimModeStore;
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
    void vimMode.hydrate();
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
    <CardContent class="gap-4" testID="keybindings-settings">
      <Card class="py-0 gap-0" testID="keybindings-vim-mode-card">
        <View class="flex-row items-center justify-between gap-4 px-4 py-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-foreground">Vim Mode</Text>
              <If when={vimMode.enabled()}>
                <Badge
                  label="Enabled"
                  variant="outline"
                  class="border-primary/30 bg-primary/10 text-primary"
                />
              </If>
            </View>
            <Text class="text-xs text-muted-foreground">
              Navigate Sidebar, Timeline, and Right Panel with hjkl, gg/G, g chords, and ?. Disabled automatically inside inputs and the terminal.
            </Text>
          </View>
          <View class="shrink-0 flex-row items-center gap-3">
            <If when={vimMode.enabled()}>
              <UiButton
                variant="secondary"
                size="sm"
                label="Cheat sheet (?)"
                onPress={() => vimMode.cheatSheetOpen.set(true)}
                testID="keybindings-vim-cheat-sheet"
              />
            </If>
            <Switch
              checked={vimMode.enabled()}
              onCheckedChange={({ checked }) => {
                void vimMode.setEnabled(checked);
              }}
              accessibilityLabel="Toggle Vim Mode"
              testID="keybindings-vim-mode-switch"
            />
          </View>
        </View>
      </Card>

      <View class="flex-row items-center justify-between gap-3">
        <If when={props.filterQuery === undefined}>
          <View class="flex-1 min-w-0">
            <BaseInput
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
              class={SHADCN_INPUT_CLASS}
            />
          </View>
        </If>
        <View class="shrink-0 flex-row items-center gap-2">
          <UiButton
            variant="secondary"
            size="md"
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
            <Alert
              variant="default"
              class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
            >
              <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <View class="flex-row items-center justify-between gap-3">
                <AlertDescription description={warning()} class="flex-1" />
                <UiButton
                  size="sm"
                  variant="secondary"
                  label="Dismiss"
                  onPress={() => store.dismissWarning()}
                />
              </View>
            </Alert>
          </View>
        )}
      </If>

      <If when={inlineError()}>
        {(error) => (
          <View testID="keybindings-error">
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
              <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <View class="flex-row items-center justify-between gap-3">
                <AlertDescription description={error()} class="flex-1" />
                <UiButton
                  size="sm"
                  variant="secondary"
                  label="Dismiss"
                  onPress={() => inlineError.set(null)}
                />
              </View>
            </Alert>
          </View>
        )}
      </If>

      <If when={statusMessage()}>
        {(message) => (
          <Alert variant="default" testID="keybindings-status" class="grid-cols-[1rem_1fr] gap-x-3">
            <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={message()} />
          </Alert>
        )}
      </If>

      <If when={groupedRules().length === 0}>
        <Empty testID="keybindings-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon"><UiIcon name="keyboard" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
            <EmptyTitle title="No matching shortcuts" />
            <EmptyDescription description="No shortcuts match your search." />
          </EmptyHeader>
        </Empty>
      </If>

      <Each of={groupedRules()} key={(entry) => entry.group}>
        {(entry) => (
          <View class="gap-2">
            <Text class="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {entry().group}
            </Text>
            <Card class="py-0 gap-0">
              <Each of={entry().rules} key={(rule) => rule.id}>
                {(rule, index) => {
                  const isRecordingThis = computed(() => recordingRuleId() === rule().id);
                  const displayLabel = computed(() =>
                    rule().isUnassigned
                      ? "Unassigned"
                      : formatKeybindingLabel(rule().key, props.platform),
                  );
                  return (
                    <View>
                      <If when={index() > 0}>
                        <Separator />
                      </If>
                      <View
                        class="gap-2 px-4 py-3"
                        testID={`keybinding-row-${rule().id}`}
                      >
                        <View class="flex-row items-center justify-between gap-4">
                          <View class="flex-1 min-w-0 gap-1">
                            <View class="flex-row flex-wrap items-center gap-2">
                              <Text class="text-sm font-medium text-foreground">{rule().label}</Text>
                              <If when={rule().source === "custom" && !rule().isUnassigned}>
                                <Badge
                                  label="Custom"
                                  variant="outline"
                                  class="border-sky-500/30 bg-sky-500/10 text-sky-700 dark:border-sky-400/30 dark:text-sky-300"
                                />
                              </If>
                              <If when={rule().isUnassigned}>
                                <Badge label="Unassigned" variant="secondary" />
                              </If>
                            </View>
                            <Text class="text-xs text-muted-foreground">{rule().detail}</Text>
                            <View class="pt-0.5 flex-row items-center gap-2">
                              <UiButton
                                size="xs"
                                variant="secondary"
                                label={rule().when === "always" ? "Always active" : "Outside inputs"}
                                disabled={store.saving()}
                                accessibilityLabel={`Toggle scope for ${rule().label}`}
                                onPress={() => {
                                  void toggleWhenScope(rule());
                                }}
                                testID={`keybinding-when-${rule().id}`}
                              />
                            </View>
                          </View>

                          <View class="shrink-0 flex-row items-center gap-2">
                            <If when={rule().source === "custom"}>
                              <UiButton
                                variant="ghost"
                                size="sm"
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
                                size="sm"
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
                              <BaseButton
                                ref={(el) => {
                                  pillRefs.set(rule().id, el as FocusablePillLike | null);
                                }}
                                onPress={() => startRecording(rule().id)}
                                disabled={store.saving()}
                                accessibilityLabel={`Record shortcut for ${rule().label}: ${displayLabel()}`}
                                testID={`keybinding-pill-${rule().id}`}
                                class="h-8 min-w-20 items-center justify-center rounded-md border border-transparent px-1 hover:border-ring hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                              >
                                <If
                                  when={!rule().isUnassigned}
                                  else={
                                    <Badge label="Unassigned" variant="outline" />
                                  }
                                >
                                  <Kbd key={displayLabel()} class="h-6 px-2 font-mono text-xs" />
                                </If>
                              </BaseButton>
                            </If>

                            <If when={isRecordingThis()}>
                              <View class="flex-row items-center gap-2">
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
                                  class="h-9 w-44 justify-center rounded-md border border-ring bg-background px-3 ring-[3px] ring-ring/50"
                                >
                                  <Text class="font-mono text-xs text-muted-foreground">
                                    Press shortcut…
                                  </Text>
                                </View>
                                <UiButton
                                  variant="secondary"
                                  size="sm"
                                  label="Cancel"
                                  onPress={() => cancelRecording()}
                                  testID={`keybinding-cancel-${rule().id}`}
                                />
                              </View>
                            </If>
                          </View>
                        </View>

                        <If when={rule().conflicts.length > 0}>
                          <Alert
                            variant="default"
                            testID={`keybinding-conflict-${rule().id}`}
                            class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/35 bg-amber-500/10 py-2 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
                          >
                            <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                            <AlertDescription description={conflictSummary(rule())} />
                          </Alert>
                        </If>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </Card>
          </View>
        )}
      </Each>

      <View class="gap-2">
        <Text class="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Protected
        </Text>
        <Card class="py-0 gap-0">
          <Each of={PROTECTED_KEYBINDINGS} key={(binding) => binding.keys}>
            {(binding, index) => (
              <View>
                <If when={index() > 0}>
                  <Separator />
                </If>
                <View class="flex-row items-center justify-between gap-4 px-4 py-3">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2">
                      <Text class="text-sm font-medium text-foreground">{binding().action}</Text>
                      <Badge label="Protected" variant="secondary" />
                    </View>
                    <Text class="text-xs text-muted-foreground">{binding().detail}</Text>
                  </View>
                  <Kbd key={binding().keys} class="shrink-0 h-6 px-2 font-mono text-xs" />
                </View>
              </View>
            )}
          </Each>
        </Card>
      </View>
    </CardContent>
  );
}
