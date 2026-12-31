import { mount, signal, Text, View } from "nsh";

import type { ClientRegistry, ThemePreference, ThemeStyle } from "../runtime";
import {
  completeThemeSave,
  createAppearanceState,
  failThemeSave,
  type AppearanceDraftState,
} from "./appearanceSettingsLogic";
import { AppearanceSection } from "./settings/AppearanceSection";
import type { NotificationSettings } from "./threadNotifications";

function AppearanceSectionFixture() {
  const themeStyle = signal<ThemeStyle>("clean");
  const currentTheme = signal<ThemePreference>("system");
  const appearanceState = signal<AppearanceDraftState>(createAppearanceState("system"));
  const retryCount = signal(0);

  const registry = {
    themeStyle: () => themeStyle(),
    setThemeStyle: async (style: ThemeStyle) => {
      themeStyle.set(style);
    },
  } as unknown as ClientRegistry;

  const notifications = {
    preferences: () => ({
      mode: "system" as const,
      inAppEnabled: true,
      onlyWhenNeeded: true,
    }),
    permission: () => "granted" as const,
    message: () => null,
    selectMode: () => {},
    update: async () => {},
  } as unknown as NotificationSettings;

  return (
    <View class="flex-1 bg-background p-6">
      <View class="mb-3 flex-row gap-2">
        <View
          role="button"
          focusable
          testID="fixture-trigger-error"
          onPress={() => {
            appearanceState.set(
              failThemeSave(appearanceState(), "Storage unavailable", "dark"),
            );
          }}
        >
          <Text>Trigger error</Text>
        </View>
        <Text testID="fixture-retry-count">{String(retryCount())}</Text>
        <Text testID="fixture-theme-style">{themeStyle()}</Text>
        <Text testID="fixture-color-mode">{currentTheme()}</Text>
      </View>

      <AppearanceSection
        registry={registry}
        appearanceState={appearanceState()}
        currentTheme={currentTheme()}
        notifications={notifications}
        highlightedTargetId={null}
        onTargetRef={() => {}}
        onControlRef={() => {}}
        onSelectTheme={(mode) => {
          currentTheme.set(mode);
          appearanceState.set(completeThemeSave(mode));
        }}
        onRetryTheme={() => {
          retryCount.update((n) => n + 1);
          const failed = appearanceState().failedTheme;
          if (failed !== null) {
            currentTheme.set(failed);
            appearanceState.set(completeThemeSave(failed));
          }
        }}
        onRegisterThemeFocus={() => {}}
      />
    </View>
  );
}

mount(AppearanceSectionFixture);
