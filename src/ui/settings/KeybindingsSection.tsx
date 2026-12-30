import type { ViewRef } from "nsh";
import { View } from "nsh";

import { KeybindingsSettings } from "../KeybindingsSettings";
import type { KeybindingsStore } from "../keybindings";
import type { VimModeStore } from "../vimMode";
import {
  SettingsGroup,
  SettingsSectionHeading,
  TargetAnchor,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";

export interface KeybindingsSectionProps {
  keybindings?: KeybindingsStore;
  vimMode?: VimModeStore;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  registerEscapeCancel: (fn: (() => boolean) | null) => void;
}

export function KeybindingsSection(props: KeybindingsSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-keybindings">
      <SettingsSectionHeading
        title="Keybindings"
        description="Customize keyboard shortcuts and Vim mode stored locally on this device."
      />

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
