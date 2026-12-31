import type { ViewRef } from "nsh";
import { View } from "nsh";

import type { FollowUpBehavior } from "../../runtime";
import { KeybindingsSettings } from "../KeybindingsSettings";
import type { KeybindingsStore } from "../keybindings";
import { UiSelect } from "../primitives";
import type { VimModeStore } from "../vimMode";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeading,
  TargetAnchor,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";

const FOLLOW_UP_BEHAVIOR_ITEMS = [
  { value: "steer", title: "Steer" },
  { value: "queue", title: "Queue" },
];

export interface KeybindingsSectionProps {
  keybindings?: KeybindingsStore;
  vimMode?: VimModeStore;
  followUpBehavior: FollowUpBehavior;
  onChangeFollowUpBehavior: (mode: FollowUpBehavior) => void;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  registerEscapeCancel: (fn: (() => boolean) | null) => void;
}

export function KeybindingsSection(props: KeybindingsSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-keybindings">
      <SettingsSectionHeading
        title="Behavior & Shortcuts"
        description="Follow-up behavior, keyboard shortcuts, and Vim mode stored locally on this device."
      />

      <SettingsGroup label="Follow-ups">
        <SettingsRow
          targetId="follow-up-behavior"
          scope="device"
          showScopeBadge
          highlighted={props.highlightedTargetId === "follow-up-behavior"}
          onTargetRef={props.onTargetRef}
          title="Follow-up behavior"
          description="Choose whether messages sent while a run is active steer the current run or queue for next."
          control={
            <UiSelect
              items={FOLLOW_UP_BEHAVIOR_ITEMS}
              value={props.followUpBehavior}
              onValueChange={({ value }) => {
                if (value === "steer" || value === "queue") {
                  props.onChangeFollowUpBehavior(value);
                }
              }}
              accessibilityLabel="Follow-up behavior"
              testID="settings-follow-up-behavior"
              class="w-[140px]"
            />
          }
        />
      </SettingsGroup>

      <TargetAnchor
        id="keybindings-reference"
        highlighted={props.highlightedTargetId === "keybindings-reference"}
        onTargetRef={props.onTargetRef}
      >
        <SettingsGroup
          label="Keyboard Shortcuts"
          description="Record a shortcut, toggle Vim mode, or choose when bindings apply."
        >
          <KeybindingsSettings
            store={props.keybindings}
            vimMode={props.vimMode}
            registerEscapeCancel={props.registerEscapeCancel}
          />
        </SettingsGroup>
      </TargetAnchor>
    </View>
  );
}
