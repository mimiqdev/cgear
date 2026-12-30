import type { ViewRef } from "nsh";
import { View } from "nsh";

import type { ClientRegistry, ThemePreference } from "../../runtime";
import { AppearanceSettings } from "../AppearanceSettings";
import { NotificationOptions } from "../ThreadNotificationsControl";
import {
  THEME_STYLE_ITEMS,
  ThemeStyleSettings,
  applyThemeStyle,
  isThemeStyle,
} from "../ThemeStyleSettings";
import type { AppearanceDraftState, ResolvedAppearance } from "../appearanceSettingsLogic";
import { UiSelect } from "../primitives";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeading,
  TargetAnchor,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";
import type { NotificationSettings } from "../threadNotifications";

const THEME_ITEMS = [
  { value: "system", title: "Auto" },
  { value: "dark", title: "Dark" },
  { value: "light", title: "Light" },
];

export interface AppearanceSectionProps {
  registry: ClientRegistry;
  appearanceState: AppearanceDraftState;
  currentTheme: ThemePreference;
  systemScheme: ResolvedAppearance;
  environmentName: string | null;
  scopedProjectTitle: string | null;
  notifications: NotificationSettings;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onControlRef: (id: SettingsTargetId, el: { focus: () => void } | null) => void;
  onPreviewTheme: (candidate: ThemePreference) => void;
  onSelectTheme: (mode: ThemePreference) => void;
  onRevertTheme: () => void;
  onUndoTheme: () => void;
  onResetTheme: () => void;
  onRetryTheme: () => void;
  onRegisterThemeFocus: (handle: { focus: () => void } | null) => void;
}

export function AppearanceSection(props: AppearanceSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-appearance">
      <SettingsSectionHeading
        title="Appearance"
        description="Theme, interface style, and notifications stored locally on this device."
      />

      <SettingsGroup label="Theme & Style">
        <SettingsRow
          targetId="theme"
          scope="device"
          showScopeBadge
          highlighted={props.highlightedTargetId === "theme"}
          onTargetRef={props.onTargetRef}
          title="Theme"
          description="Preview a mode live before applying. Persisted on this device only."
          control={
            <UiSelect
              items={THEME_ITEMS}
              value={props.currentTheme}
              onValueChange={({ value }) => {
                if (value === "system" || value === "dark" || value === "light") {
                  props.onSelectTheme(value);
                }
              }}
              accessibilityLabel="Theme"
              testID="settings-theme"
              class="w-[140px]"
            />
          }
        >
          <AppearanceSettings
            state={props.appearanceState}
            systemScheme={props.systemScheme}
            environmentName={props.environmentName}
            scopedProjectTitle={props.scopedProjectTitle}
            onPreview={props.onPreviewTheme}
            onApply={props.onSelectTheme}
            onRevert={props.onRevertTheme}
            onUndo={props.onUndoTheme}
            onReset={props.onResetTheme}
            onRetry={props.onRetryTheme}
            onRegisterFocusActive={(handle) => {
              props.onRegisterThemeFocus(handle);
              props.onControlRef("theme", handle);
            }}
          />
        </SettingsRow>
        <SettingsRow
          targetId="theme-style"
          scope="device"
          showScopeBadge
          highlighted={props.highlightedTargetId === "theme-style"}
          onTargetRef={props.onTargetRef}
          title="Style"
          description="Clean keeps the neutral look. C-Gear adds the handheld frame, LCD rows and chamfered chrome."
          control={
            <UiSelect
              items={THEME_STYLE_ITEMS}
              value={props.registry.themeStyle()}
              onValueChange={({ value }) => {
                if (value !== null && isThemeStyle(value)) {
                  void applyThemeStyle(props.registry, value);
                }
              }}
              accessibilityLabel="Theme style"
              testID="settings-theme-style"
              class="w-[140px]"
            />
          }
        >
          <ThemeStyleSettings registry={props.registry} />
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
