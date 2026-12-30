import type { ViewRef } from "nsh";
import { View } from "nsh";
import { isAvailable as isDesktopAvailable } from "nsh/desktop";

import type {
  AdvertisedEndpoint,
  AuthorizedSessionInfo,
  EnvironmentId,
} from "../../contracts";
import {
  desktopUpdater as defaultDesktopUpdater,
  type ClientRegistry,
  type DesktopUpdater,
  type LocalBackendManager,
} from "../../runtime";
import type { LinkedPairingPrefill } from "../../runtime/linkedEnvironmentConnect";
import { DesktopUpdatesCard } from "../DesktopUpdatesCard";
import { EnvironmentsSessionsSection } from "../EnvironmentsSessionsSection";
import { LocalServerSettingsCard } from "../LocalServerSettingsCard";
import { SettingsGroup, TargetAnchor } from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";

export interface ServersAccessSectionProps {
  registry: ClientRegistry;
  activeEnvironmentId: EnvironmentId | null;
  currentSessionId: string | null;
  localBackendManager?: LocalBackendManager;
  updater?: DesktopUpdater;
  open: boolean;
  endpoints: readonly AdvertisedEndpoint[];
  endpointsLoading: boolean;
  endpointsError: string | null;
  onRefreshEndpoints: (envId: EnvironmentId) => void;
  sessions: readonly AuthorizedSessionInfo[];
  sessionsLoading: boolean;
  sessionsError: string | null;
  onRefreshSessions: (envId: EnvironmentId, options?: { includeRevoked?: boolean }) => void;
  onSessionsChange: (next: AuthorizedSessionInfo[]) => void;
  allowPeerClientPairing: boolean;
  allowPeerClientPairingMixed: boolean;
  onToggleAllowPeerClientPairing: (checked: boolean) => void;
  showScopeBadge: boolean;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onControlRef: (id: SettingsTargetId, el: { focus: () => void } | null) => void;
  onOpenPairing?: (prefill?: LinkedPairingPrefill) => void;
}

export function ServersAccessSection(props: ServersAccessSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-environments">
      <EnvironmentsSessionsSection
        registry={props.registry}
        activeEnvironmentId={props.activeEnvironmentId}
        currentSessionId={props.currentSessionId}
        open={props.open}
        endpoints={props.endpoints}
        endpointsLoading={props.endpointsLoading}
        endpointsError={props.endpointsError}
        onRefreshEndpoints={props.onRefreshEndpoints}
        sessions={props.sessions}
        sessionsLoading={props.sessionsLoading}
        sessionsError={props.sessionsError}
        onRefreshSessions={props.onRefreshSessions}
        onSessionsChange={props.onSessionsChange}
        allowPeerClientPairing={props.allowPeerClientPairing}
        allowPeerClientPairingMixed={props.allowPeerClientPairingMixed}
        onToggleAllowPeerClientPairing={props.onToggleAllowPeerClientPairing}
        showScopeBadge={props.showScopeBadge}
        highlightedTargetId={props.highlightedTargetId}
        onTargetRef={props.onTargetRef}
        onControlRef={props.onControlRef}
        onOpenPairing={props.onOpenPairing}
      />

      <If when={props.localBackendManager?.isSupported === true}>
        <TargetAnchor
          id="local-server"
          highlighted={props.highlightedTargetId === "local-server"}
          onTargetRef={props.onTargetRef}
        >
          <LocalServerSettingsCard manager={props.localBackendManager!} />
        </TargetAnchor>
      </If>

      <If when={isDesktopAvailable || props.updater?.isSupported() === true}>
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
    </View>
  );
}
