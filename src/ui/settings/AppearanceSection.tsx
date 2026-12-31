import type { ViewRef } from "nsh";
import { View } from "nsh";

import type { ClientRegistry, ThemePreference } from "../../runtime";
import { AppearanceSaveErrorAlert, AppearanceSettings } from "../AppearanceSettings";
import { NotificationOptions } from "../ThreadNotificationsControl";
import { ThemeStyleSettings } from "../ThemeStyleSettings";
import type { AppearanceDraftState } from "../appearanceSettingsLogic";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeading,
  TargetAnchor,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";
import type { NotificationSettings } from "../threadNotifications";

export interface AppearanceSectionProps {
  registry: ClientRegistry;
  appearanceState: AppearanceDraftState;
  currentTheme: ThemePreference;
  notifications: NotificationSettings;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onControlRef: (id: SettingsTargetId, el: { focus: () => void } | null) => void;
  onSelectTheme: (mode: ThemePreference) => void;
  onRetryTheme: () => void;
  onRegisterThemeFocus: (handle: { focus: () => void } | null) => void;
}

export function AppearanceSection(props: AppearanceSectionProps) {
  void props.notifications.refreshPermission?.();
  return (
    <View class="gap-5" testID="settings-section-appearance">
      <SettingsSectionHeading
        title="Appearance"
        description="Theme, color mode, and notifications stored locally on this device."
      />

      <SettingsGroup label="Appearance">
        <SettingsRow
          targetId="theme-style"
          scope="device"
          highlighted={props.highlightedTargetId === "theme-style"}
          onTargetRef={props.onTargetRef}
          title="Theme"
          description="Clean keeps the neutral look. C-Gear adds the handheld frame, LCD rows, and chamfered chrome."
        >
          <ThemeStyleSettings
            registry={props.registry}
            colorMode={props.currentTheme}
          />
        </SettingsRow>
        <SettingsRow
          targetId="theme"
          scope="device"
          highlighted={props.highlightedTargetId === "theme"}
          onTargetRef={props.onTargetRef}
          title="Color mode"
          description="Choose light, dark, or match your system."
          control={
            <AppearanceSettings
              state={props.appearanceState}
              onApply={props.onSelectTheme}
              onRegisterFocusActive={(handle) => {
                props.onRegisterThemeFocus(handle);
                props.onControlRef("theme", handle);
              }}
            />
          }
        >
          <If when={props.appearanceState.error !== null}>
            <AppearanceSaveErrorAlert
              state={props.appearanceState}
              onRetry={props.onRetryTheme}
            />
          </If>
        </SettingsRow>
      </SettingsGroup>

      <TargetAnchor
        id="notifications"
        highlighted={props.highlightedTargetId === "notifications"}
        onTargetRef={props.onTargetRef}
      >
        <View class="rounded-xl border border-border/50 bg-card/50 p-4">
          <NotificationOptions
            preferences={props.notifications.preferences()}
            permissionState={props.notifications.permission()}
            permissionMessage={props.notifications.message()}
            showStorageNote={false}
            onSelectMode={props.notifications.selectMode}
            onToggleInApp={(inAppEnabled) => void props.notifications.update({ inAppEnabled })}
            onToggleOnlyWhenNeeded={(onlyWhenNeeded) =>
              void props.notifications.update({ onlyWhenNeeded })
            }
          />
        </View>
      </TargetAnchor>
    </View>
  );
}
