import type { ViewRef } from "nsh";
import { Text, View } from "nsh";
import { isAvailable as isDesktopAvailable } from "nsh/desktop";

import {
  DEFAULT_APP_VERSION,
  desktopUpdater as defaultDesktopUpdater,
  type DesktopUpdater,
  type LocalBackendManager,
} from "../../runtime";
import { DesktopUpdatesCard } from "../DesktopUpdatesCard";
import { LocalServerSettingsCard } from "../LocalServerSettingsCard";
import {
  SettingsGroup,
  SettingsSectionHeading,
  TargetAnchor,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";

export interface AppUpdatesSectionProps {
  localBackendManager?: LocalBackendManager;
  updater?: DesktopUpdater;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
}

export function AppUpdatesSection(props: AppUpdatesSectionProps) {
  const showLocalServer = () => props.localBackendManager?.isSupported === true;
  const showDesktopUpdates = () =>
    isDesktopAvailable || props.updater?.isSupported() === true;

  return (
    <View class="gap-5" testID="settings-section-app">
      <SettingsSectionHeading
        title="App & Updates"
        description="Manage this desktop client's app updates and local server sidecar."
      />

      <If when={showDesktopUpdates()}>
        <TargetAnchor
          id="desktop-updates"
          highlighted={props.highlightedTargetId === "desktop-updates"}
          onTargetRef={props.onTargetRef}
        >
          <SettingsGroup
            label="Desktop Updates"
            description="Check for new versions of the c-gear desktop app and manage update preferences."
          >
            <DesktopUpdatesCard updater={props.updater ?? defaultDesktopUpdater} />
          </SettingsGroup>
        </TargetAnchor>
      </If>

      <If when={showLocalServer()}>
        <TargetAnchor
          id="local-server"
          highlighted={props.highlightedTargetId === "local-server"}
          onTargetRef={props.onTargetRef}
        >
          <LocalServerSettingsCard manager={props.localBackendManager!} />
        </TargetAnchor>
      </If>

      <If when={!showDesktopUpdates() && !showLocalServer()}>
        <SettingsGroup
          label="Client App"
          description={`Running C-Gear web client v${DEFAULT_APP_VERSION}.`}
        >
          <View class="px-6 py-4">
            <Text class="text-sm text-muted-foreground">
              Desktop updates and local server sidecar controls are available in the C-Gear desktop app.
            </Text>
          </View>
        </SettingsGroup>
      </If>
    </View>
  );
}
