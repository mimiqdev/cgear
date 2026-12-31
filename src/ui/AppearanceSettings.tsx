import type { ViewRef } from "nsh";
import { Text, View } from "nsh";
import { Toggle, ToggleGroup } from "nsh/base";
import { Alert, AlertDescription } from "nsh-shadcn";

import type { ThemePreference } from "../runtime";
import {
  THEME_MODE_OPTIONS,
  shouldCommitThemeSelection,
  themeTileTestId,
  type AppearanceDraftState,
  type ThemeModeOption,
} from "./appearanceSettingsLogic";
import { IconHoverScope, UiIcon, createIconHover } from "./icons";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  UiButton,
} from "./primitives";

export interface AppearanceSettingsProps {
  state: AppearanceDraftState;
  onApply: (mode: ThemePreference) => void;
  onRegisterFocusActive?: (handle: { focus: () => void } | null) => void;
}

function ColorModeSegment(props: {
  option: ThemeModeOption;
  isActive: () => boolean;
  disabled: () => boolean;
  onRegisterRef: (el: ViewRef | null) => void;
  onSelect: () => void;
}) {
  const iconHover = createIconHover(props.disabled);

  return (
    <Toggle
      ref={props.onRegisterRef}
      pressed={props.isActive()}
      disabled={props.disabled()}
      accessibilityLabel={props.option.accessibilityLabel}
      testID={themeTileTestId(props.option.value)}
      onMouseEnter={() => iconHover.onMouseEnter()}
      onMouseLeave={() => iconHover.onMouseLeave()}
      onChange={props.onSelect}
      class="h-7 cursor-pointer flex-row items-center gap-1.5 rounded-[5px] px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
      classList={{
        [COMPACT_SEGMENT_ACTIVE_CLASS]: props.isActive(),
        "text-muted-foreground hover:text-foreground": !props.isActive(),
      }}
    >
      <IconHoverScope hover={iconHover.hovered}>
        <UiIcon
          name={props.option.icon}
          class={`size-3.5 shrink-0 ${
            props.isActive() ? "tint-foreground" : "tint-muted-foreground"
          }`}
        />
        <Text
          class="text-xs font-medium"
          classList={{
            "text-foreground": props.isActive(),
            "text-muted-foreground": !props.isActive(),
          }}
        >
          {props.option.label}
        </Text>
      </IconHoverScope>
    </Toggle>
  );
}

/** Compact single-row segmented selector for Color mode (`Auto` / `Light` / `Dark`). */
export function AppearanceSettings(props: AppearanceSettingsProps) {
  const tileRefs = new Map<ThemePreference, ViewRef>();

  const focusTile = (mode: ThemePreference) => {
    try {
      tileRefs.get(mode)?.focus();
    } catch {
      // Ignore focus errors on non-interactive hosts.
    }
  };

  const focusActiveTile = () => {
    focusTile(props.state.savedTheme);
  };

  const registerTileRef = (mode: ThemePreference, el: ViewRef | null) => {
    if (el) tileRefs.set(mode, el);
    else tileRefs.delete(mode);
    if (props.onRegisterFocusActive) {
      props.onRegisterFocusActive(tileRefs.size > 0 ? { focus: focusActiveTile } : null);
    }
  };

  return (
    <ToggleGroup
      axis="horizontal"
      disabled={props.state.saving}
      testID="settings-theme-mode-group"
      accessibilityLabel="Color mode"
      class={`${COMPACT_SEGMENT_TRACK_CLASS} h-8 p-0.5`}
    >
      <Each of={THEME_MODE_OPTIONS} key={(option) => option.value}>
        {(option) => {
          const mode = option().value;
          return (
            <ColorModeSegment
              option={option()}
              isActive={() => props.state.savedTheme === mode}
              disabled={() => props.state.saving}
              onRegisterRef={(el) => registerTileRef(mode, el)}
              onSelect={() => {
                focusTile(mode);
                if (shouldCommitThemeSelection(props.state, mode)) {
                  props.onApply(mode);
                }
              }}
            />
          );
        }}
      </Each>
    </ToggleGroup>
  );
}

/** Inline save error banner with Retry action for the Color mode row. */
export function AppearanceSaveErrorAlert(props: {
  state: AppearanceDraftState;
  onRetry: () => void;
}) {
  return (
    <If when={props.state.error}>
      {(error) => (
        <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
          <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <View class="flex-row items-center justify-between gap-3">
            <AlertDescription description={error()} class="flex-1" />
            <If when={props.state.failedTheme !== null}>
              <UiButton
                size="sm"
                variant="secondary"
                label="Retry"
                onPress={props.onRetry}
              />
            </If>
          </View>
        </Alert>
      )}
    </If>
  );
}
